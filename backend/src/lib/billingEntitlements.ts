import type { BillingCheckout, Prisma } from "@prisma/client";
import { lockTenantPlanUsage } from "./planLimits";

type Transaction = Prisma.TransactionClient;
export type CheckoutKey = Pick<BillingCheckout, "id" | "tenantId">;

export type BillingUpdate = {
  event: string;
  paymentId?: string;
  occurredAt?: Date;
  chargebackStatus?: string;
};

const holds = new Set([
  "CHARGEBACK_REQUESTED",
  "CHARGEBACK_DISPUTE",
  "AWAITING_CHARGEBACK_REVERSAL"
]);

function isSettlement(event: string) {
  return event === "PAYMENT_RECEIVED" || event === "PAYMENT_CONFIRMED";
}

function isDisputeEvent(event: string) {
  return event === "PAYMENT_CHARGEBACK_REQUESTED" ||
    event === "PAYMENT_CHARGEBACK_DISPUTE" ||
    event === "PAYMENT_AWAITING_CHARGEBACK_REVERSAL";
}

function grantsAccess(checkout: Pick<BillingCheckout, "status" | "entitlementAppliedAt">) {
  return !!checkout.entitlementAppliedAt &&
    checkout.status !== "REFUNDED" && !holds.has(checkout.status);
}

const brasiliaOffset = 3 * 60 * 60 * 1000;
const billingDay = (at: Date) => Math.floor((+at - brasiliaOffset) / 86_400_000);

// Asaas schedules by Brazilian calendar date. Jan 30 -> Feb 28 -> Mar 30.
// Preserve the purchase time and clamp short months without losing the anchor.
export function nextSubscriptionExpiry(start: Date, cycle: string, anchor: Date) {
  const local = new Date(start.getTime() - brasiliaOffset);
  const targetDay = new Date(anchor.getTime() - brasiliaOffset).getUTCDate();
  local.setUTCMonth(local.getUTCMonth() + (cycle === "YEARLY" ? 12 : 1), 1);
  const end = new Date(local);
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  local.setUTCDate(Math.min(targetDay, end.getUTCDate()));
  return new Date(local.getTime() + brasiliaOffset);
}

// Replay purchases at their original grant times. Removing an older purchase
// must not remove a later renewal or restart its validity on the refund date.
async function recalculatePremium(tx: Transaction, tenantId: number) {
  const purchases = await tx.billingCheckout.findMany({
    where: { tenantId, entitlementAppliedAt: { not: null } },
    orderBy: [{ entitlementAppliedAt: "asc" }, { id: "asc" }],
    select: {
      entitlementAppliedAt: true, previousPremiumExpiresAt: true,
      billingCycle: true, status: true, subscriptionId: true
    }
  });

  let expiration = purchases[0]?.previousPremiumExpiresAt ?? null;
  const anchors = new Map<number, Date>();
  for (const purchase of purchases) {
    const applied = purchase.entitlementAppliedAt;
    if (!applied || !grantsAccess(purchase)) continue;
    const afterGap = !expiration || billingDay(applied) > billingDay(expiration);
    expiration = new Date(Math.max(applied.getTime(), expiration?.getTime() ?? 0));
    if (purchase.subscriptionId) {
      const anchor = afterGap ? expiration : anchors.get(purchase.subscriptionId) ?? expiration;
      anchors.set(purchase.subscriptionId, anchor);
      expiration = nextSubscriptionExpiry(expiration, purchase.billingCycle, anchor);
    } else if (purchase.billingCycle === "YEARLY") {
      expiration.setUTCFullYear(expiration.getUTCFullYear() + 1);
    } else {
      expiration.setUTCMonth(expiration.getUTCMonth() + 1);
    }
  }

  const active = expiration && expiration > new Date();
  await tx.tenant.update({
    where: { id: tenantId },
    data: {
      premiumExpiresAt: expiration,
      plan: active ? "PREMIUM" : "FREE",
      subscriptionStatus: active ? "ACTIVE" : expiration ? "EXPIRED" : "INACTIVE"
    }
  });
}

