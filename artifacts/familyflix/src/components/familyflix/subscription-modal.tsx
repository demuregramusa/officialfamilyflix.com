import { useState, useEffect } from "react";
import {
  X,
  Check,
  Sparkles,
  Tv,
  Download,
  CalendarCheck,
  BadgeCheck,
  Bot,
  Zap,
  ExternalLink,
  Loader2,
  AlertCircle,
  RefreshCw,
  LogIn,
} from "lucide-react";
import { useSubscription } from "@/lib/subscription-context";

interface PlanOption {
  slug: string;
  name: string;
  tagline: string;
  monthlyUsd: number;
  yearlyUsd: number;
  tier: string;
}

interface PaymentConfigResponse {
  paypalEnabled?: boolean;
  environment?: "live" | "sandbox";
  checkoutMode?: "direct_paypal" | "billing_hub";
  whopEnabled?: boolean;
  whopCheckoutUrl?: string | null;
  monthlyPrice?: number;
  yearlyPrice?: number;
  plans?: PlanOption[];
}

const FALLBACK_PLANS: PlanOption[] = [
  {
    slug: "familyflix-pro",
    name: "FamilyFlix Ad-Free Pro",
    tagline: "Zero video ads, 1080p/4K playback, offline downloads & cloud sync.",
    monthlyUsd: 3.99,
    yearlyUsd: 34.99,
    tier: "pro",
  },
  {
    slug: "familyflix-family",
    name: "FamilyFlix Family 4K",
    tagline: "Up to 6 household profiles, 5 simultaneous 4K streams & offline access.",
    monthlyUsd: 6.99,
    yearlyUsd: 64.99,
    tier: "business",
  },
  {
    slug: "demure-one-pro",
    name: "Demure One All-Access",
    tagline: "All 8 DemureGram platforms unlocked ad-free on one membership.",
    monthlyUsd: 12.99,
    yearlyUsd: 119.0,
    tier: "bundle_pro",
  },
];

