ALTER TABLE "BillingCheckout"
  ADD COLUMN "asaasPaymentId" TEXT,
  ADD COLUMN "previousPremiumExpiresAt" TIMESTAMP(3),
  ADD COLUMN "lastChargebackEventAt" TIMESTAMP(3);

-- Embedded Pix already stores the payment ID as the checkout identifier.
-- Card payments are associated separately when their payment event arrives.
UPDATE "BillingCheckout"
SET "asaasPaymentId" = "asaasCheckoutId"
WHERE "paymentMethod" = 'PIX';

CREATE UNIQUE INDEX "BillingCheckout_asaasPaymentId_key"
  ON "BillingCheckout"("asaasPaymentId");
CREATE INDEX "BillingCheckout_tenantId_entitlementAppliedAt_idx"
  ON "BillingCheckout"("tenantId", "entitlementAppliedAt");
