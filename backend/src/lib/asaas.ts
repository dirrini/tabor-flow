import {
  randomUUID,
  timingSafeEqual
} from "node:crypto";
import type {
  Request,
  Response
} from "express";
import { reconcileCheckout, type CheckoutKey } from "./billingEntitlements";

import { asaasRequest, priceForCycle, PriceChangedError } from "./asaasClient";
import { currentSubscription, locateSubscription, reconcileSubscription, type SubscriptionDetails } from "./asaasSubscriptions";
export { createAsaasCheckout, cancelPremiumSubscription } from "./asaasSubscriptions";
import { prisma } from "./prisma";

export type BillingCycle =
  | "MONTHLY"
  | "YEARLY";

type PaymentResponse = {
  id?: string;
  status?: string;
  invoiceUrl?: string;
  subscription?: string | null;
  value?: number;
  billingType?: string;
  checkoutSession?: string | null;
  externalReference?: string | null;
  chargeback?: { status?: string } | null;
};

type PixQrCodeResponse = {
  encodedImage?: string;
  payload?: string;
  expirationDate?: string;
};

type AsaasWebhook = {
  id?: string;
  event?: string;
  dateCreated?: string;
  checkout?: {
    id?: string;
    externalReference?: string;
  };
  payment?: PaymentResponse;
  subscription?: SubscriptionDetails;
};

function safeTokenMatches(
  received: string | undefined,
  expected: string
) {
  if (!received) return false;

  const receivedBuffer =
    Buffer.from(received);
  const expectedBuffer =
    Buffer.from(expected);

  return (
    receivedBuffer.length ===
      expectedBuffer.length &&
    timingSafeEqual(
      receivedBuffer,
      expectedBuffer
    )
  );
}

export async function createAsaasPixPayment(
  input: {
    tenantId: number;
    customerName: string;
    customerEmail: string;
    cpfCnpj: string;
    billingCycle: BillingCycle;
    acceptedAmount: number;
  }
) {
  const amount = priceForCycle(input.billingCycle);
  if (input.acceptedAmount !== amount) throw new PriceChangedError();
  if (await currentSubscription(input.tenantId)) throw new Error("A subscription already exists.");
  const tenant =
    await prisma.tenant.findUnique({
      where: {
        id: input.tenantId
      },
      select: {
        asaasCustomerId: true
      }
    });

  if (!tenant) {
    throw new Error(
      "Workspace not found."
    );
  }

  let customerId =
    tenant.asaasCustomerId;

  if (!customerId) {
    const customer =
      await asaasRequest<{
        id?: string;
      }>("/customers", {
        method: "POST",
        body: JSON.stringify({
          name: input.customerName,
          cpfCnpj: input.cpfCnpj,
          email: input.customerEmail,
          externalReference:
            `taborflow-tenant-${input.tenantId}`,
          notificationDisabled: true
        })
      });

    if (!customer.id) {
      throw new Error(
        "Asaas did not return a customer id."
      );
    }

    customerId = customer.id;
    await prisma.tenant.update({
      where: {
        id: input.tenantId
      },
      data: {
        asaasCustomerId: customerId
      }
    });
  }

  const externalReference =
    `taborflow-${input.tenantId}-${randomUUID()}`;
  const dueDate =
    new Date().toISOString().slice(0, 10);
  const payment =
    await asaasRequest<PaymentResponse>(
      "/payments",
      {
        method: "POST",
        body: JSON.stringify({
          customer: customerId,
          billingType: "PIX",
          value: amount,
          dueDate,
          description:
            input.billingCycle === "MONTHLY"
              ? "TaborFlow Premium - 1 mês"
              : "TaborFlow Premium - 1 ano",
          externalReference
        })
      }
    );

  if (!payment.id) {
    throw new Error(
      "Asaas did not return a payment id."
    );
  }

  // Keep the payment reconcilable even if the QR request fails.
  await prisma.billingCheckout.create({
    data: {
      tenantId: input.tenantId,
      asaasCheckoutId: payment.id,
      asaasPaymentId: payment.id,
      externalReference,
      billingCycle:
        input.billingCycle,
      amount,
      paymentMethod: "PIX",
      status:
        payment.status || "PENDING",
      checkoutUrl:
        payment.invoiceUrl || ""
    }
  });

  const qrCode =
    await asaasRequest<PixQrCodeResponse>(
      `/payments/${encodeURIComponent(
        payment.id
      )}/pixQrCode`
    );

  if (
    !qrCode.encodedImage ||
    !qrCode.payload
  ) {
    throw new Error(
      "Asaas did not return Pix QR Code data."
    );
  }

  return {
    id: payment.id,
    encodedImage:
      qrCode.encodedImage,
    payload: qrCode.payload,
    expirationDate:
      qrCode.expirationDate ?? null,
    status:
      payment.status || "PENDING"
  };
}