export function SubscriptionModal() {
  const {
    isSubscriptionModalOpen,
    closeSubscriptionModal,
    isSubscribed,
    isAuthenticated,
    userEmail,
    subscriptionMeta,
    billingNotice,
    clearBillingNotice,
    refreshSubscription,
    cancelVIP,
  } = useSubscription();

  const [selectedPlanSlug, setSelectedPlanSlug] = useState<string>("familyflix-pro");
  const [interval, setInterval] = useState<"monthly" | "yearly">("monthly");
  const [processingProvider, setProcessingProvider] = useState<"paypal" | "whop" | null>(null);
  const [checkoutError, setCheckoutError] = useState<string>("");
  const [isRefreshingStatus, setIsRefreshingStatus] = useState(false);

  const [paymentConfig, setPaymentConfig] = useState<PaymentConfigResponse>({
    paypalEnabled: true,
    environment: "live",
    checkoutMode: "billing_hub",
    whopEnabled: false,
    whopCheckoutUrl: null,
    monthlyPrice: 3.99,
    yearlyPrice: 34.99,
    plans: FALLBACK_PLANS,
  });

  useEffect(() => {
    fetch("/api/v1/payments/config", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((data: PaymentConfigResponse | null) => {
        if (data) {
          setPaymentConfig((prev) => ({
            ...prev,
            ...data,
            plans: Array.isArray(data.plans) && data.plans.length > 0 ? data.plans : prev.plans,
          }));
        }
      })
      .catch(() => {});
  }, [isSubscriptionModalOpen]);

  const noticeToast = billingNotice ? (
    <div
      className={`fixed bottom-5 right-5 z-[60] max-w-sm rounded-2xl border px-4 py-3 text-xs shadow-2xl backdrop-blur-md flex items-start gap-2.5 ${
        billingNotice.type === "success"
          ? "border-emerald-500/40 bg-emerald-950/90 text-emerald-100"
          : billingNotice.type === "error"
          ? "border-rose-500/40 bg-rose-950/90 text-rose-100"
          : "border-amber-400/40 bg-[#14171d]/95 text-white"
      }`}
      role="status"
      data-testid="billing-status-toast"
    >
      {billingNotice.type === "pending" ? (
        <Loader2 size={16} className="mt-0.5 shrink-0 animate-spin text-amber-400" />
      ) : billingNotice.type === "success" ? (
        <BadgeCheck size={16} className="mt-0.5 shrink-0 text-emerald-400" />
      ) : (
        <AlertCircle size={16} className="mt-0.5 shrink-0 text-amber-400" />
      )}
      <div className="flex-1 leading-relaxed">{billingNotice.message}</div>
      <button
        type="button"
        onClick={clearBillingNotice}
        className="text-white/60 hover:text-white"
        aria-label="Dismiss billing notice"
      >
        <X size={14} />
      </button>
    </div>
  ) : null;

  if (!isSubscriptionModalOpen) return noticeToast;

  const plans = paymentConfig.plans || FALLBACK_PLANS;
  const activePlan = plans.find((p) => p.slug === selectedPlanSlug) || plans[0];
  const displayPrice = interval === "yearly" ? activePlan.yearlyUsd : activePlan.monthlyUsd;

  const perks = [
    {
      icon: <Download size={18} className="text-blue-400" />,
      title: "Offline Downloads & Save to Device",
      desc: "Disabled on free accounts — unlock full offline movie & episode downloads on any device.",
    },
    {
      icon: <Zap size={18} className="text-amber-400" />,
      title: "100% Ad-Free Viewing",
      desc: "Skip every scheduled pre-roll and mid-roll commercial break automatically.",
    },
    {
      icon: <Tv size={18} className="text-purple-400" />,
      title: "Full HD 1080p, 4K & High-Bitrate",
      desc: "Unlock uncapped 1080p Full HD & 4K Ultra-HD streams (free accounts stream standard 720p HD).",
    },
    {
      icon: <BadgeCheck size={18} className="text-emerald-400" />,
      title: "Cross-Device Cloud Sync (Platform & Sync)",
      desc: "Sync watch progress, queues, and playback continuity across all devices via Platform & Sync.",
    },
    {
      icon: <CalendarCheck size={18} className="text-amber-300" />,
      title: "Unlimited My List & Priority Autoplay",
      desc: "Remove the 10-title free list cap, unlock advanced history controls, and stream uninterrupted marathons.",
    },
    {
      icon: <Bot size={18} className="text-indigo-400" />,
      title: "AI Voice Concierge & 3D Avatars",
      desc: "Priority natural voice recommendations, early access pre-orders, and custom studio avatars.",
    },
  ];

  const handlePayPalCheckout = async () => {
    setCheckoutError("");
    if (!isAuthenticated) {
      closeSubscriptionModal();
      window.location.assign("/auth/sign-in?redirect=/account");
      return;
    }

    setProcessingProvider("paypal");
    try {
      const res = await fetch("/api/v1/payments/paypal/create-subscription", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          planSlug: activePlan.slug,
          interval,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.checkoutUrl) {
        setCheckoutError(
          data?.error || "Unable to initialize PayPal checkout right now. Please try again in a moment."
        );
        setProcessingProvider(null);
        return;
      }

      // Redirect directly to live PayPal Subscriptions checkout approval page
      window.location.assign(data.checkoutUrl);
    } catch {
      setCheckoutError("Network error contacting billing server. Please try again.");
      setProcessingProvider(null);
    }
  };

  const handleWhopCheckout = () => {
    if (!paymentConfig.whopCheckoutUrl) return;
    setProcessingProvider("whop");
    window.location.assign(paymentConfig.whopCheckoutUrl);
  };

  const handleRefreshStatus = async () => {
    setIsRefreshingStatus(true);
    await refreshSubscription();
    setIsRefreshingStatus(false);
  };

  return (
    <>
      {noticeToast}
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-4 backdrop-blur-md animate-fade-in"
        onClick={closeSubscriptionModal}
      >
        <div
          className="relative max-h-[92vh] w-full max-w-lg overflow-y-auto rounded-3xl border border-purple-500/30 bg-gradient-to-b from-[#181b20] via-[#12161b] to-[#0c1014] p-6 sm:p-8 shadow-2xl text-white"
          onClick={(e) => e.stopPropagation()}
        >
          <button
            onClick={closeSubscriptionModal}
            className="absolute right-5 top-5 grid size-8 place-items-center rounded-full bg-white/10 text-white hover:bg-white/20 transition"
            aria-label="Close modal"
          >
            <X size={16} />
          </button>

          {/* Header */}
          <div className="text-center">
            <div className="mx-auto inline-flex items-center gap-1.5 rounded-full border border-amber-400/40 bg-amber-400/15 px-3 py-1 text-xs font-black text-amber-300">
              <Sparkles size={13} />
              FamilyFlix VIP Membership
            </div>
            <h2 className="mt-3 text-2xl font-black tracking-tight sm:text-3xl text-white">
              Stream Without Limits
            </h2>
            <p className="mt-1 text-xs text-white/70">
              Enjoy ad-free 1080p/4K streaming, offline downloads, and cross-device cloud sync.
            </p>
          </div>

          {/* Status Banner or Live Plan Selector */}
          {isSubscribed ? (
            <div className="mt-6 space-y-3 rounded-2xl border border-emerald-500/40 bg-emerald-500/15 p-4">
              <div className="flex items-center gap-3">
                <BadgeCheck size={32} className="text-emerald-400 shrink-0" />
                <div className="flex-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-bold text-white text-sm">{subscriptionMeta.planName}</span>
                    <span className="rounded-md bg-emerald-500/30 px-1.5 py-0.5 text-[10px] font-black text-emerald-300 border border-emerald-500/40 uppercase">
                      {subscriptionMeta.subscriptionStatus || "ACTIVE"}
                    </span>
                  </div>
                  <p className="text-xs text-white/75 mt-0.5">
                    Provider: <span className="font-semibold uppercase">{subscriptionMeta.provider}</span>
                    {subscriptionMeta.currentPeriodEnd
                      ? ` · Renews ${new Date(subscriptionMeta.currentPeriodEnd).toLocaleDateString()}`
                      : ""}
                  </p>
                </div>
              </div>
            </div>
          ) : (
            <div className="mt-6 space-y-3">
              {/* Billing interval toggle */}
              <div className="flex items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={() => setInterval("monthly")}
                  className={`rounded-full px-3.5 py-1 text-xs font-bold transition ${
                    interval === "monthly"
                      ? "bg-purple-600 text-white"
                      : "bg-white/10 text-white/70 hover:bg-white/15"
                  }`}
                >
                  Monthly
                </button>
                <button
                  type="button"
                  onClick={() => setInterval("yearly")}
                  className={`rounded-full px-3.5 py-1 text-xs font-bold transition ${
                    interval === "yearly"
                      ? "bg-purple-600 text-white"
                      : "bg-white/10 text-white/70 hover:bg-white/15"
                  }`}
                >
                  Yearly (Save up to 27%)
                </button>
              </div>

              {/* Plan Tier Picker */}
              <div className="grid grid-cols-3 gap-2">
                {plans.map((plan) => {
                  const isSel = plan.slug === activePlan.slug;
                  const pVal = interval === "yearly" ? plan.yearlyUsd : plan.monthlyUsd;
                  return (
                    <button
                      key={plan.slug}
                      type="button"
                      onClick={() => setSelectedPlanSlug(plan.slug)}
                      className={`rounded-xl border p-2.5 text-left transition ${
                        isSel
                          ? "border-amber-400 bg-amber-400/10"
                          : "border-white/10 bg-white/[0.03] hover:bg-white/[0.06]"
                      }`}
                    >
                      <div className="text-[11px] font-bold text-white line-clamp-1">{plan.name}</div>
                      <div className="mt-1 text-sm font-black text-amber-300">
                        ${pVal.toFixed(2)}
                        <span className="text-[10px] font-normal text-white/60">
                          /{interval === "yearly" ? "yr" : "mo"}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>

              {/* Selected Price Callout */}
              <div className="rounded-2xl border border-purple-500/30 bg-purple-600/15 p-4 text-center">
                <div className="text-3xl font-black text-white">
                  ${displayPrice.toFixed(2)}{" "}
                  <span className="text-xs font-normal text-white/60">
                    / {interval === "yearly" ? "year" : "month"}
                  </span>
                </div>
                <p className="mt-1 text-xs text-purple-200 font-medium">{activePlan.tagline}</p>
                <p className="mt-1 text-[11px] text-white/55">
                  Processed via Live PayPal Subscriptions · Activates automatically upon PayPal confirmation.
                </p>
              </div>
            </div>
          )}

          {/* Payment Gateways & Actions (Above the Fold) */}
          <div className="mt-5 space-y-3">
            {checkoutError && (
              <div
                className="flex items-start gap-2 rounded-xl border border-rose-500/40 bg-rose-500/15 px-3.5 py-2.5 text-xs text-rose-200"
                role="alert"
                data-testid="checkout-error-banner"
              >
                <AlertCircle size={15} className="mt-0.5 shrink-0 text-rose-400" />
                <span>{checkoutError}</span>
              </div>
            )}

            {!isSubscribed ? (
              <>
                {!isAuthenticated && (
                  <div className="rounded-xl border border-amber-400/30 bg-amber-400/10 px-3.5 py-2.5 text-xs text-amber-100">
                    Sign in or create a free account first so your live PayPal subscription stays synced to your profile across all devices.
                  </div>
                )}

                {/* PayPal Subscription Checkout Button */}
                {paymentConfig.paypalEnabled && (
                  <button
                    type="button"
                    onClick={handlePayPalCheckout}
                    disabled={processingProvider !== null}
                    className="button-paypal flex items-center justify-center gap-2.5"
                    data-testid="button-pay-paypal"
                  >
                    {processingProvider === "paypal" ? (
                      <>
                        <Loader2 className="size-4 animate-spin text-[#003087]" />
                        <span>Redirecting to PayPal Checkout...</span>
                      </>
                    ) : !isAuthenticated ? (
                      <>
                        <LogIn size={15} />
                        <span>Sign In to Subscribe with PayPal — ${displayPrice.toFixed(2)}</span>
                      </>
                    ) : (
                      <>
                        <span className="text-base font-black italic tracking-tight">PayPal</span>
                        <span className="text-xs font-bold opacity-85">
                          — Subscribe ${displayPrice.toFixed(2)} / {interval === "yearly" ? "yr" : "mo"}
                        </span>
                        <ExternalLink size={14} className="opacity-75" />
                      </>
                    )}
                  </button>
                )}

                {isAuthenticated && userEmail && (
                  <div className="flex items-center justify-between px-1 text-[11px] text-white/50">
                    <span>Billing account: {userEmail}</span>
                    <button
                      type="button"
                      onClick={handleRefreshStatus}
                      disabled={isRefreshingStatus}
                      className="inline-flex items-center gap-1 text-purple-300 hover:text-purple-200 font-semibold"
                    >
                      <RefreshCw size={11} className={isRefreshingStatus ? "animate-spin" : ""} />
                      <span>Verify Status</span>
                    </button>
                  </div>
                )}

                {/* Whop Payment Button (only shown when real checkout URL is configured) */}
                {paymentConfig.whopEnabled && paymentConfig.whopCheckoutUrl && (
                  <button
                    type="button"
                    onClick={handleWhopCheckout}
                    disabled={processingProvider !== null}
                    className="button-whop flex items-center justify-center gap-2.5"
                    data-testid="button-pay-whop"
                  >
                    {processingProvider === "whop" ? (
                      <>
                        <Loader2 className="size-4 animate-spin text-white" />
                        <span>Redirecting to Whop Checkout...</span>
                      </>
                    ) : (
                      <>
                        <span className="text-base font-black tracking-tight">Whop</span>
                        <span className="text-xs font-bold opacity-90">— Subscribe with Whop</span>
                        <ExternalLink size={14} className="opacity-80" />
                      </>
                    )}
                  </button>
                )}
              </>
            ) : (
              <div className="flex items-center justify-between pt-1">
                <button
                  type="button"
                  onClick={handleRefreshStatus}
                  disabled={isRefreshingStatus}
                  className="inline-flex items-center gap-1.5 text-xs text-white/70 hover:text-white font-semibold"
                >
                  <RefreshCw size={12} className={isRefreshingStatus ? "animate-spin" : ""} />
                  <span>Sync Billing Status</span>
                </button>
                <button
                  type="button"
                  onClick={cancelVIP}
                  className="text-xs text-red-400 hover:text-red-300 underline font-semibold"
                >
                  Cancel VIP Subscription
                </button>
              </div>
            )}
          </div>

          {/* Perks Grid */}
          <div className="mt-5 space-y-2">
            {perks.map((p, idx) => (
              <div
                key={idx}
                className="flex items-start gap-3 rounded-xl border border-white/10 bg-white/[0.04] p-2.5 transition hover:bg-white/[0.07]"
              >
                <div className="mt-0.5 grid size-8 place-items-center rounded-lg bg-white/10 shrink-0">
                  {p.icon}
                </div>
                <div className="text-left">
                  <div className="text-xs font-bold text-white flex items-center gap-1.5">
                    {p.title}
                    {isSubscribed && <Check size={13} className="text-emerald-400" />}
                  </div>
                  <div className="text-[11px] text-white/60">{p.desc}</div>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </>
  );
}
