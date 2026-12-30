import {
  useEffect,
  useRef,
  useState,
  type ReactNode
} from "react";
import {
  useLazyQuery,
  useMutation,
  useQuery
} from "@apollo/client/react";
import { CombinedGraphQLErrors } from "@apollo/client/errors";
import {
  ArrowRight,
  CalendarDays,
  Check,
  CheckCircle2,
  Copy,
  CreditCard,
  FolderKanban,
  LockKeyhole,
  QrCode,
  Sparkles,
  Users
} from "lucide-react";
import {
  Navigate,
  useSearchParams
} from "react-router-dom";

import {
  CANCEL_PREMIUM_SUBSCRIPTION_MUTATION,
  CREATE_PREMIUM_CHECKOUT_MUTATION,
  CREATE_PREMIUM_PIX_PAYMENT_MUTATION,
  WORKSPACE_BILLING_QUERY,
  PREMIUM_PAYMENT_STATUS_QUERY
} from "../graphql/queries/auth";
import { useI18n } from "../lib/i18n";
import { formatPlanPrice, usePremiumPrices } from "../lib/plans";

type WorkspaceQueryData = {
  me: {
    role: string;
    tenant: {
      id: string;
      name: string;
      slug: string;
      plan: "FREE" | "PREMIUM";
      subscriptionStatus: string;
      premiumExpiresAt: string | null;
      premiumSubscription: {
        id: string;
        status: "ACTIVE" | "PENDING";
        billingCycle: BillingCycle;
        amount: number;
      } | null;
      usage: {
        users: number;
        userLimit: number | null;
        activeProjects: number;
        activeProjectLimit: number | null;
        consolidatedTimeline: boolean;
      };
    };
  } | null;
};

type BillingCycle = "MONTHLY" | "YEARLY";
type PaymentMethod = "PIX" | "CARD";
const CARD_POLL_TIMEOUT_MS = 5 * 60 * 1000;

type CheckoutMutationData = {
  createPremiumCheckout: {
    id: string;
    url: string;
  };
};

type PixPayment = {
  id: string;
  encodedImage: string;
  payload: string;
  expirationDate: string | null;
  status: string;
};

type PixPaymentMutationData = {
  createPremiumPixPayment: PixPayment;
};

type PaymentStatusData = {
  premiumPaymentStatus: {
    id: string;
    status: string;
    paid: boolean;
  };
};