export async function getAsaasPaymentStatus(
  tenantId: number,
  paymentId: string
) {
  const checkout =
    await prisma.billingCheckout.findFirst({
      where: {
        tenantId,
        asaasCheckoutId: paymentId,
        paymentMethod: "PIX"
      }
    });

  if (!checkout) {
    throw new Error(
      "Payment not found."
    );
  }

  const payment =
    await asaasRequest<PaymentResponse>(
      `/payments/${encodeURIComponent(
        paymentId
      )}`
    );
  if (payment.id && payment.id !== paymentId) {
    throw new Error("Unexpected Asaas payment id.");
  }
  const state = await prisma.$transaction(tx =>
    reconcileCheckout(tx, checkout, {
      event: `PAYMENT_${payment.status ?? "PENDING"}`,
      paymentId,
      chargebackStatus: payment.chargeback?.status
    })
  );
  return { id: paymentId, ...state };
}

const checkoutKey = { id: true, tenantId: true } as const;

// Card webhooks use a payment ID distinct from the checkout session ID.
// Prefer a previously verified association. Never associate Pix by reference.
async function findPaymentCheckout(payment: PaymentResponse, paymentId: string) {
  const known = await prisma.billingCheckout.findFirst({
    where: {
      OR: [
        { asaasPaymentId: paymentId },
        // Also cover Pix created by the old API during a rolling deployment.
        { paymentMethod: "PIX", asaasCheckoutId: paymentId }
      ]
    },
    select: checkoutKey
  });
  if (known) return known;

  const bySession = async (details: PaymentResponse) => {
    if (!details.checkoutSession && !details.externalReference) return null;
    return prisma.billingCheckout.findFirst({
      where: {
        paymentMethod: "CARD",
        ...(details.checkoutSession
          ? { asaasCheckoutId: details.checkoutSession }
          : { externalReference: details.externalReference! })
      },
      select: checkoutKey
    });
  };

  const match = await bySession(payment);
  if (match || payment.checkoutSession) return match;

  // Some webhook versions omit checkoutSession. Resolve it before taking
  // any database locks. A transient API failure must allow webhook retries.
  const details = await asaasRequest<PaymentResponse>(
    `/payments/${encodeURIComponent(paymentId)}`
  );
  if (details.id !== paymentId) throw new Error("Unexpected Asaas payment id.");
  return bySession(details);
}

