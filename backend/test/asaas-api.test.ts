import './setup';
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { ApolloServer } from "@apollo/server";

import type { GraphQLContext } from "../src/graphql/context";
import { resolvers } from "../src/graphql/resolvers";
import { typeDefs } from "../src/graphql/schemas";
import {
  createAsaasCheckout,
  createAsaasPixPayment,
  getAsaasPaymentStatus
} from "../src/lib/asaas";
import { prisma } from "../src/lib/prisma";
import { currentSubscription } from "../src/lib/asaasSubscriptions";

const apiUrl = "https://asaas.test/v3";
const appUrl = "https://taborflow.test";
const apiKey = "test-api-key";

const defaultConfig = {
  ASAAS_API_URL: apiUrl + "/",
  ASAAS_API_KEY: apiKey,
  ASAAS_WEBHOOK_TOKEN: "test-webhook-token",
  APP_URL: appUrl + "/",
  PREMIUM_MONTHLY_PRICE: "5.99",
  PREMIUM_ANNUAL_PRICE: "59.90"
};
Object.assign(process.env, defaultConfig);

test("anonymous visitors can read prices without Asaas credentials and invalid prices are unavailable", async t => {
  t.after(() => { Object.assign(process.env, defaultConfig); });
  delete process.env.ASAAS_API_KEY;
  delete process.env.ASAAS_WEBHOOK_TOKEN;
  const server = new ApolloServer<GraphQLContext>({ typeDefs, resolvers });
  t.after(() => server.stop());
  async function prices() {
    const { body } = await server.executeOperation<{
      premiumPrices: { monthly: number | null; annual: number | null }
    }>(
      { query: "{ premiumPrices { monthly annual } }" },
      { contextValue: { currentUser: null, currentIntegration: null } }
    );
    assert.equal(body.kind, "single");
    assert.equal(body.singleResult.errors, undefined);
    return { ...body.singleResult.data?.premiumPrices };
  }
  assert.deepEqual(await prices(), { monthly: 5.99, annual: 59.9 });
  delete process.env.PREMIUM_MONTHLY_PRICE;
  delete process.env.PREMIUM_ANNUAL_PRICE;
  assert.deepEqual(await prices(), { monthly: 5.99, annual: 59.9 });
  process.env.PREMIUM_MONTHLY_PRICE = "6,50";
  process.env.PREMIUM_ANNUAL_PRICE = "";
  assert.deepEqual(await prices(), { monthly: 6.5, annual: null });
  process.env.PREMIUM_ANNUAL_PRICE = "60.50";
  for (const invalid of ["invalid", "5.999", "-1", "0"]) {
    process.env.PREMIUM_MONTHLY_PRICE = invalid;
    assert.deepEqual(await prices(), { monthly: null, annual: 60.5 });
  }
});

async function createTenant(t: TestContext) {
  const slug = `asaas-test-${randomUUID()}`;
  const { id } = await prisma.tenant.create({
    data: { name: "Asaas test", slug }
  });
  t.after(async () => {
    // BillingCheckout rows cascade from this test's tenant.
    await prisma.tenant.delete({ where: { id, slug } });
  });
  return id;
}

type ExpectedCall = {
  method: "GET" | "POST";
  path: string;
  reply: object;
  status?: number;
};

function mockAsaas(t: TestContext, expected: ExpectedCall[]) {
  const requests: Request[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const call = expected[requests.length];
    requests.push(request);
    assert.ok(call, `Unexpected Asaas request to ${request.url}`);
    assert.equal(request.url, apiUrl + call.path);
    assert.equal(request.method, call.method);
    assert.equal(request.headers.get("accept"), "application/json");
    assert.equal(request.headers.get("access_token"), apiKey);
    assert.match(request.headers.get("user-agent") ?? "", /^TaborFlow/);
    if (call.method === "POST") {
      assert.equal(request.headers.get("content-type"), "application/json");
    }
    return Response.json(call.reply, { status: call.status ?? 200 });
  };
  t.mock.method(globalThis, "fetch", fakeFetch);
  t.after(() => assert.equal(requests.length, expected.length));
  return requests;
}

