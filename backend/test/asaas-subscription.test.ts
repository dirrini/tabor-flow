import "./setup";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { after, before, test, type TestContext } from "node:test";
import { app } from "../src/app";
import { authResolver } from "../src/graphql/resolvers/authResolver";
import {
  cancelPremiumSubscription,
  createAsaasCheckout,
  type BillingCycle
} from "../src/lib/asaas";
import { prisma } from "../src/lib/prisma";
import { nextSubscriptionExpiry } from "../src/lib/billingEntitlements";

Object.assign(process.env, {
  APP_URL: "https://taborflow.test",
  PREMIUM_MONTHLY_PRICE: "29.90",
  PREMIUM_ANNUAL_PRICE: "299.00"
});

// Use the real Express route for notifications and intercept only outbound Asaas calls.
const localFetch = globalThis.fetch;
const server = app.listen(0, "127.0.0.1");
let endpoint: string;
before(async () => {
  if (!server.listening) await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  endpoint = `http://127.0.0.1:${address.port}/webhooks/asaas`;
});
after(async () => {
  server.close();
  await once(server, "close");
  await prisma.$disconnect();
});

async function workspace(t: TestContext) {
  const slug = `subscription-${randomUUID()}`;
  const { id } = await prisma.tenant.create({ data: { name: "Subscription test", slug } });
  t.after(async () => {
    await prisma.tenant.delete({ where: { id, slug } });
  });
  return id;
}

async function fixture(t: TestContext, cycle: BillingCycle = "MONTHLY") {
  const tenantId = await workspace(t);
  const session = randomUUID();
  const subscriptionId = `sub_${randomUUID()}`;
  const value = cycle === "MONTHLY" ? 29.9 : 299;
  const link = `https://checkout.test/${session}`;
  const events = new Set<string>();
  t.after(async () => {
    await prisma.billingWebhookEvent.deleteMany({ where: { id: { in: [...events] } } });
  });

  const subscription = {
    id: subscriptionId, checkoutSession: session, billingType: "CREDIT_CARD",
    status: "ACTIVE", cycle, value, customer: `cus_${randomUUID()}`
  };
  const writes: string[] = [];
  let cancelFails = false;
  const fakeFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    assert.equal(url.origin, "https://asaas.test");
    assert.equal(request.headers.get("access_token"), "test-api-key");
    const call = `${request.method} ${url.pathname}`;
    if (request.method !== "GET") writes.push(call);
    if (call === "POST /v3/checkouts") {
      const body = await request.json();
      assert.deepEqual(body.chargeTypes, ["RECURRENT"]);
      assert.deepEqual(body.billingTypes, ["CREDIT_CARD"]);
      assert.equal(body.subscription.cycle, cycle);
      assert.match(body.subscription.nextDueDate, /^\d{4}-\d\d-\d\d/);
      assert.equal(body.items[0].value, value);
      return Response.json({ id: session, link, status: "ACTIVE" });
    }
    if (call === `GET /v3/subscriptions/${subscriptionId}`) {
      return Response.json(subscription);
    }
    if (call === `DELETE /v3/subscriptions/${subscriptionId}`) {
      if (cancelFails) return Response.json({}, { status: 503 });
      return Response.json({ id: subscriptionId, deleted: true });
    }
    if (call === `POST /v3/checkouts/${session}/cancel`) {
      return Response.json({ id: session, status: "CANCELED" });
    }
    assert.fail(`Unexpected Asaas request: ${call}`);
  };
  t.mock.method(globalThis, "fetch", fakeFetch);

  async function post(event: string, payload: object, id = randomUUID()) {
    events.add(id);
    const response = await localFetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", "asaas-access-token": "test-webhook-token" },
      body: JSON.stringify({ id, event, ...payload })
    });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
  }
  function payment() {
    return {
      id: `pay_${randomUUID()}`, subscription: subscriptionId, billingType: "CREDIT_CARD",
      status: "CONFIRMED", value, customer: subscription.customer
    };
  }
  const row = () => prisma.billingSubscription.findUniqueOrThrow({
    where: { asaasCheckoutId: session }
  });
  const tenant = () => prisma.tenant.findUniqueOrThrow({ where: { id: tenantId } });
  const checkout = { id: session, status: "PAID", chargeTypes: ["RECURRENT"] };
  await createAsaasCheckout({ tenantId, billingCycle: cycle, acceptedAmount: value });
  assert.equal((await row()).status, "PENDING");
  return {
    tenantId, row, tenant, post, payment, subscription, checkout, writes,
    failCancellation() { cancelFails = true; }
  };
}

