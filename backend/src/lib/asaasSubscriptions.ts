import { randomUUID } from "node:crypto";
import type { BillingSubscription, Prisma } from "@prisma/client";
import { asaasRequest, priceForCycle, requiredEnvironment } from "./asaasClient";
import type { BillingCycle } from "./asaas";
import { reconcileCheckout, type BillingUpdate } from "./billingEntitlements";
import { hasPremiumAccess, lockTenantPlanUsage } from "./planLimits";
import { prisma } from "./prisma";

type Tx = Prisma.TransactionClient;

const checkoutMinutes = 60;

export async function currentSubscription(tenantId: number, db: Tx = prisma) {
  const existing = await db.billingSubscription.findFirst({
    where: { tenantId, status: { in: ["ACTIVE", "PENDING"] } }
  });
  if (!existing || existing.status !== "PENDING" ||
      Date.now() < +existing.createdAt + (checkoutMinutes + 5) * 60_000) return existing;

  // Recover a missed CHECKOUT_EXPIRED. Check with Asaas before allowing a
  // second contract, since a delayed payment webhook may still be in flight.
  const invoices = await asaasRequest<{
    totalCount: number; data: { checkoutSession?: string; subscription?: string }[] | null
  }>("/payments?checkoutSession=" + encodeURIComponent(existing.asaasCheckoutId));
  const paidCheckout = invoices.data?.find(p => p.checkoutSession === existing.asaasCheckoutId && p.subscription);
  if (!paidCheckout && invoices.totalCount !== 0) throw new Error("Cannot verify checkout status.");
  await db.billingSubscription.updateMany({
    where: { id: existing.id, status: "PENDING", asaasSubscriptionId: null },
    data: paidCheckout
      ? { status: "ACTIVE", asaasSubscriptionId: paidCheckout.subscription }
      : { status: "EXPIRED" }
  });
  return db.billingSubscription.findFirst({
    where: { tenantId, status: { in: ["ACTIVE", "PENDING"] } }
  });
}

// The gateway owns the renewal schedule. Only an actual charge grants a period.
export async function createAsaasCheckout(input: { tenantId: number; billingCycle: BillingCycle; acceptedAmount: number }) {
  const { tenantId, billingCycle } = input;
  const amount = priceForCycle(billingCycle);
  const callback = requiredEnvironment("APP_URL").replace(/\/$/, "") + "/app/workspace";
  const externalReference = `taborflow-${tenantId}-${randomUUID()}`;
  return prisma.$transaction(async tx => {
    await lockTenantPlanUsage(tx, tenantId);
    const current = await currentSubscription(tenantId, tx);
    if (input.acceptedAmount !== (current?.amount ?? amount)) {
      throw new Error("The price has changed. Refresh and confirm the current price.");
    }
    if (current) {
      if (current.status === "PENDING" && current.billingCycle === billingCycle) {
        return { id: current.asaasCheckoutId, url: current.checkoutUrl };
      }
      throw new Error("A subscription or checkout already exists.");
    }
    const workspace = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId } });
    if (hasPremiumAccess(workspace)) throw new Error("The current paid period has not ended.");
    const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Sao_Paulo" }).format(new Date());
    const checkout = await asaasRequest<{ id?: string; link?: string }>("/checkouts", {
      method: "POST",
      body: JSON.stringify({
        billingTypes: ["CREDIT_CARD"], chargeTypes: ["RECURRENT"],
        subscription: { cycle: billingCycle, nextDueDate: today },
        minutesToExpire: checkoutMinutes, externalReference,
        callback: {
          successUrl: callback + "?checkout=success",
          cancelUrl: callback + "?checkout=cancel",
          expiredUrl: callback + "?checkout=expired"
        },
        items: [{
          externalReference: "premium-" + billingCycle.toLowerCase(),
          name: "TaborFlow Premium",
          description: billingCycle === "MONTHLY"
            ? "Assinatura com renovação automática mensal"
            : "Assinatura com renovação automática anual",
          quantity: 1, value: amount
        }]
      })
    });
    if (!checkout.id || !checkout.link) throw new Error("Missing Asaas checkout ID or link.");
    await tx.billingSubscription.create({
      data: {
        tenantId, billingCycle, amount, externalReference,
        asaasCheckoutId: checkout.id, checkoutUrl: checkout.link
      }
    });
    return { id: checkout.id, url: checkout.link };
  }, { timeout: 20000 });
}

async function markCanceled(tx: Tx, id: number) {
  await tx.billingSubscription.update({
    where: { id }, data: { status: "CANCELED", canceledAt: new Date() }
  });
  await tx.billingCheckout.updateMany({
    where: { subscriptionId: id, entitlementAppliedAt: null, status: { in: ["PENDING", "EXPIRED"] } },
    data: { status: "CANCELED" }
  });
}