test("card checkout uses the annual price and reuses the active session", async (t) => {
  const tenantId = await createTenant(t);
  const id = `chk_${randomUUID()}`;
  const link = `https://checkout.test/${id}`;
  const requests = mockAsaas(t, [
    { method: "POST", path: "/checkouts", reply: { id, link, status: "ACTIVE" } }
  ]);

  const input = { tenantId, billingCycle: "YEARLY", acceptedAmount: 59.9 } as const;
  await assert.rejects(createAsaasCheckout({ ...input, acceptedAmount: 299 }), /price/);
  const [session, concurrent] = await Promise.all([createAsaasCheckout(input), createAsaasCheckout(input)]);
  assert.deepEqual(session, concurrent);
  await assert.rejects(createAsaasCheckout({ ...input, acceptedAmount: 299 }), /price/);
  assert.deepEqual(session, { id, url: link });
  assert.deepEqual(await createAsaasCheckout(input), session);

  const body = await requests[0].json();
  assert.deepEqual(body.billingTypes, ["CREDIT_CARD"]);
  assert.deepEqual(body.chargeTypes, ["RECURRENT"]);
  assert.equal(body.subscription.cycle, "YEARLY");
  assert.equal(body.items.length, 1);
  assert.equal(body.items[0].quantity, 1);
  assert.equal(body.items[0].value, 59.9);
  assert.deepEqual(body.callback, {
    successUrl: `${appUrl}/app/workspace?checkout=success`,
    cancelUrl: `${appUrl}/app/workspace?checkout=cancel`,
    expiredUrl: `${appUrl}/app/workspace?checkout=expired`
  });
  const checkout = await prisma.billingSubscription.findUniqueOrThrow({
    where: { asaasCheckoutId: id }
  });
  assert.equal(checkout.tenantId, tenantId);
  assert.equal(checkout.status, "PENDING");
  assert.equal(checkout.billingCycle, "YEARLY");
  assert.equal(checkout.amount, 59.9);
  assert.equal(checkout.externalReference, body.externalReference);
  assert.equal(checkout.asaasSubscriptionId, null);
});

test("old pending sessions expire only after checking for a completed checkout in Asaas", async t => {
  const tenantId = await createTenant(t);
  const data = {
    tenantId, billingCycle: "MONTHLY", amount: 29.9,
    createdAt: new Date(Date.now() - 7200000), checkoutUrl: "https://checkout.test/"
  };
  const first = randomUUID(), second = randomUUID(), sub = "sub_" + randomUUID();
  const requests = mockAsaas(t, [
    { method: "GET", path: "/payments?checkoutSession=" + first, reply: { data: null, totalCount: 0 } },
    { method: "GET", path: "/payments?checkoutSession=" + second,
      reply: { data: [{ checkoutSession: second, subscription: sub }], totalCount: 1 } }
  ]);
  await prisma.billingSubscription.create({ data: { ...data, asaasCheckoutId: first, externalReference: first } });
  assert.equal(await currentSubscription(tenantId), null);
  await prisma.billingSubscription.create({ data: { ...data, asaasCheckoutId: second, externalReference: second } });
  const current = await currentSubscription(tenantId);
  assert.equal(current?.asaasSubscriptionId, sub);
  assert.equal(current?.status, "ACTIVE");
  assert.equal(requests.length, 2);
});

const customer = {
  customerName: "Test Account",
  customerEmail: "billing@example.test",
  cpfCnpj: "00000000000"
};

test("Pix and card report PRICE_CHANGED before registering a customer or creating a charge", async t => {
  const tenantId = await createTenant(t);
  const admin = await prisma.user.create({
    data: { tenantId, name: "Admin", email: randomUUID() + "@example.test", emailVerifiedAt: new Date(), role: "ADMIN" }
  });
  mockAsaas(t, []);
  const server = new ApolloServer<GraphQLContext>({ typeDefs, resolvers });
  t.after(() => server.stop());
  for (const query of [
    'mutation { createPremiumPixPayment(billingCycle: "MONTHLY", cpfCnpj: "00000000000", acceptedAmount: 49.90) { id } }',
    'mutation { createPremiumCheckout(billingCycle: "YEARLY", autoRenew: true, acceptedAmount: 499) { id } }'
  ]) {
    const { body } = await server.executeOperation(
      { query }, { contextValue: { currentUser: admin, currentIntegration: null } }
    );
    assert.equal(body.kind, "single");
    assert.equal(body.singleResult.errors?.[0]?.extensions?.code, "PRICE_CHANGED");
  }
  assert.equal(await prisma.billingCheckout.count({ where: { tenantId } }), 0);
  assert.equal(await prisma.billingSubscription.count({ where: { tenantId } }), 0);
});

