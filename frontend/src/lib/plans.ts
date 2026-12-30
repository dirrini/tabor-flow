import { useQuery } from "@apollo/client/react";
import { PREMIUM_PRICES_QUERY } from "../graphql/queries/auth";
import type { Locale } from "./i18n";

export function usePremiumPrices() {
  // Keep billing controls available even when the public catalog cannot load.
  const { data, loading, error, refetch } = useQuery<{
    premiumPrices: { monthly: number | null; annual: number | null };
  }>(PREMIUM_PRICES_QUERY, { fetchPolicy: "no-cache" });
  const prices = loading || error ? null : data?.premiumPrices;
  return {
    monthly: prices?.monthly ?? null,
    annual: prices?.annual ?? null,
    loading,
    refetch
  };
}

export function formatPlanPrice(
  value: number | null,
  locale: Locale,
  loading: boolean
) {
  if (value === null) {
    if (loading) return locale === "pt-BR" ? "Carregando preço…" : "Loading price…";
    return locale === "pt-BR"
      ? "Preço indisponível"
      : "Price unavailable";
  }

  return new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "BRL",
    maximumFractionDigits: 2
  }).format(value);
}