export async function cancelPremiumSubscription(tenantId: number, expected: { id: string; expectedStatus: string }) {
  return prisma.$transaction(async tx => {
    await lockTenantPlanUsage(tx, tenantId);
    const current = await currentSubscription(tenantId, tx);
    if (!current) return true;
    if (String(current.id) !== expected.id || current.status !== expected.expectedStatus) {
      throw new Error("Subscription changed. Refresh before cancelling.");
    }
    const id = current.asaasSubscriptionId;
    if (id) {
      const result = await asaasRequest<{ deleted?: boolean; id?: string }>(
        "/subscriptions/" + encodeURIComponent(id), { method: "DELETE" }
      );
      if (!result.deleted || (result.id && result.id !== id)) throw new Error("Subscription deletion not confirmed.");
    } else {
      const result = await asaasRequest<{ status?: string; id?: string; success?: boolean }>(
        "/checkouts/" + encodeURIComponent(current.asaasCheckoutId) + "/cancel", { method: "POST" }
      );
      if (result.success === false || (result.id && result.id !== current.asaasCheckoutId) ||
          (result.status && result.status !== "CANCELED")) throw new Error("Checkout cancellation not confirmed.");
    }
    // Never edit the paid ledger or the expiry when stopping future charges.
    await markCanceled(tx, current.id);
    return true;
  }, { timeout: 20000 });
}

export type SubscriptionDetails = {
  id?: string;
  checkoutSession?: string | null;
  externalReference?: string | null;
  cycle?: string;
  billingType?: string;
  value?: number;
  status?: string;
  deleted?: boolean;
};

export async function locateSubscription(details: SubscriptionDetails) {
  const { id } = details;
  const known = id ? await prisma.billingSubscription.findUnique({ where: { asaasSubscriptionId: id } }) : null;
  let session = details.checkoutSession;
  let reference = details.externalReference;
  let match = known;
  if (!match && !session && reference) {
    match = await prisma.billingSubscription.findUnique({ where: { externalReference: reference } });
  }
  // Some PAYMENT_* events only contain the subscription ID, even on the first payment.
  if (!match && !session && id) {
    const remote = await asaasRequest<SubscriptionDetails>("/subscriptions/" + encodeURIComponent(id));
    if (remote.id !== id) throw new Error("Asaas subscription mismatch.");
    session = remote.checkoutSession;
    reference = remote.externalReference;
    if (!session && reference) {
      match = await prisma.billingSubscription.findUnique({ where: { externalReference: reference } });
    }
  }
  if (!match && session) {
    match = await prisma.billingSubscription.findUnique({ where: { asaasCheckoutId: session } });
  }
  if (!match) return null;
  if ((session && session !== match.asaasCheckoutId) ||
      (id && match.asaasSubscriptionId && match.asaasSubscriptionId !== id) ||
      (details.cycle && details.cycle !== match.billingCycle) ||
      (details.billingType && details.billingType !== "CREDIT_CARD") ||
      (details.value != null && details.value !== match.amount)) {
    throw new Error("Inconsistent subscription details.");
  }
  return match;
}

export async function reconcileSubscription(
  tx: Tx, key: BillingSubscription, details: SubscriptionDetails, update: BillingUpdate
) {
  await lockTenantPlanUsage(tx, key.tenantId);
  const row = await tx.billingSubscription.findUniqueOrThrow({ where: { id: key.id } });
  if (row.asaasSubscriptionId && details.id && details.id !== row.asaasSubscriptionId) {
    throw new Error("Checkout already associated with a different subscription.");
  }
  const changes: Prisma.BillingSubscriptionUpdateInput = {};
  if (details.id && !row.asaasSubscriptionId) changes.asaasSubscriptionId = details.id;
  const { event, paymentId } = update;
  if (row.status === "PENDING" || row.status === "ACTIVE") {
    const stopped = event === "SUBSCRIPTION_DELETED" || event === "SUBSCRIPTION_INACTIVATED" ||
      (event.startsWith("SUBSCRIPTION_") && (details.deleted || details.status === "INACTIVE"));
    if (stopped || (row.status === "PENDING" && event === "CHECKOUT_CANCELED")) {
      await markCanceled(tx, row.id);
    } else if (row.status === "PENDING" && event === "CHECKOUT_EXPIRED") {
      changes.status = "EXPIRED";
    } else if (details.id && row.status === "PENDING") {
      changes.status = "ACTIVE";
    }
  }
  if (Object.keys(changes).length) {
    await tx.billingSubscription.update({ where: { id: row.id }, data: changes });
  }
  if (!paymentId) return;
  // Keep renewals individually reversible, even if settlement and confirmation arrive together.
  let payment = await tx.billingCheckout.findUnique({ where: { asaasPaymentId: paymentId } });
  if (payment && payment.subscriptionId !== row.id) throw new Error("Payment belongs to a different subscription.");
  if (!payment) {
    payment = await tx.billingCheckout.create({
      data: {
        tenantId: row.tenantId, subscriptionId: row.id, billingCycle: row.billingCycle,
        paymentMethod: "CARD", amount: row.amount, status: row.status === "CANCELED" ? "CANCELED" : "PENDING",
        asaasCheckoutId: paymentId, asaasPaymentId: paymentId,
        externalReference: row.externalReference + "-" + paymentId, checkoutUrl: ""
      }
    });
  }
  await reconcileCheckout(tx, payment, update);
}
