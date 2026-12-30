import type { BillingCycle } from "./asaas";

export function requiredEnvironment(
  name: string
) {
  const value = process.env[name]?.trim();

  if (!value) {
    throw new Error(
      `${name} is required for Asaas billing.`
    );
  }

  return value;
}

export function premiumPrice(cycle: BillingCycle): number | null {
  const raw = cycle === "MONTHLY"
    ? process.env.PREMIUM_MONTHLY_PRICE ?? "5.99"
    : process.env.PREMIUM_ANNUAL_PRICE ?? "59.90";
  // Never advertise a rounded price or silently replace an invalid override.
  const decimal = raw.trim().replace(",", ".");
  if (!/^\d+(?:\.\d{1,2})?$/.test(decimal)) return null;
  const amount = Number(decimal);
  return amount > 0 && Number.isFinite(amount) ? amount : null;
}

export function priceForCycle(cycle: BillingCycle) {
  const price = premiumPrice(cycle);
  if (price === null) throw new Error(`Invalid Premium price for ${cycle}.`);
  return price;
}

export class PriceChangedError extends Error {
  constructor() {
    super("The price has changed. Refresh and confirm the current price.");
  }
}

function asaasConfiguration() {
  return {
    apiKey:
      requiredEnvironment("ASAAS_API_KEY"),
    apiUrl: (
      process.env.ASAAS_API_URL?.trim() ||
      "https://api-sandbox.asaas.com/v3"
    ).replace(/\/$/, "")
  };
}

export async function asaasRequest<T>(
  path: string,
  init?: RequestInit
) {
  const { apiKey, apiUrl } =
    asaasConfiguration();
  const response = await fetch(
    `${apiUrl}${path}`,
    {
      ...init,
      signal: AbortSignal.timeout(12000),
      redirect: "error",
      headers: {
        accept: "application/json",
        access_token: apiKey,
        "User-Agent": "TaborFlow/1.0",
        ...(init?.body
          ? {
              "Content-Type":
                "application/json"
            }
          : {}),
        ...init?.headers
      }
    }
  );
  const body = (response.status === 204 ? {} : await response.json()) as
    T & {
      errors?: Array<{
        description?: string;
      }>;
    };

  if (!response.ok) {
    const description = body.errors
      ?.map((error) =>
        error.description
      )
      .filter(Boolean)
      .join("; ");

    throw new Error(
      description ||
      `Asaas request failed with status ${response.status}.`
    );
  }

  return body;
}