test("renewal follows the Brazilian calendar in short months and leap years", () => {
  const january = new Date("2027-01-30T23:40:00-03:00");
  const february = nextSubscriptionExpiry(january, "MONTHLY", january);
  assert.deepEqual(february, new Date("2027-02-28T23:40:00-03:00"));
  assert.deepEqual(nextSubscriptionExpiry(february, "MONTHLY", january),
    new Date("2027-03-30T23:40:00-03:00"));
  const leap = new Date("2028-02-29T15:40:00-03:00");
  assert.deepEqual(nextSubscriptionExpiry(leap, "YEARLY", leap), new Date("2029-02-28T15:40:00-03:00"));
});

for (const cycle of ["MONTHLY", "YEARLY"] as const) {
  test(`${cycle} renewals keep the agreed price, grant once per payment and refund only that period`, async t => {
    const { tenantId, tenant, post, payment, subscription, checkout, row } = await fixture(t, cycle);
    await post("CHECKOUT_PAID", { checkout });
    assert.equal((await tenant()).plan, "FREE");
    await post("SUBSCRIPTION_CREATED", { subscription });
    const active = await row();
    assert.equal(active.status, "ACTIVE");
    assert.equal(active.asaasSubscriptionId, subscription.id);
    assert.equal((await tenant()).premiumExpiresAt, null);

    const first = { ...payment(), checkoutSession: checkout.id };
    await post("PAYMENT_CONFIRMED", { payment: first });
    const initial = await tenant();
    assert.equal(initial.plan, "PREMIUM");
    assert.ok(initial.premiumExpiresAt);
    const firstGrant = await prisma.billingCheckout.findUniqueOrThrow({
      where: { asaasPaymentId: first.id }
    });
    assert.ok(firstGrant.entitlementAppliedAt);
    assert.deepEqual(initial.premiumExpiresAt, nextSubscriptionExpiry(firstGrant.entitlementAppliedAt, cycle, firstGrant.entitlementAppliedAt));

    // A catalog change applies to new purchases only.
    const variable = cycle === "MONTHLY" ? "PREMIUM_MONTHLY_PRICE" : "PREMIUM_ANNUAL_PRICE";
    const original = process.env[variable]!;
    t.after(() => { process.env[variable] = original; });
    process.env[variable] = cycle === "MONTHLY" ? "5.99" : "59.90";
    const second = payment();
    await post("PAYMENT_CREATED", { payment: { ...second, status: "PENDING" } });
    assert.deepEqual((await tenant()).premiumExpiresAt, initial.premiumExpiresAt);

    // A renewal has the same subscription ID but no checkout session of its own.
    const id = randomUUID();
    const [a, b] = await Promise.all([
      post("PAYMENT_CONFIRMED", { payment: second }, id),
      post("PAYMENT_CONFIRMED", { payment: second }, id),
      post("PAYMENT_RECEIVED", { payment: { ...second, status: "RECEIVED" } })
    ]);
    assert.equal([a, b].filter(result => result.duplicate).length, 1);
    assert.equal((await row()).amount, subscription.value);
    assert.deepEqual((await tenant()).premiumExpiresAt, nextSubscriptionExpiry(initial.premiumExpiresAt, cycle, firstGrant.entitlementAppliedAt));
    const rows = await prisma.billingCheckout.findMany({ where: { tenantId } });
    assert.equal(rows.length, 2);
    assert.deepEqual(new Set(rows.map(r => r.asaasPaymentId)), new Set([first.id, second.id]));
    for (const purchase of rows) {
      assert.equal(purchase.subscriptionId, active.id);
      assert.equal(purchase.billingCycle, cycle);
      assert.equal(purchase.amount, subscription.value);
      assert.ok(purchase.entitlementAppliedAt);
    }

    await post("PAYMENT_REFUNDED", { payment: { ...second, status: "REFUNDED" } });
    await post("PAYMENT_CONFIRMED", { payment: second });
    assert.equal((await tenant()).plan, "PREMIUM");
    assert.deepEqual((await tenant()).premiumExpiresAt, initial.premiumExpiresAt);
  });
}

