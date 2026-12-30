CREATE TABLE "BillingSubscription" (
    "id" SERIAL PRIMARY KEY,
    "tenantId" INTEGER NOT NULL REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "asaasCheckoutId" TEXT NOT NULL UNIQUE,
    "asaasSubscriptionId" TEXT UNIQUE,
    "externalReference" TEXT NOT NULL UNIQUE,
    "checkoutUrl" TEXT NOT NULL,
    "billingCycle" TEXT NOT NULL,
    "amount" DOUBLE PRECISION NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "canceledAt" TIMESTAMP(3)
);

CREATE INDEX "BillingSubscription_tenantId_status_idx" ON "BillingSubscription"("tenantId", "status");
CREATE UNIQUE INDEX "BillingSubscription_open_tenant"
    ON "BillingSubscription"("tenantId") WHERE "status" IN ('PENDING', 'ACTIVE');

ALTER TABLE "BillingCheckout" ADD COLUMN "subscriptionId" INTEGER
    REFERENCES "BillingSubscription"("id") ON DELETE SET NULL ON UPDATE CASCADE;