export default function Workspace() {
  const { locale, tr } = useI18n();
  const prices = usePremiumPrices();
  const [searchParams] =
    useSearchParams();
  const checkoutResult =
    searchParams.get("checkout");
  const [chosenCycle, setBillingCycle] =
    useState<BillingCycle>("MONTHLY");
  const [chosenMethod, setPaymentMethod] =
    useState<PaymentMethod>("PIX");
  const [acceptedRenewal, setAcceptedRenewal] =
    useState<{ billingCycle: BillingCycle; amount: number } | null>(null);
  const [cancellation, setCancellation] =
    useState<"SUBSCRIPTION_CANCELED" | "CHECKOUT_CANCELED" | "ERROR" | null>(null);
  const [cpfCnpj, setCpfCnpj] =
    useState("");
  const [pixPayment, setPixPayment] =
    useState<PixPayment | null>(null);
  const [pixCopied, setPixCopied] =
    useState(false);
  const [
    paymentConfirmed,
    setPaymentConfirmed
  ] = useState(false);
  const [
    waitingForCard,
    setWaitingForCard
  ] = useState(false);
  const [cardPollingPaused, setCardPollingPaused] = useState(false);
  const [
    popupBlocked,
    setPopupBlocked
  ] = useState(false);
  const checkoutWindowRef =
    useRef<Window | null>(null);
  const { data, loading, refetch, startPolling, stopPolling } =
    useQuery<WorkspaceQueryData>(WORKSPACE_BILLING_QUERY, {
      fetchPolicy: "cache-and-network"
    });
  const subscription = data?.me?.tenant.premiumSubscription;
  const isActive = subscription?.status === "ACTIVE";
  const isPending = subscription?.status === "PENDING";
  const isPremium = data?.me?.tenant.plan === "PREMIUM";
  // Asaas may create the subscription before it confirms the first payment.
  const awaitingCardPayment = isActive && !isPremium;
  const trackCard = data?.me?.role === "ADMIN" &&
    (waitingForCard || isPending || awaitingCardPayment);
  const [cancelSubscription, { loading: canceling }] =
    useMutation<{ cancelPremiumSubscription: boolean }>(
      CANCEL_PREMIUM_SUBSCRIPTION_MUTATION
    );
  const [
    createCheckout,
    {
      loading: creatingCheckout,
      error: checkoutError,
      reset: resetCheckout
    }
  ] = useMutation<CheckoutMutationData>(
    CREATE_PREMIUM_CHECKOUT_MUTATION
  );
  const [
    createPixPayment,
    {
      loading: creatingPix,
      error: pixError,
      reset: resetPix
    }
  ] =
    useMutation<PixPaymentMutationData>(
      CREATE_PREMIUM_PIX_PAYMENT_MUTATION
    );
  const [checkPaymentStatus] =
    useLazyQuery<PaymentStatusData>(
      PREMIUM_PAYMENT_STATUS_QUERY,
      {
        fetchPolicy: "no-cache"
      }
    );

  useEffect(() => {
    if (!pixPayment && (!trackCard || cardPollingPaused)) return;
    startPolling(3000);
    const timer = pixPayment ? undefined : window.setTimeout(
      () => setCardPollingPaused(true),
      CARD_POLL_TIMEOUT_MS
    );
    return () => {
      window.clearTimeout(timer);
      stopPolling();
    };
  }, [trackCard, cardPollingPaused, pixPayment, startPolling, stopPolling]);

  useEffect(() => {
    if (!waitingForCard) return;

    const monitor = window.setInterval(
      () => {
        if (
          !checkoutWindowRef.current ||
          checkoutWindowRef.current.closed
        ) {
          window.clearInterval(monitor);
          checkoutWindowRef.current = null;
          setWaitingForCard(false);
        }
      },
      500
    );

    return () => {
      window.clearInterval(monitor);
    };
  }, [waitingForCard]);

  useEffect(() => {
    if (!pixPayment) return;
    let checking = false;

    const check = async () => {
      if (checking) return;
      checking = true;

      try {
        const result =
          await checkPaymentStatus({
            variables: {
              paymentId: pixPayment.id
            }
          });

        if (
          result.data
            ?.premiumPaymentStatus.paid
        ) {
          setPixPayment(null);
          await refetch();
          setPaymentConfirmed(true);
          const scrollContainer =
            document.querySelector<HTMLElement>(
              "[data-app-scroll-container]"
            );

          if (scrollContainer) {
            scrollContainer.scrollTo({
              top: 0,
              behavior: "smooth"
            });
          } else {
            window.scrollTo({
              top: 0,
              behavior: "smooth"
            });
          }
        }
      } finally {
        checking = false;
      }
    };

    const timer = window.setInterval(
      check,
      3000
    );

    return () => {
      window.clearInterval(timer);
    };
  }, [
    checkPaymentStatus,
    pixPayment,
    refetch
  ]);

  useEffect(() => {
    if (!paymentConfirmed) return;

    const timer = window.setTimeout(
      () => {
        setPaymentConfirmed(false);
      },
      7000
    );

    return () => {
      window.clearTimeout(timer);
    };
  }, [paymentConfirmed]);

  useEffect(() => {
    if (waitingForCard && isActive && isPremium) {
      checkoutWindowRef.current?.close();
      checkoutWindowRef.current = null;
      setWaitingForCard(false);
    }
  }, [isActive, isPremium, waitingForCard]);

  if (loading && !data) {
    return (
      <p className="text-slate-500">
        {tr("Carregando workspace...", "Loading workspace...")}
      </p>
    );
  }

  if (!data?.me || data.me.role !== "ADMIN") {
    return <Navigate to="/app" replace />;
  }

  const workspace = data.me.tenant;
  const billingCycle = subscription?.billingCycle ?? chosenCycle;
  const paymentMethod = subscription ? "CARD" : isPremium ? "PIX" : chosenMethod;
  function paymentHeading() {
    if (awaitingCardPayment) {
      return tr("Aguardando confirmação do pagamento", "Awaiting payment confirmation");
    }
    if (isActive) return tr("Assinatura ativa", "Active subscription");
    if (isPending) return tr("Assinatura pendente", "Pending subscription");
    if (isPremium) return tr("Estender com Pix", "Extend with Pix");
    return tr("Forma de pagamento", "Payment method");
  }

  const selectedPrice = subscription?.amount ?? (
    billingCycle === "MONTHLY" ? prices.monthly : prices.annual
  );
  const formattedPrice = formatPlanPrice(selectedPrice, locale, prices.loading);
  const paymentError = paymentMethod === "CARD" ? checkoutError : pixError;
  const priceChanged = CombinedGraphQLErrors.is(paymentError) &&
    paymentError.errors.some(error => error.extensions?.code === "PRICE_CHANGED");
  const renewalAccepted = acceptedRenewal?.billingCycle === billingCycle
    && acceptedRenewal.amount === selectedPrice;
  const selectionLocked = creatingCheckout || creatingPix || waitingForCard || !!pixPayment;
  const period = billingCycle === "MONTHLY"
    ? tr("por mês", "per month")
    : tr("por ano", "per year");
  const premiumExpirationDate =
    workspace.premiumExpiresAt
      ? new Date(
          workspace.premiumExpiresAt
        )
      : null;
  const premiumExpiration =
    premiumExpirationDate &&
    !Number.isNaN(
      premiumExpirationDate.getTime()
    )
      ? new Intl.DateTimeFormat(
          locale === "pt-BR"
            ? "pt-BR"
            : "en-US",
          {
            dateStyle: "long",
            timeZone: "UTC"
          }
        ).format(premiumExpirationDate)
      : null;

  const cancellationTerms = premiumExpiration && isPremium
    ? tr(
        `Ao cancelar, você mantém o Premium até ${premiumExpiration}. Não há reembolso automático.`,
        `If you cancel, you keep Premium until ${premiumExpiration}. There is no automatic refund.`
      )
    : tr(
        "Ao cancelar, você mantém o Premium até o fim do período pago. Não há reembolso automático.",
        "If you cancel, you keep Premium until the end of the paid period. There is no automatic refund."
      );

  const handleCancellation = async () => {
    if (!subscription || canceling) return;
    const prompt = isPending
      ? tr("Cancelar o checkout pendente do cartão?", "Cancel the pending card checkout?")
      : tr(
          `Cancelar a renovação automática do Premium? ${cancellationTerms}`,
          `Cancel Premium auto-renewal? ${cancellationTerms}`
        );
    if (!window.confirm(prompt)) return;
    setCancellation(null);
    try {
      const result = await cancelSubscription({
        variables: { id: subscription.id, status: subscription.status }
      });
      if (result.data?.cancelPremiumSubscription) {
        checkoutWindowRef.current?.close();
        checkoutWindowRef.current = null;
        setWaitingForCard(false);
        setAcceptedRenewal(null);
        setPopupBlocked(false);
        setCancellation(isPending ? "CHECKOUT_CANCELED" : "SUBSCRIPTION_CANCELED");
      } else {
        setCancellation("ERROR");
      }
      await refetch();
    } catch {
      setCancellation("ERROR");
    }
  };

  const handleCardCheckout = async () => {
    if (!renewalAccepted || isActive || (isPremium && !isPending)) return;
    setPopupBlocked(false);
    setCancellation(null);
    const checkoutWindow = window.open(
      "about:blank",
      "taborflow-asaas-checkout",
      "popup,width=540,height=760"
    );

    if (!checkoutWindow) {
      setPopupBlocked(true);
      return;
    }

    checkoutWindowRef.current =
      checkoutWindow;
    setCardPollingPaused(false);
    setWaitingForCard(true);
    checkoutWindow.document.title =
      "TaborFlow - Asaas";

    try {
      const result =
        await createCheckout({
          variables: {
            billingCycle, amount: selectedPrice
          }
        });
      const checkoutUrl =
        result.data
          ?.createPremiumCheckout.url;

      if (checkoutUrl) {
        setAcceptedRenewal(null);
        checkoutWindow.location.href =
          checkoutUrl;
        void refetch().catch(() => {
          // Polling continues while the Asaas window is open.
        });
      } else {
        checkoutWindow.close();
        setWaitingForCard(false);
      }
    } catch {
      checkoutWindow.close();
      setWaitingForCard(false);
    }
  };

  const handlePixPayment = async () => {
    if (selectedPrice === null) return;
    setCancellation(null);
    const result =
      await createPixPayment({
        variables: {
          billingCycle,
          amount: selectedPrice,
          cpfCnpj
        }
      }).catch(() => null); // The mutation exposes the error through pixError.
    const payment =
      result?.data
        ?.createPremiumPixPayment;

    if (payment) {
      setPixCopied(false);
      setPixPayment(payment);
    }
  };

  const handlePayment = () => {
    if (paymentMethod === "PIX") {
      void handlePixPayment();
      return;
    }

    void handleCardCheckout();
  };

  const copyPixCode = async () => {
    if (!pixPayment) return;
    await navigator.clipboard.writeText(
      pixPayment.payload
    );
    setPixCopied(true);
  };

  return (
    <div className="mx-auto max-w-6xl space-y-7">
      {paymentConfirmed && (
        <div
          role="status"
          aria-live="polite"
          className="fixed left-1/2 top-5 z-50 flex w-[calc(100%-2rem)] max-w-xl -translate-x-1/2 items-start gap-3 rounded-xl border border-emerald-300 bg-emerald-700 px-5 py-4 text-white shadow-xl"
        >
          <CheckCircle2
            size={22}
            className="mt-0.5 shrink-0"
          />
          <div>
            <p className="font-bold">
              {tr(
                "Pagamento Pix confirmado!",
                "Pix payment confirmed!"
              )}
            </p>
            <p className="mt-1 text-sm text-emerald-50">
              {tr(
                "A validade Premium do workspace foi atualizada com sucesso.",
                "The workspace Premium validity was successfully updated."
              )}
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              setPaymentConfirmed(false);
            }}
            className="ml-auto shrink-0 text-lg leading-none text-emerald-100 hover:text-white"
            aria-label={tr(
              "Fechar aviso",
              "Close notification"
            )}
          >
            ×
          </button>
        </div>
      )}
      {checkoutResult === "success" && isPending && !cardPollingPaused && (
          <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
            {tr(
              "Pagamento enviado. Estamos aguardando a confirmação do Asaas para ativar o Premium.",
              "Payment submitted. We are waiting for Asaas confirmation to activate Premium."
            )}
          </div>
        )}
      {checkoutResult === "cancel" && !subscription && (
        <div className="rounded-xl border border-slate-200 bg-white p-4 text-sm text-slate-700">
          {tr(
            "O checkout foi cancelado.",
            "Checkout was canceled."
          )}
        </div>
      )}
      {checkoutResult === "expired" && !subscription && (
        <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">
          {tr(
            "O checkout expirou. Você pode iniciar uma nova tentativa.",
            "Checkout expired. You can start a new attempt."
          )}
        </div>
      )}
      <section className="overflow-hidden rounded-2xl bg-slate-950 text-white shadow-sm">
        <div className="grid gap-8 p-7 sm:p-9 lg:grid-cols-[1fr_auto] lg:items-center">
          <div>
            <div className="mb-4 flex flex-wrap items-center gap-3">
              <span className="rounded-full bg-white/10 px-3 py-1 text-xs font-semibold uppercase tracking-wider text-white/70">
                Workspace
              </span>
              <span
                className={`rounded-full px-3 py-1 text-xs font-bold ${
                  isPremium
                    ? "bg-amber-300 text-amber-950"
                    : "bg-emerald-200 text-emerald-950"
                }`}
              >
                {isPremium ? "Premium" : "Free"}
              </span>
            </div>
            <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">
              {workspace.name}
            </h1>
            <p className="mt-3 max-w-2xl text-sm leading-6 text-white/60">
              {tr(
                "Aqui você acompanha o plano e as condições de uso do ambiente da sua equipe.",
                "Manage your team's workspace plan and usage conditions here."
              )}
            </p>
          </div>
          <div className="space-y-3">
            <div className="rounded-xl border border-white/10 bg-white/5 px-5 py-4">
              <p className="text-xs uppercase tracking-wider text-white/45">
                {tr("Identificador", "Identifier")}
              </p>
              <p className="mt-1 font-mono text-sm text-white/80">
                {workspace.slug}
              </p>
            </div>
            {isPremium && (
              <div className="rounded-xl border border-amber-300/20 bg-amber-300/10 px-5 py-4">
                <p className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-amber-200">
                  <CalendarDays size={15} />
                  {tr("Premium válido até", "Premium valid until")}
                </p>
                <p className="mt-1 font-semibold text-white">
                  {premiumExpiration ??
                    tr(
                      "Aguardando atualização",
                      "Awaiting update"
                    )}
                </p>
              </div>
            )}
          </div>
        </div>
        <div className="grid gap-4 border-t border-white/10 bg-white/[.03] p-7 sm:grid-cols-2 sm:p-9">
          <UsageMeter
            icon={<Users size={18} />}
            label={tr("Usuários", "Users")}
            current={workspace.usage.users}
            limit={workspace.usage.userLimit}
            unlimitedLabel={tr("Sem limite funcional", "No functional limit")}
          />
          <UsageMeter
            icon={<FolderKanban size={18} />}
            label={tr("Projetos ativos", "Active projects")}
            current={workspace.usage.activeProjects}
            limit={workspace.usage.activeProjectLimit}
            unlimitedLabel={tr("Sem limite funcional", "No functional limit")}
          />
        </div>
      </section>

      <section>
          <div className="mb-5 flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
            <div>
              <p className="text-sm font-bold uppercase tracking-[.16em] text-orange-600">
                Premium
              </p>
              <h2 className="mt-2 text-2xl font-semibold text-slate-950">
                {tr(
                  "Mais espaço para sua operação crescer",
                  "More room for your operation to grow"
                )}
              </h2>
            </div>
            {!subscription && (
              <div className="flex w-fit rounded-xl bg-slate-100 p-1">
                {(["MONTHLY", "YEARLY"] as const).map((cycle) => (
                  <button
                    key={cycle}
                    type="button"
                    aria-pressed={billingCycle === cycle}
                    disabled={selectionLocked}
                    onClick={() => {
                      setAcceptedRenewal(null);
                      setBillingCycle(cycle);
                    }}
                    className={`rounded-lg px-4 py-2 text-sm font-semibold transition disabled:cursor-not-allowed ${
                      billingCycle === cycle
                        ? "bg-white text-slate-950 shadow-sm"
                        : "text-slate-500"
                    }`}
                  >
                    {cycle === "MONTHLY"
                      ? tr("Mensal", "Monthly")
                      : tr("Anual", "Yearly")}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="grid gap-5 lg:grid-cols-[.78fr_1.22fr]">
            <article className="rounded-2xl border bg-white p-6">
              <div className="flex items-center gap-3">
                <span className="grid h-11 w-11 place-items-center rounded-xl bg-slate-100 text-slate-700">
                  <Users size={20} />
                </span>
                <div>
                  <h3 className="font-semibold">Free</h3>
                  <p className="text-sm text-slate-500">
                    {tr("Para começar com clareza", "For getting started clearly")}
                  </p>
                </div>
              </div>
              <ul className="mt-6 space-y-3 text-sm text-slate-600">
                {[
                  tr("Até 5 usuários", "Up to 5 users"),
                  tr("Até 3 projetos ativos", "Up to 3 active projects"),
                  tr("Tarefas ilimitadas", "Unlimited tasks"),
                  tr("Relatório de saúde de um projeto", "Single-project health report"),
                  tr("Timeline de um projeto por vez", "One project at a time in Timeline")
                ].map((feature) => (
                  <li key={feature} className="flex gap-2">
                    <Check size={17} className="mt-0.5 shrink-0 text-emerald-600" />
                    {feature}
                  </li>
                ))}
              </ul>
            </article>

            <article className="relative overflow-hidden rounded-2xl border border-orange-200 bg-orange-50 p-6">
              <Sparkles className="absolute -right-5 -top-5 h-28 w-28 text-orange-100" />
              <div className="relative">
                <div className="flex flex-col justify-between gap-5 sm:flex-row sm:items-start">
                  <div>
                    <h3 className="text-xl font-semibold text-slate-950">
                      TaborFlow Premium
                    </h3>
                    <p className="mt-1 text-sm text-slate-600">
                      {tr(
                        "Timeline completa, escala e integrações.",
                        "Full Timeline, scale, and integrations."
                      )}
                    </p>
                  </div>
                  <div className="sm:text-right">
                    <p className="text-2xl font-bold text-slate-950">
                      {formattedPrice}
                    </p>
                    {selectedPrice !== null && (
                      <p className="text-xs text-slate-500">
                        {period}
                      </p>
                    )}
                  </div>
                </div>

                <div className="mt-6 grid gap-3 text-sm text-slate-700 sm:grid-cols-2">
                  {[
                    tr("Usuários e projetos sem limite funcional", "No functional user or project limits"),
                    tr("Timeline consolidada de todos os projetos", "Consolidated Timeline across projects"),
                    tr("Integrações externas por API", "External API integrations"),
                    tr("Exportações e relatórios avançados", "Exports and advanced reports")
                  ].map((feature) => (
                    <p key={feature} className="flex gap-2">
                      <Check size={17} className="mt-0.5 shrink-0 text-orange-600" />
                      {feature}
                    </p>
                  ))}
                </div>

                <div className="mt-7 border-t border-orange-200 pt-6">
                  {!subscription && cancellation && cancellation !== "ERROR" && (
                    <p role="status" className="mb-4 rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm font-semibold text-emerald-900">
                      {cancellation === "CHECKOUT_CANCELED"
                        ? tr("Checkout cancelado.", "Checkout canceled.")
                        : tr("Renovação automática cancelada.", "Auto-renewal canceled.")}
                    </p>
                  )}
                  <p className="text-xs font-bold uppercase tracking-wider text-slate-500">
                    {paymentHeading()}
                  </p>
                  {!subscription && !isPremium && (
                    <div className="mt-3 grid grid-cols-2 gap-2 rounded-xl bg-white/70 p-1.5">
                      {(["PIX", "CARD"] as const).map((method) => (
                        <button
                          key={method}
                          type="button"
                          aria-pressed={paymentMethod === method}
                          disabled={selectionLocked}
                          onClick={() => {
                            setAcceptedRenewal(null);
                            setPaymentMethod(method);
                            setPopupBlocked(false);
                          }}
                          className={`flex items-center justify-center gap-2 rounded-lg px-4 py-2.5 text-sm font-semibold transition disabled:cursor-not-allowed ${
                            paymentMethod === method
                              ? "bg-slate-950 text-white shadow-sm"
                              : "text-slate-600 hover:bg-white"
                          }`}
                        >
                          {method === "PIX" ? <QrCode size={17} /> : <CreditCard size={17} />}
                          {method === "PIX" ? "Pix" : tr("Cartão", "Card")}
                        </button>
                      ))}
                    </div>
                  )}

                  {paymentMethod === "PIX" ? (
                    <p className="mt-3 text-sm leading-6 text-slate-700">
                      {tr(
                        "O Pix é um pagamento único, sem renovação automática.",
                        "Pix is a one-time payment with no automatic renewal."
                      )}
                      {isPremium && " " + tr(
                        "A assinatura com cartão estará disponível ao fim do período já pago.",
                        "Card subscriptions become available when your paid period ends."
                      )}
                    </p>
                  ) : (
                    <div className="mt-3 space-y-2 text-sm leading-6 text-slate-700">
                      {isActive || waitingForCard ? (
                        <p className="font-semibold">
                          {tr(
                            `Renovação automática no cartão por ${formattedPrice} ${period}.`,
                            `Your card is billed automatically at ${formattedPrice} ${period}.`
                          )}
                        </p>
                      ) : selectedPrice !== null && (
                        <label className="flex cursor-pointer items-start gap-3">
                          <input
                            type="checkbox"
                            checked={renewalAccepted}
                            disabled={creatingCheckout || canceling}
                            onChange={(event) => setAcceptedRenewal(
                              event.target.checked ? { billingCycle, amount: selectedPrice } : null
                            )}
                            className="mt-1 h-4 w-4 shrink-0 accent-slate-950"
                          />
                          <span className="font-semibold">
                            {tr(
                              `Autorizo a renovação automática de ${formattedPrice} ${period} no cartão até eu cancelar.`,
                              `I authorize automatic card payments of ${formattedPrice} ${period} until I cancel.`
                            )}
                          </span>
                        </label>
                      )}
                      <p>{cancellationTerms}</p>
                    </div>
                  )}

                  {paymentMethod === "PIX" &&
                    !pixPayment && (
                      <label className="mt-4 block">
                        <span className="mb-1 block text-xs font-semibold text-slate-700">
                          {tr(
                            "CPF ou CNPJ do pagador",
                            "Payer CPF or CNPJ"
                          )}
                        </span>
                        <input
                          value={cpfCnpj}
                          onChange={(event) => {
                            setCpfCnpj(
                              event.target.value
                            );
                          }}
                          inputMode="numeric"
                          autoComplete="off"
                          placeholder="000.000.000-00"
                          className="w-full rounded-lg border border-orange-200 bg-white px-3 py-2.5 text-sm text-slate-950 outline-none transition focus:border-orange-500 focus:ring-2 focus:ring-orange-100"
                        />
                        <span className="mt-1 block text-xs text-slate-500">
                          {tr(
                            "Enviado diretamente ao Asaas e não armazenado pelo TaborFlow.",
                            "Sent directly to Asaas and not stored by TaborFlow."
                          )}
                        </span>
                      </label>
                    )}

                  {paymentMethod === "PIX" &&
                  pixPayment ? (
                    <div className="mt-5 rounded-xl border border-emerald-200 bg-white p-5">
                      <div className="grid gap-5 sm:grid-cols-[180px_1fr] sm:items-center">
                        <img
                          src={`data:image/png;base64,${pixPayment.encodedImage}`}
                          alt={tr(
                            "QR Code Pix",
                            "Pix QR Code"
                          )}
                          className="mx-auto h-44 w-44 rounded-lg"
                        />
                        <div>
                          <h4 className="font-semibold text-slate-950">
                            {tr(
                              "Pix gerado",
                              "Pix created"
                            )}
                          </h4>
                          <p className="mt-1 text-xs leading-5 text-slate-600">
                            {tr(
                              "Escaneie o QR Code ou copie o código. A validade Premium será atualizada após a confirmação.",
                              "Scan the QR Code or copy the code. Premium validity will update after confirmation."
                            )}
                          </p>
                          <button
                            type="button"
                            onClick={() => {
                              void copyPixCode();
                            }}
                            className="mt-4 inline-flex items-center gap-2 rounded-lg bg-emerald-700 px-4 py-2.5 text-xs font-bold text-white"
                          >
                            <Copy size={15} />
                            {pixCopied
                              ? tr(
                                  "Código copiado",
                                  "Code copied"
                                )
                              : tr(
                                  "Copiar Pix",
                                  "Copy Pix"
                                )}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setPixPayment(null);
                            }}
                            className="ml-3 text-xs font-semibold text-slate-500"
                          >
                            {tr(
                              "Fechar QR Code",
                              "Close QR code"
                            )}
                          </button>
                        </div>
                      </div>
                    </div>
                  ) : !isActive && (
                    <button
                      type="button"
                      onClick={handlePayment}
                      disabled={
                        creatingCheckout ||
                        creatingPix ||
                        canceling ||
                        (paymentMethod === "CARD" && !renewalAccepted) ||
                        selectedPrice === null ||
                        priceChanged ||
                        waitingForCard ||
                        (paymentMethod ===
                          "PIX" &&
                          ![11, 14].includes(
                            cpfCnpj.replace(
                              /\D/g,
                              ""
                            ).length
                          ))
                      }
                      className="mt-5 inline-flex items-center gap-2 rounded-xl bg-slate-950 px-5 py-3 text-sm font-bold text-white transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {creatingCheckout ||
                      creatingPix
                        ? tr(
                            "Preparando pagamento...",
                            "Preparing payment..."
                          )
                        : paymentMethod ===
                            "PIX"
                          ? tr(
                              "Gerar Pix",
                              "Create Pix"
                            )
                          : isPending
                            ? tr("Retomar checkout", "Resume checkout")
                            : tr("Assinar com cartão", "Subscribe by card")}
                      <ArrowRight size={17} />
                    </button>
                  )}
                  {subscription && (
                    <button
                      type="button"
                      onClick={handleCancellation}
                      disabled={canceling || creatingCheckout}
                      className="mt-4 block text-sm font-semibold text-red-800 underline underline-offset-4 hover:text-red-950 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {canceling
                        ? tr("Cancelando...", "Canceling...")
                        : isPending
                          ? tr("Cancelar checkout", "Cancel checkout")
                          : tr("Cancelar renovação automática", "Cancel auto-renewal")}
                    </button>
                  )}
                  {cancellation === "ERROR" && (
                    <p role="alert" className="mt-3 text-sm text-red-800">
                      {tr(
                        "Não foi possível confirmar o cancelamento. Atualize a página para conferir o status antes de tentar novamente.",
                        "We couldn't confirm the cancellation. Refresh the page to check its status before trying again."
                      )}
                    </p>
                  )}
                </div>

                {trackCard && cardPollingPaused ? (
                  <div role="status" className="mt-4 rounded-xl border border-blue-200 bg-blue-50 p-4 text-sm text-blue-900">
                    {tr(
                      "A consulta automática foi pausada. O Premium será liberado quando o Asaas confirmar o pagamento.",
                      "Automatic checks are paused. Premium will be enabled when Asaas confirms payment."
                    )}
                    <button
                      type="button"
                      onClick={() => setCardPollingPaused(false)}
                      className="mt-2 block font-semibold underline underline-offset-4"
                    >
                      {tr("Retomar consulta", "Resume payment checks")}
                    </button>
                  </div>
                ) : (waitingForCard || awaitingCardPayment) && (
                  <div role="status" className="mt-4 rounded-xl border border-blue-200 bg-blue-50 p-4 text-sm text-blue-900">
                    {awaitingCardPayment
                      ? tr(
                          "O Asaas registrou a assinatura. O Premium será liberado após a confirmação do pagamento.",
                          "Asaas registered the subscription. Premium will be enabled after payment is confirmed."
                        )
                      : tr(
                          "Aguardando pagamento na aba segura do Asaas. Se você fechar a aba, este aviso será removido.",
                          "Waiting for payment in the secure Asaas tab. This notice will disappear if you close it."
                        )}
                  </div>
                )}

                {popupBlocked && (
                  <div className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
                    {tr(
                      "O navegador bloqueou a nova aba. Permita pop-ups para este site e tente novamente.",
                      "Your browser blocked the new tab. Allow pop-ups for this site and try again."
                    )}
                  </div>
                )}

                {!isActive && (priceChanged || (selectedPrice === null && !prices.loading)) ? (
                  <div role="alert" className="mt-4 rounded-xl border border-orange-200 bg-white/70 p-4 text-sm text-slate-700">
                    {priceChanged
                      ? tr("O preço mudou. Confira o novo valor antes de continuar.", "The price changed. Review it before continuing.")
                      : tr("Não foi possível consultar o preço.", "We couldn't load the price.")}
                    <button
                      type="button"
                      disabled={prices.loading}
                      className="ml-2 font-semibold underline"
                      onClick={() => {
                        setAcceptedRenewal(null);
                        resetCheckout();
                        resetPix();
                        // A pending checkout may have expired since this tab opened.
                        void Promise.allSettled([prices.refetch(), refetch()]);
                      }}
                    >
                      {tr("Atualizar preço", "Refresh price")}
                    </button>
                  </div>
                ) : !isActive && paymentError && (
                  <div className="mt-4 flex gap-3 rounded-xl border border-orange-200 bg-white/70 p-4 text-sm text-slate-700">
                    <CreditCard size={19} className="mt-0.5 shrink-0 text-orange-600" />
                    <p>
                      {tr(
                        "Não foi possível iniciar o pagamento no Asaas. Confira o estado do plano e tente novamente.",
                        "We couldn't start your Asaas payment. Check your plan status and try again."
                      )}
                    </p>
                  </div>
                )}

                <div className="mt-6 flex gap-3 border-t border-orange-200 pt-5 text-xs leading-5 text-slate-600">
                  <LockKeyhole
                    size={18}
                    className="mt-0.5 shrink-0 text-orange-600"
                  />
                  <p>
                    {tr(
                      "O pagamento é processado com segurança pela plataforma Asaas. O TaborFlow não armazena dados pessoais de cobrança nem informações do seu cartão de crédito.",
                      "Payment is securely processed by Asaas. TaborFlow does not store billing personal data or credit card information."
                    )}
                  </p>
                </div>
              </div>
            </article>
          </div>
      </section>

    </div>
  );
}

function UsageMeter({
  icon,
  label,
  current,
  limit,
  unlimitedLabel
}: {
  icon: ReactNode;
  label: string;
  current: number;
  limit: number | null;
  unlimitedLabel: string;
}) {
  const percentage =
    limit === null
      ? 100
      : Math.min(100, (current / limit) * 100);
  const atLimit = limit !== null && current >= limit;

  return (
    <div className="rounded-xl border border-white/10 bg-white/5 p-4">
      <div className="flex items-center justify-between gap-4">
        <p className="flex items-center gap-2 text-sm font-semibold text-white/80">
          {icon}
          {label}
        </p>
        <p className={`text-sm font-bold ${atLimit ? "text-orange-300" : "text-white"}`}>
          {limit === null
            ? `${current} — ${unlimitedLabel}`
            : `${current} / ${limit}`}
        </p>
      </div>
      <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-white/10">
        <div
          className={`h-full rounded-full ${atLimit ? "bg-orange-400" : "bg-emerald-400"}`}
          style={{ width: `${percentage}%` }}
        />
      </div>
    </div>
  );
}