function nextStatus(row: BillingCheckout, update: BillingUpdate) {
  const { event, occurredAt, chargebackStatus } = update;
  const { status, lastChargebackEventAt } = row;
  if (status === "REFUNDED" || event === "PAYMENT_REFUNDED" ||
      chargebackStatus === "DONE") return "REFUNDED";

  if (isDisputeEvent(event)) {
    if (occurredAt && lastChargebackEventAt && (
      occurredAt < lastChargebackEventAt ||
      (!holds.has(status) && +occurredAt === +lastChargebackEventAt)
    )) return status;
    return event.slice("PAYMENT_".length);
  }

  if (holds.has(status)) {
    // Neither a delayed CHECKOUT_PAID nor a stale Pix poll proves reversal.
    if (!isSettlement(event)) return status;
    if (occurredAt && lastChargebackEventAt && occurredAt < lastChargebackEventAt) return status;
    if (chargebackStatus && chargebackStatus !== "REVERSED") return status;
    const awaiting = status === "AWAITING_CHARGEBACK_REVERSAL";
    if (awaiting && event !== "PAYMENT_RECEIVED") return status;
    const newer = occurredAt && lastChargebackEventAt && occurredAt > lastChargebackEventAt;
    if (chargebackStatus !== "REVERSED" && !newer && !awaiting) return status;
    return row.entitlementAppliedAt || isApproval(row, event) ? "PAID" : "PENDING";
  }

  if (event === "PAYMENT_PARTIALLY_REFUNDED") return "PARTIALLY_REFUNDED";
  if (status === "PARTIALLY_REFUNDED") return status;
  if (row.entitlementAppliedAt) return "PAID";
  if (isApproval(row, event)) return "PAID";
  if (event === "CHECKOUT_CANCELED") return "CANCELED";
  if (event === "CHECKOUT_EXPIRED" || event === "PAYMENT_OVERDUE") return "EXPIRED";
  return status;
}

function isApproval(row: BillingCheckout, event: string) {
  if (row.subscriptionId) return isSettlement(event);
  return row.paymentMethod === "PIX"
    ? event === "PAYMENT_RECEIVED"
    : event === "CHECKOUT_PAID";
}

export async function reconcileCheckout(
  tx: Transaction,
  key: CheckoutKey,
  update: BillingUpdate
) {
  // Both Pix polling and webhooks must lock *before* reading the grant.
  // Lock the workspace, not just the purchase: two renewals can race too.
  await lockTenantPlanUsage(tx, key.tenantId);
  const row = await tx.billingCheckout.findUniqueOrThrow({ where: { id: key.id } });
  if (update.paymentId && row.asaasPaymentId && row.asaasPaymentId !== update.paymentId) {
    throw new Error("Asaas payment does not match this checkout.");
  }

  const status = nextStatus(row, update);
  const firstApproval = !row.entitlementAppliedAt && status !== "REFUNDED" &&
    isApproval(row, update.event);
  const data: Prisma.BillingCheckoutUpdateInput = {};
  if (status !== row.status) data.status = status;
  if (update.paymentId && !row.asaasPaymentId) data.asaasPaymentId = update.paymentId;
  const reversal = isSettlement(update.event) &&
    (update.chargebackStatus === "REVERSED" || (holds.has(row.status) && !holds.has(status)));
  if ((isDisputeEvent(update.event) || reversal) && update.occurredAt &&
      (!row.lastChargebackEventAt || update.occurredAt > row.lastChargebackEventAt)) {
    data.lastChargebackEventAt = update.occurredAt;
  }
  if (firstApproval) {
    const tenant = await tx.tenant.findUniqueOrThrow({
      where: { id: row.tenantId },
      select: {
        premiumExpiresAt: true,
        billingCheckouts: {
          where: { entitlementAppliedAt: { not: null } },
          orderBy: { entitlementAppliedAt: "desc" },
          take: 1,
          select: { entitlementAppliedAt: true }
        }
      }
    });
    // PostgreSQL stores these dates to millisecond precision. Preserve grant
    // order even for simultaneous purchases approved in reverse ID order.
    const last = tenant.billingCheckouts[0]?.entitlementAppliedAt;
    data.previousPremiumExpiresAt = tenant.premiumExpiresAt;
    data.entitlementAppliedAt = new Date(Math.max(Date.now(), (last?.getTime() ?? 0) + 1));
  }
  const saved = Object.keys(data).length
    ? await tx.billingCheckout.update({ where: { id: row.id }, data })
    : row;
  if (grantsAccess(row) !== grantsAccess(saved)) {
    await recalculatePremium(tx, row.tenantId);
  }
  return { status: saved.status, paid: grantsAccess(saved) };
}
