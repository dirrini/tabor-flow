import "./setup";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { after, before, test, type TestContext } from "node:test";
import { app } from "../src/app";
import { getAsaasPaymentStatus } from "../src/lib/asaas";
import { prisma } from "../src/lib/prisma";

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

async function fixture(t: TestContext, base: Date | null = null) {
  const slug = `billing-${randomUUID()}`;
  const { id: tenantId } = await prisma.tenant.create({
    data: {
      slug, name: "Webhook test", premiumExpiresAt: base,
      plan: base ? "PREMIUM" : "FREE", subscriptionStatus: base ? "ACTIVE" : "INACTIVE"
    }
  });
  const events = new Set<string>();
  t.after(async () => {
    await prisma.billingWebhookEvent.deleteMany({ where: { id: { in: [...events] } } });
    await prisma.tenant.delete({ where: { id: tenantId, slug } });
  });

  const tenant = () => prisma.tenant.findUniqueOrThrow({ where: { id: tenantId } });
  async function purchase(method: "PIX" | "CARD", cycle = "MONTHLY") {
    const paymentId = `pay_${randomUUID()}`;
    const session = method === "PIX" ? paymentId : randomUUID();
    const externalReference = `taborflow-${tenantId}-${randomUUID()}`;
    const { id } = await prisma.billingCheckout.create({
      data: {
        tenantId, paymentMethod: method, asaasCheckoutId: session,
        asaasPaymentId: method === "PIX" ? paymentId : null,
        billingCycle: cycle, amount: 50, externalReference, checkoutUrl: "",
        status: method === "PIX" ? "PENDING" : "ACTIVE"
      }
    });
    const row = () => prisma.billingCheckout.findUniqueOrThrow({ where: { id } });
    return { paymentId, session, externalReference, row };
  }

  async function post(event: string, data: object, options: {
    token?: string; id?: string; dateCreated?: string; expected?: number;
  } = {}) {
    const id = options.id ?? randomUUID();
    events.add(id);
    const response = await localFetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "asaas-access-token": options.token ?? "test-webhook-token"
      },
      body: JSON.stringify({ id, event, dateCreated: options.dateCreated, ...data })
    });
    const result = await response.json();
    assert.equal(response.status, options.expected ?? 200, JSON.stringify(result));
    return result;
  }
  return { tenantId, tenant, purchase, post };
}

function futureBase() {
  return new Date(Date.UTC(new Date().getUTCFullYear() + 1, 0, 10));
}
function plusMonths(base: Date, months: number) {
  const value = new Date(base);
  value.setUTCMonth(value.getUTCMonth() + months);
  return value;
}

test("unauthenticated and malformed events cannot activate a checkout or consume its event ID", async t => {
  const { purchase, post, tenant } = await fixture(t);
  const { session } = await purchase("CARD");
  const data = { checkout: { id: session } };
  const id = randomUUID();
  await post("CHECKOUT_PAID", data, { id, token: "invalid", expected: 401 });
  await post("CHECKOUT_PAID", {}, { id, expected: 400 });
  assert.equal((await tenant()).plan, "FREE");
  await post("CHECKOUT_PAID", data, { id });
  assert.equal((await tenant()).plan, "PREMIUM");
});

test("simultaneous Pix polls and webhook retries grant exactly one period", async t => {
  const base = futureBase();
  const { tenantId, purchase, post, tenant } = await fixture(t, base);
  const { paymentId, row } = await purchase("PIX");
  t.mock.method(globalThis, "fetch", async () => Response.json({ id: paymentId, status: "RECEIVED" }));
  const id = randomUUID();
  const data = { payment: { id: paymentId } };
  const [one, two, , poll1, poll2] = await Promise.all([
    post("PAYMENT_RECEIVED", data, { id }),
    post("PAYMENT_RECEIVED", data, { id }),
    post("PAYMENT_RECEIVED", data),
    getAsaasPaymentStatus(tenantId, paymentId),
    getAsaasPaymentStatus(tenantId, paymentId)
  ]);
  assert.equal([one, two].filter(r => r.duplicate).length, 1);
  assert.ok(poll1.paid && poll2.paid);
  assert.equal((await row()).status, "PAID");
  assert.deepEqual((await tenant()).premiumExpiresAt, plusMonths(base, 1));
});

test("concurrent renewals on the same workspace both count, and a refund removes only its purchase", async t => {
  const base = futureBase();
  const { purchase, post, tenant } = await fixture(t, base);
  const pix = await purchase("PIX");
  const card = await purchase("CARD", "YEARLY");
  await Promise.all([
    post("PAYMENT_RECEIVED", { payment: { id: pix.paymentId } }),
    post("CHECKOUT_PAID", { checkout: { id: card.session } })
  ]);
  assert.deepEqual((await tenant()).premiumExpiresAt, plusMonths(base, 13));
  await post("PAYMENT_REFUNDED", { payment: { id: card.paymentId, checkoutSession: card.session } });
  assert.deepEqual((await tenant()).premiumExpiresAt, plusMonths(base, 1));
  await post("PAYMENT_REFUNDED", { payment: { id: pix.paymentId } });
  assert.deepEqual((await tenant()).premiumExpiresAt, base);
});