test("Pix creates a customer, returns a QR code and activates only the paying tenant", async (t) => {
  const tenantId = await createTenant(t);
  const otherId = await createTenant(t);
  const customerId = `cus_${randomUUID()}`;
  const id = `pay_${randomUUID()}`;
  const path = `/payments/${id}`;
  const qr = {
    encodedImage: "dGVzdA==",
    payload: "test-pix-payload",
    expirationDate: "2030-01-01 23:59:59"
  };
  const pending = { id, status: "PENDING" };
  const requests = mockAsaas(t, [
    { method: "POST", path: "/customers", reply: { id: customerId } },
    { method: "POST", path: "/payments", reply: pending },
    { method: "GET", path: `${path}/pixQrCode`, reply: qr },
    { method: "GET", path, reply: pending },
    { method: "GET", path, reply: { id, status: "RECEIVED", value: 5.99 } }
  ]);
  const payment = await createAsaasPixPayment({
    tenantId, billingCycle: "MONTHLY", acceptedAmount: 5.99, ...customer
  });
  assert.deepEqual(payment, { ...pending, ...qr });
  const registration = await requests[0].json();
  assert.equal(registration.name, customer.customerName);
  assert.equal(registration.email, customer.customerEmail);
  assert.equal(registration.cpfCnpj, customer.cpfCnpj);
  assert.equal(registration.notificationDisabled, true);
  const body = await requests[1].json();
  assert.equal(body.customer, customerId);
  assert.equal(body.billingType, "PIX");
  assert.equal(body.value, 5.99);
  assert.match(body.dueDate, /^\d{4}-\d{2}-\d{2}$/);

  await assert.rejects(getAsaasPaymentStatus(otherId, id), /Payment not found/);
  assert.equal(requests.length, 3);
  assert.deepEqual(await getAsaasPaymentStatus(tenantId, id), { ...pending, paid: false });
  const before = await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId } });
  assert.equal(before.asaasCustomerId, customerId);
  assert.equal(before.plan, "FREE");
  assert.deepEqual(await getAsaasPaymentStatus(tenantId, id), { id, status: "PAID", paid: true });
  const after = await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId } });
  assert.equal(after.plan, "PREMIUM");
  assert.equal(after.subscriptionStatus, "ACTIVE");
  assert.ok(after.premiumExpiresAt && after.premiumExpiresAt.getTime() > Date.now());
  const other = await prisma.tenant.findUniqueOrThrow({ where: { id: otherId } });
  assert.equal(other.plan, "FREE");
  const checkout = await prisma.billingCheckout.findUniqueOrThrow({
    where: { asaasCheckoutId: id }
  });
  assert.equal(checkout.externalReference, body.externalReference);
  assert.equal(checkout.paymentMethod, "PIX");
  assert.equal(checkout.amount, 5.99);
  assert.ok(checkout.entitlementAppliedAt);
});

test("Pix reuses the saved customer after a rejected payment without granting Premium", async (t) => {
  const tenantId = await createTenant(t);
  const customerId = `cus_${randomUUID()}`;
  const id = `pay_${randomUUID()}`;
  const requests = mockAsaas(t, [
    { method: "POST", path: "/customers", reply: { id: customerId } },
    {
      method: "POST", path: "/payments", status: 400,
      reply: { errors: [{ description: "Payment rejected" }] }
    },
    { method: "POST", path: "/payments", reply: { id, status: "PENDING" } },
    {
      method: "GET", path: `/payments/${id}/pixQrCode`,
      reply: { encodedImage: "dGVzdA==", payload: "test-pix-payload" }
    }
  ]);
  const input = { tenantId, billingCycle: "MONTHLY", acceptedAmount: 5.99, ...customer } as const;
  await assert.rejects(createAsaasPixPayment(input), /Payment rejected/);
  assert.equal(await prisma.billingCheckout.count({ where: { tenantId } }), 0);
  const retry = await createAsaasPixPayment(input);
  assert.equal(retry.id, id);
  assert.equal((await requests[2].json()).customer, customerId);
  const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId } });
  assert.equal(tenant.plan, "FREE");
  assert.equal(tenant.premiumExpiresAt, null);
});

test("card checkout rejects a response without a payment link", async (t) => {
  const tenantId = await createTenant(t);
  mockAsaas(t, [
    { method: "POST", path: "/checkouts", reply: { id: `chk_${randomUUID()}` } }
  ]);
  await assert.rejects(createAsaasCheckout({ tenantId, billingCycle: "MONTHLY", acceptedAmount: 5.99 }), /checkout/i);
  assert.equal(await prisma.billingCheckout.count({ where: { tenantId } }), 0);
});

test("Pix remains reconcilable when the QR request fails after payment creation", async t => {
  const tenantId = await createTenant(t);
  const id = `pay_${randomUUID()}`;
  mockAsaas(t, [
    { method: "POST", path: "/customers", reply: { id: `cus_${randomUUID()}` } },
    { method: "POST", path: "/payments", reply: { id, status: "PENDING" } },
    { method: "GET", path: `/payments/${id}/pixQrCode`, status: 503, reply: {} }
  ]);
  await assert.rejects(createAsaasPixPayment({
    ...customer, tenantId, billingCycle: "MONTHLY", acceptedAmount: 5.99
  }), /503/);
  const checkout = await prisma.billingCheckout.findUniqueOrThrow({
    where: { asaasPaymentId: id }
  });
  assert.equal(checkout.tenantId, tenantId);
  assert.equal(checkout.status, "PENDING");
  assert.equal(checkout.entitlementAppliedAt, null);
});
