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

export function priceForCycle(
  billingCycle: BillingCycle
) {
  const variable =
    billingCycle === "MONTHLY"
      ? "PREMIUM_MONTHLY_PRICE"
      : "PREMIUM_ANNUAL_PRICE";
  const value = Number(
    requiredEnvironment(variable)
  );

  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(
      `${variable} must be a positive number.`
    );
  }

  return value;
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