test("a payment arriving before the subscription webhook binds the session only to its workspace", async t => {
  const otherId = await workspace(t);
  const { tenant, post, payment, subscription, checkout, row } = await fixture(t);
  const first = { ...payment(), checkoutSession: checkout.id };
  await post("PAYMENT_CONFIRMED", { payment: first });
  const expiration = (await tenant()).premiumExpiresAt;
  assert.ok(expiration);
  assert.equal((await row()).asaasSubscriptionId, subscription.id);
  await post("SUBSCRIPTION_CREATED", { subscription });
  await post("CHECKOUT_PAID", { checkout });
  await post("PAYMENT_RECEIVED", { payment: { ...first, status: "RECEIVED" } });
  assert.deepEqual((await tenant()).premiumExpiresAt, expiration);
  const other = await prisma.tenant.findUniqueOrThrow({ where: { id: otherId } });
  assert.equal(other.plan, "FREE");
  assert.equal(await prisma.billingCheckout.count({ where: { tenantId: otherId } }), 0);
});

test("a first settlement without a session can resolve its subscription via Asaas", async t => {
  const { tenant, post, payment, subscription, row } = await fixture(t);
  const first = payment();
  await post("PAYMENT_RECEIVED", { payment: { ...first, status: "RECEIVED" } });
  const paid = await tenant();
  assert.equal(paid.plan, "PREMIUM");
  assert.equal((await row()).asaasSubscriptionId, subscription.id);
  await post("SUBSCRIPTION_INACTIVATED", { subscription: { ...subscription, status: "INACTIVE" } });
  assert.equal((await row()).status, "CANCELED");
  assert.deepEqual((await tenant()).premiumExpiresAt, paid.premiumExpiresAt);
});

test("canceling an active subscription keeps paid access and late webhooks cannot restart it", async t => {
  const { tenantId, tenant, post, payment, subscription, row, writes } = await fixture(t);
  await post("SUBSCRIPTION_CREATED", { subscription });
  const first = payment();
  await post("PAYMENT_CONFIRMED", { payment: first });
  const expiration = (await tenant()).premiumExpiresAt;
  assert.ok(expiration);
  assert.equal(await cancelPremiumSubscription(tenantId, {id: String((await row()).id), expectedStatus: "ACTIVE"}), true);
  assert.equal((await row()).status, "CANCELED");
  await post("SUBSCRIPTION_CREATED", { subscription });
  await post("PAYMENT_RECEIVED", { payment: { ...first, status: "RECEIVED" } });
  assert.equal((await row()).status, "CANCELED");
  assert.equal((await tenant()).plan, "PREMIUM");
  assert.deepEqual((await tenant()).premiumExpiresAt, expiration);
  assert.deepEqual(writes, ["POST /v3/checkouts", `DELETE /v3/subscriptions/${subscription.id}`]);
});