test("a refunded Pix stays revoked after stale approvals, retries and a delayed poll", async t => {
  const { tenantId, tenant, purchase, post } = await fixture(t);
  const { paymentId, row } = await purchase("PIX");
  const data = { payment: { id: paymentId } };
  await post("PAYMENT_RECEIVED", data);
  const applied = (await row()).entitlementAppliedAt;
  assert.ok(applied);
  await post("PAYMENT_PARTIALLY_REFUNDED", data);
  assert.equal((await tenant()).plan, "PREMIUM");
  await post("PAYMENT_REFUNDED", data);
  await post("PAYMENT_REFUNDED", data);
  await post("PAYMENT_RECEIVED", data);
  t.mock.method(globalThis, "fetch", async () => Response.json({ id: paymentId, status: "RECEIVED" }));
  assert.deepEqual(await getAsaasPaymentStatus(tenantId, paymentId), {
    id: paymentId, status: "REFUNDED", paid: false
  });
  const state = await tenant();
  assert.equal(state.plan, "FREE");
  assert.equal(state.subscriptionStatus, "INACTIVE");
  assert.equal(state.premiumExpiresAt, null);
  assert.deepEqual((await row()).entitlementAppliedAt, applied);
});

test("a refund returned by Pix polling is applied even without the webhook", async t => {
  const { tenantId, tenant, purchase, post } = await fixture(t);
  const { paymentId } = await purchase("PIX");
  await post("PAYMENT_RECEIVED", { payment: { id: paymentId } });
  t.mock.method(globalThis, "fetch", async () => Response.json({ id: paymentId, status: "REFUNDED" }));
  assert.equal((await getAsaasPaymentStatus(tenantId, paymentId)).paid, false);
  assert.equal((await tenant()).plan, "FREE");
});

test("card chargeback suspends only this purchase and restores its original validity on reversal", async t => {
  const { purchase, post, tenant } = await fixture(t);
  const { paymentId, session, row } = await purchase("CARD");
  const data = { payment: { id: paymentId } };
  await post("CHECKOUT_PAID", { checkout: { id: session } });
  const expiration = (await tenant()).premiumExpiresAt;
  assert.ok(expiration);
  await post("PAYMENT_CHARGEBACK_REQUESTED", {
    payment: { id: paymentId, checkoutSession: session }
  }, { dateCreated: "2026-08-02 12:30:00" });
  assert.equal((await row()).asaasPaymentId, paymentId);
  assert.equal((await tenant()).plan, "FREE");
  await post("PAYMENT_CHARGEBACK_DISPUTE", data, { dateCreated: "2026-08-03 12:30:00" });
  await post("CHECKOUT_PAID", { checkout: { id: session } }, { dateCreated: "2026-08-07 12:30:00" });
  await post("PAYMENT_RECEIVED", data, { dateCreated: "2026-08-01 12:30:00" });
  assert.equal((await row()).status, "CHARGEBACK_DISPUTE");
  assert.equal((await tenant()).plan, "FREE");
  await post("PAYMENT_AWAITING_CHARGEBACK_REVERSAL", data, { dateCreated: "2026-08-04 12:30:00" });
  await post("PAYMENT_CONFIRMED", data);
  assert.equal((await tenant()).plan, "FREE");
  await post("PAYMENT_RECEIVED", data, { dateCreated: "2026-08-05 12:30:00" });
  await post("PAYMENT_CHARGEBACK_REQUESTED", data, { dateCreated: "2026-08-02 12:30:00" });
  assert.equal((await row()).status, "PAID");
  assert.deepEqual((await tenant()).premiumExpiresAt, expiration);
});

test("a reversal received before its chargeback prevents a late suspension", async t => {
  const { purchase, post, tenant } = await fixture(t);
  const { paymentId, session } = await purchase("CARD");
  await post("CHECKOUT_PAID", { checkout: { id: session } });
  const expiration = (await tenant()).premiumExpiresAt;
  await post("PAYMENT_CONFIRMED", {
    payment: { id: paymentId, checkoutSession: session, chargeback: { status: "REVERSED" } }
  }, { dateCreated: "2026-08-05 12:30:00" });
  await post("PAYMENT_CHARGEBACK_REQUESTED", { payment: { id: paymentId } },
    { dateCreated: "2026-08-02 12:30:00" });
  assert.equal((await tenant()).plan, "PREMIUM");
  assert.deepEqual((await tenant()).premiumExpiresAt, expiration);
});