function eventDate(value?: string) {
  if (typeof value !== "string" || !value) return undefined;
  // Asaas sends local Brasilia times without an offset, in addition to ISO dates.
  const normalized = /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(\.\d+)?$/.test(value)
    ? value.replace(" ", "T") + "-03:00"
    : value;
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

const paymentEvents = new Set([
  "PAYMENT_CREATED",
  "PAYMENT_RECEIVED", "PAYMENT_CONFIRMED", "PAYMENT_OVERDUE",
  "PAYMENT_REFUNDED", "PAYMENT_PARTIALLY_REFUNDED",
  "PAYMENT_CHARGEBACK_REQUESTED", "PAYMENT_CHARGEBACK_DISPUTE",
  "PAYMENT_AWAITING_CHARGEBACK_REVERSAL"
]);

const subscriptionEvents = new Set([
  "SUBSCRIPTION_CREATED", "SUBSCRIPTION_UPDATED", "SUBSCRIPTION_INACTIVATED", "SUBSCRIPTION_DELETED"
]);

export async function handleAsaasWebhook(
  req: Request,
  res: Response
) {
  const expectedToken =
    process.env.ASAAS_WEBHOOK_TOKEN
      ?.trim();

  if (
    !expectedToken ||
    !safeTokenMatches(
      req.header(
        "asaas-access-token"
      ),
      expectedToken
    )
  ) {
    res.status(401).json({
      error: "invalid_webhook_token"
    });
    return;
  }

  const payload = req.body as AsaasWebhook | undefined;
  const eventId = payload?.id;
  const eventType = payload?.event;
  const payment = payload?.payment;
  const paymentEvent = typeof eventType === "string" && eventType.startsWith("PAYMENT_");
  const subscriptionEvent = typeof eventType === "string" && subscriptionEvents.has(eventType);
  const resourceId = paymentEvent ? payment?.id : subscriptionEvent ? payload?.subscription?.id : payload?.checkout?.id;
  if (typeof eventId !== "string" || !eventId ||
      typeof eventType !== "string" || !eventType ||
      typeof resourceId !== "string" || !resourceId) {
    res.status(400).json({ error: "invalid_webhook_payload" });
    return;
  }

  try {
    const existing = await prisma.billingWebhookEvent.findUnique({ where: { id: eventId } });
    if (existing) {
      res.status(200).json({ received: true, duplicate: true });
      return;
    }

    const details: SubscriptionDetails = subscriptionEvent ? payload!.subscription! :
      paymentEvent ? {
        id: payment?.subscription ?? undefined,
        checkoutSession: payment?.checkoutSession, externalReference: payment?.externalReference,
        billingType: payment?.billingType, value: payment?.value
      } : { checkoutSession: payload?.checkout?.id };
    const recurring = subscriptionEvent || eventType.startsWith("CHECKOUT_") || paymentEvents.has(eventType)
      ? await locateSubscription(details) : null;
    let key: CheckoutKey | null = null;
    if (!recurring && payment && paymentEvents.has(eventType) && !payment.subscription && eventType !== "PAYMENT_CREATED") {
      key = await findPaymentCheckout(payment, resourceId);
    } else if (!recurring && eventType.startsWith("CHECKOUT_")) {
      key = await prisma.billingCheckout.findFirst({
        where: { paymentMethod: "CARD", asaasCheckoutId: resourceId },
        select: checkoutKey
      });
    }
    if (!key && !recurring) {
      // Creation can precede our local INSERT. Ask Asaas to retry a financial
      // change for this application, but ignore unrelated account activity.
      const reference = payment?.externalReference ?? payload?.checkout?.externalReference ?? payload?.subscription?.externalReference;
      if (reference?.startsWith("taborflow-") &&
          ((paymentEvents.has(eventType) && eventType !== "PAYMENT_CREATED") || subscriptionEvent || eventType === "CHECKOUT_PAID")) {
        res.status(503).json({ error: "checkout_not_ready" });
        return;
      }
      res.status(200).json({ received: true, ignored: true });
      return;
    }

    const duplicate = await prisma.$transaction(async tx => {
      const inserted = await tx.billingWebhookEvent.createMany({
        data: [{ id: eventId, eventType }],
        skipDuplicates: true
      });
      if (!inserted.count) return true;
      const update = {
        event: eventType,
        paymentId: paymentEvent ? resourceId : undefined,
        chargebackStatus: payment?.chargeback?.status,
        occurredAt: eventDate(payload?.dateCreated)
      };
      if (recurring) await reconcileSubscription(tx, recurring, details, update);
      else if (key) await reconcileCheckout(tx, key, update);
      return false;
    });
    res.status(200).json(duplicate ? { received: true, duplicate } : { received: true });
  } catch (error) {
    console.error("Unable to process Asaas webhook.", error);
    res.status(500).json({ error: "webhook_processing_failed" });
  }
}