test("a failed cancellation leaves the subscription active and its paid period intact", async t => {
  const { tenantId, tenant, post, payment, subscription, row, writes, failCancellation } = await fixture(t);
  await post("SUBSCRIPTION_CREATED", { subscription });
  await post("PAYMENT_CONFIRMED", { payment: payment() });
  const before = await tenant();
  assert.ok(before.premiumExpiresAt);
  failCancellation();
  await assert.rejects(cancelPremiumSubscription(tenantId, {id: String((await row()).id), expectedStatus: "ACTIVE"}));
  assert.deepEqual(writes, ["POST /v3/checkouts", `DELETE /v3/subscriptions/${subscription.id}`]);
  assert.equal((await row()).status, "ACTIVE");
  assert.deepEqual((await tenant()).premiumExpiresAt, before.premiumExpiresAt);
});

test("canceling a pending subscription cancels only the hosted checkout", async t => {
  const { tenantId, tenant, row, checkout, writes } = await fixture(t);
  assert.equal(await cancelPremiumSubscription(tenantId, {id: String((await row()).id), expectedStatus: "PENDING"}), true);
  assert.deepEqual(writes, ["POST /v3/checkouts", `POST /v3/checkouts/${checkout.id}/cancel`]);
  assert.equal((await row()).status, "CANCELED");
  assert.equal((await tenant()).plan, "FREE");
  assert.equal((await tenant()).premiumExpiresAt, null);
});

test("an admin must consent, cannot double-subscribe and can cancel only their workspace", async t => {
  const { tenantId, tenant, post, subscription, payment, row, writes } = await fixture(t);
  const admin = await prisma.user.create({ data: {
    tenantId, name: "Admin", email: randomUUID() + "@example.test", role: "ADMIN", emailVerifiedAt: new Date()
  } });
  const context = { currentUser: admin, currentIntegration: null };
  const expected = { id: String((await row()).id), expectedStatus: "ACTIVE" };
  const { cancelPremiumSubscription: cancel, createPremiumCheckout: start } = authResolver.Mutation;
  await assert.rejects(start(null, { billingCycle: "MONTHLY", autoRenew: false, acceptedAmount: 29.9 }, context), /consent/);
  await assert.rejects(cancel(null, expected, { ...context, currentUser: { ...admin, role: "USER" } }), /Admin/);
  await assert.rejects(createAsaasCheckout({ tenantId, acceptedAmount: 29.9, billingCycle: "YEARLY" }), /already exists/);
  await post("SUBSCRIPTION_CREATED", { subscription });
  await post("PAYMENT_CONFIRMED", { payment: payment() });
  const pending = payment();
  await post("PAYMENT_CREATED", { payment: { ...pending, status: "PENDING" } });
  await assert.rejects(createAsaasCheckout({ tenantId, acceptedAmount: 29.9, billingCycle: "MONTHLY" }), /already exists/);
  await assert.rejects(cancel(null, { ...expected, expectedStatus: "PENDING" }, context));
  await assert.rejects(cancel(null, { ...expected, id: "stale" }, context));
  const other = await workspace(t);
  await cancel(null, expected, { ...context, currentUser: { ...admin, tenantId: other } });
  assert.equal((await row()).status, "ACTIVE");
  const paidUntil = (await tenant()).premiumExpiresAt;
  assert.ok(paidUntil);
  await Promise.all([cancel(null, expected, context), cancel(null, expected, context)]);
  assert.equal((await row()).status, "CANCELED");
  assert.equal((await prisma.billingCheckout.findUniqueOrThrow({
    where: { asaasPaymentId: pending.id }
  })).status, "CANCELED");
  assert.deepEqual(writes, ["POST /v3/checkouts", `DELETE /v3/subscriptions/${subscription.id}`]);
  assert.deepEqual((await tenant()).premiumExpiresAt, paidUntil);
  await assert.rejects(createAsaasCheckout({ tenantId, acceptedAmount: 29.9, billingCycle: "MONTHLY" }), /paid period/);
  await prisma.tenant.update({ where: { id: tenantId }, data: { premiumExpiresAt: new Date(Date.now() - 1000) } });
  const expired = await authResolver.User.tenant({ tenantId });
  assert.equal(expired?.plan, "FREE");
  assert.equal(expired?.subscriptionStatus, "EXPIRED");
});