test("a dispute and its final refund leave another valid purchase intact", async t => {
  const { purchase, post, tenant } = await fixture(t);
  const card = await purchase("CARD");
  const pix = await purchase("PIX", "YEARLY");
  await post("CHECKOUT_PAID", { checkout: { id: card.session } });
  await post("PAYMENT_RECEIVED", { payment: { id: pix.paymentId } });
  const originalGrant = (await pix.row()).entitlementAppliedAt;
  assert.ok(originalGrant);
  const data = { payment: { id: card.paymentId, checkoutSession: card.session } };
  await post("PAYMENT_CHARGEBACK_REQUESTED", data);
  const expected = plusMonths(originalGrant, 12);
  assert.deepEqual((await tenant()).premiumExpiresAt, expected);
  await post("PAYMENT_REFUNDED", data);
  assert.equal((await tenant()).plan, "PREMIUM");
  assert.deepEqual((await tenant()).premiumExpiresAt, expected);
});

test("an early webhook can be retried once the checkout has been saved", async t => {
  const { tenantId, post, tenant } = await fixture(t);
  const id = randomUUID();
  const session = randomUUID();
  const externalReference = `taborflow-${tenantId}-${randomUUID()}`;
  const data = { checkout: { id: session, externalReference } };
  await post("CHECKOUT_PAID", data, { id, expected: 503 });
  assert.equal(await prisma.billingWebhookEvent.count({ where: { id } }), 0);
  await prisma.billingCheckout.create({
    data: {
      tenantId, asaasCheckoutId: session, externalReference,
      billingCycle: "MONTHLY", amount: 50, checkoutUrl: ""
    }
  });
  await post("CHECKOUT_PAID", data, { id });
  assert.equal((await tenant()).plan, "PREMIUM");
});

test("a card payment can be linked by reference and restored by PAYMENT_CONFIRMED without extending twice", async t => {
  const { purchase, post, tenant } = await fixture(t);
  const { paymentId, session, externalReference } = await purchase("CARD");
  await post("PAYMENT_CONFIRMED", { payment: { id: paymentId, externalReference } });
  assert.equal((await tenant()).plan, "FREE");
  await post("CHECKOUT_PAID", { checkout: { id: session } });
  const expiration = (await tenant()).premiumExpiresAt;
  await post("PAYMENT_CHARGEBACK_REQUESTED", { payment: { id: paymentId } });
  assert.equal((await tenant()).plan, "FREE");
  await post("PAYMENT_CONFIRMED", { payment: { id: paymentId, chargeback: { status: "REVERSED" } } });
  assert.equal((await tenant()).plan, "PREMIUM");
  assert.deepEqual((await tenant()).premiumExpiresAt, expiration);
});

test("a lost card dispute is terminal, even when payment events precede the checkout webhook", async t => {
  const { purchase, post, tenant } = await fixture(t);
  const { paymentId, session, row } = await purchase("CARD");
  await post("PAYMENT_CHARGEBACK_REQUESTED", { payment: { id: paymentId, checkoutSession: session } });
  await post("PAYMENT_REFUNDED", { payment: { id: paymentId } });
  await post("CHECKOUT_PAID", { checkout: { id: session } });
  await post("PAYMENT_CONFIRMED", { payment: { id: paymentId } });
  assert.equal((await row()).status, "REFUNDED");
  assert.equal((await row()).entitlementAppliedAt, null);
  assert.equal((await tenant()).plan, "FREE");
});

test("a refund missing the session ID resolves the payment via Asaas only once", async t => {
  const { purchase, post, tenant } = await fixture(t);
  const { paymentId, session } = await purchase("CARD");
  await post("CHECKOUT_PAID", { checkout: { id: session } });
  const lookup = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, `https://asaas.test/v3/payments/${paymentId}`);
    assert.match(new Headers(init.headers).get("user-agent") ?? "", /^TaborFlow/);
    return Response.json({ id: paymentId, checkoutSession: session });
  });
  const data = { payment: { id: paymentId } };
  await post("PAYMENT_REFUNDED", data);
  await post("PAYMENT_REFUNDED", data);
  assert.equal(lookup.mock.callCount(), 1);
  assert.equal((await tenant()).plan, "FREE");
});

test("canceled and expired checkouts do not grant Premium or revoke other purchases", async t => {
  const { purchase, post, tenant } = await fixture(t);
  const card = await purchase("CARD");
  const pix = await purchase("PIX");
  await post("CHECKOUT_CANCELED", { checkout: { id: card.session } });
  assert.equal((await card.row()).status, "CANCELED");
  await post("PAYMENT_OVERDUE", { payment: { id: pix.paymentId } });
  assert.equal((await pix.row()).status, "EXPIRED");
  assert.equal((await tenant()).plan, "FREE");
  await post("PAYMENT_RECEIVED", { payment: { id: pix.paymentId } });
  await post("PAYMENT_OVERDUE", { payment: { id: pix.paymentId } });
  await post("CHECKOUT_EXPIRED", { checkout: { id: card.session } });
  assert.equal((await card.row()).status, "EXPIRED");
  assert.equal((await pix.row()).status, "PAID");
  assert.equal((await tenant()).plan, "PREMIUM");
});
