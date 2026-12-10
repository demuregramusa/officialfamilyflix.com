import { pool } from "@workspace/db";
import { logger } from "./logger";
import { getMonetizationConfig } from "./monetization";

export type BillingInterval = "monthly" | "yearly";

export interface FamilyFlixPlanInfo {
  slug: string;
  name: string;
  tagline: string;
  monthlyUsd: number;
  yearlyUsd: number;
  tier: "pro" | "business" | "bundle_pro";
}

export const DEFAULT_DEMURE_BILLING_URL = "https://billing.demuregram.com";
export const DEFAULT_PAYPAL_WEBHOOK_ID = "74U70371FW2790513";

export const FAMILYFLIX_PLANS: FamilyFlixPlanInfo[] = [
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
    tagline: "All 8 DemureGram platforms unlocked ad-free (FamilyFlix + ChatDPI + BRiNn + More).",
    monthlyUsd: 12.99,
    yearlyUsd: 119.0,
    tier: "bundle_pro",
  },
];

const PLACEHOLDER_TOKENS = new Set([
  "BAA_FAMILYFLIX_PAYPAL_CLIENT_ID",
  "P-5ML4271244454362WXNWU5NQ",
  "whop_live_api_familyflix_key",
  "https://whop.com/checkout/plan_familyflix_vip",
]);

export function isPlaceholderCredential(val?: string | null): boolean {
  const s = (val || "").trim();
  if (!s) return true;
  if (PLACEHOLDER_TOKENS.has(s)) return true;
  if (/^(your_|test_|dummy_|sample_|placeholder)/i.test(s)) return true;
  return false;
}

let billingTablesReadyPromise: Promise<void> | null = null;

export async function ensureBillingTables(): Promise<void> {
  if (!billingTablesReadyPromise) {
    billingTablesReadyPromise = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS user_subscriptions (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          email TEXT NOT NULL,
          plan_slug TEXT NOT NULL DEFAULT 'familyflix-pro',
          tier TEXT NOT NULL DEFAULT 'pro',
          provider TEXT NOT NULL DEFAULT 'paypal',
          environment TEXT NOT NULL DEFAULT 'live',
          paypal_subscription_id TEXT UNIQUE,
          paypal_plan_id TEXT,
          status TEXT NOT NULL DEFAULT 'pending',
          current_period_end TIMESTAMPTZ,
          last_event_type TEXT,
          last_event_at TIMESTAMPTZ,
          metadata_json JSONB,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS user_subscriptions_user_idx ON user_subscriptions (user_id);
        CREATE INDEX IF NOT EXISTS user_subscriptions_email_idx ON user_subscriptions (LOWER(email));

        CREATE TABLE IF NOT EXISTS billing_webhook_events (
          id TEXT PRIMARY KEY,
          provider TEXT NOT NULL,
          event_type TEXT NOT NULL,
          subscription_id TEXT,
          email TEXT,
          verified BOOLEAN NOT NULL DEFAULT FALSE,
          payload_json JSONB,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);
    })().catch((err) => {
      billingTablesReadyPromise = null;
      throw err;
    });
  }
  return billingTablesReadyPromise;
}

export interface PayPalRuntimeConfig {
  environment: "live" | "sandbox";
  paypalApiBase: string;
  checkoutMode: "direct_paypal" | "billing_hub";
  directConfigured: boolean;
  clientId: string;
  clientSecret: string;
  planId: string;
  webhookId: string;
  billingHubUrl: string;
  paypalEnabled: boolean;
  whopEnabled: boolean;
  whopCheckoutUrl: string;
  plans: FamilyFlixPlanInfo[];
}

export async function getPayPalRuntimeConfig(): Promise<PayPalRuntimeConfig> {
  const monetization = await getMonetizationConfig();
  const envMode = (process.env.PAYPAL_ENV || "live").trim().toLowerCase();
  const environment: "live" | "sandbox" = envMode === "sandbox" ? "sandbox" : "live";
  const paypalApiBase =
    environment === "sandbox" ? "https://api-m.sandbox.paypal.com" : "https://api-m.paypal.com";

  const rawClientId = process.env.PAYPAL_CLIENT_ID || monetization.paypalClientId;
  const rawClientSecret = process.env.PAYPAL_CLIENT_SECRET || "";
  const rawPlanId = process.env.PAYPAL_PLAN_ID || monetization.paypalPlanId;
  const webhookId = (process.env.PAYPAL_WEBHOOK_ID || DEFAULT_PAYPAL_WEBHOOK_ID).trim();

  const clientId = isPlaceholderCredential(rawClientId) ? "" : rawClientId.trim();
  const clientSecret = isPlaceholderCredential(rawClientSecret) ? "" : rawClientSecret.trim();
  const planId = isPlaceholderCredential(rawPlanId) ? "" : rawPlanId.trim();

  const directConfigured = Boolean(clientId && clientSecret && planId);
  const billingHubUrl = (process.env.DEMURE_BILLING_URL || DEFAULT_DEMURE_BILLING_URL).replace(/\/+$/, "");

  const customPriceRaw = Number(process.env.PAYPAL_PLAN_PRICE_USD);
  const plans = FAMILYFLIX_PLANS.map((p) =>
    p.slug === "familyflix-pro" && directConfigured && Number.isFinite(customPriceRaw) && customPriceRaw > 0
      ? { ...p, monthlyUsd: customPriceRaw }
      : p,
  );

  const whopUrl = isPlaceholderCredential(monetization.whopCheckoutUrl) ? "" : monetization.whopCheckoutUrl.trim();

  return {
    environment,
    paypalApiBase,
    checkoutMode: directConfigured ? "direct_paypal" : "billing_hub",
    directConfigured,
    clientId,
    clientSecret,
    planId,
    webhookId,
    billingHubUrl,
    paypalEnabled: monetization.paypalEnabled !== false,
    whopEnabled: Boolean(monetization.whopEnabled && whopUrl),
    whopCheckoutUrl: whopUrl,
    plans,
  };
}

let cachedPayPalToken: { token: string; expiresAt: number; envKey: string } | null = null;

async function getDirectPayPalAccessToken(cfg: PayPalRuntimeConfig): Promise<string | null> {
  if (!cfg.clientId || !cfg.clientSecret) return null;
  const envKey = `${cfg.environment}:${cfg.clientId}`;
  if (cachedPayPalToken && cachedPayPalToken.envKey === envKey && cachedPayPalToken.expiresAt > Date.now() + 60_000) {
    return cachedPayPalToken.token;
  }

  const basic = Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString("base64");
  const res = await fetch(`${cfg.paypalApiBase}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    logger.error({ status: res.status, errText: errText.slice(0, 300) }, "PayPal OAuth token request failed");
    return null;
  }
  const data = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!data.access_token) return null;
  cachedPayPalToken = {
    token: data.access_token,
    expiresAt: Date.now() + Math.max(60, Number(data.expires_in || 3600)) * 1000,
    envKey,
  };
  return data.access_token;
}

export function getPlanBySlug(plans: FamilyFlixPlanInfo[], slug?: string | null): FamilyFlixPlanInfo {
  return plans.find((p) => p.slug === slug) || plans[0];
}

export async function createPayPalSubscription(params: {
  userId: string;
  email: string;
  planSlug?: string;
  interval?: BillingInterval;
  origin: string;
}): Promise<{
  ok: boolean;
  status?: number;
  error?: string;
  gateway: "paypal";
  checkoutMode: "direct_paypal" | "billing_hub";
  environment: "live" | "sandbox";
  checkoutUrl?: string;
  subscriptionId?: string;
  planSlug: string;
  planName: string;
  interval: BillingInterval;
  priceUsd: number;
}> {
  await ensureBillingTables();
  const cfg = await getPayPalRuntimeConfig();
  if (!cfg.paypalEnabled) {
    return {
      ok: false,
      status: 503,
      error: "PayPal checkout is currently disabled in admin settings.",
      gateway: "paypal",
      checkoutMode: cfg.checkoutMode,
      environment: cfg.environment,
      planSlug: params.planSlug || "familyflix-pro",
      planName: "FamilyFlix Ad-Free Pro",
      interval: params.interval === "yearly" ? "yearly" : "monthly",
      priceUsd: 3.99,
    };
  }

  const plan = getPlanBySlug(cfg.plans, params.planSlug);
  const interval: BillingInterval = params.interval === "yearly" ? "yearly" : "monthly";
  const priceUsd = interval === "yearly" ? plan.yearlyUsd : plan.monthlyUsd;
  const email = params.email.trim().toLowerCase();
  const cleanOrigin = params.origin.replace(/\/+$/, "");
  const returnUrl = `${cleanOrigin}/?billing=success&provider=paypal&plan=${encodeURIComponent(plan.slug)}&interval=${interval}`;
  const cancelUrl = `${cleanOrigin}/?billing=canceled&provider=paypal&plan=${encodeURIComponent(plan.slug)}`;

  let checkoutUrl = "";
  let subscriptionId = "";
  let usedPlanId = cfg.planId || plan.slug;

  if (cfg.checkoutMode === "direct_paypal") {
    const token = await getDirectPayPalAccessToken(cfg);
    if (!token) {
      return {
        ok: false,
        status: 502,
        error: "PayPal Live authentication failed. Check PAYPAL_CLIENT_ID and PAYPAL_CLIENT_SECRET.",
        gateway: "paypal",
        checkoutMode: cfg.checkoutMode,
        environment: cfg.environment,
        planSlug: plan.slug,
        planName: plan.name,
        interval,
        priceUsd,
      };
    }

    const subRes = await fetch(`${cfg.paypalApiBase}/v1/billing/subscriptions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Prefer: "return=representation",
      },
      body: JSON.stringify({
        plan_id: cfg.planId,
        custom_id: `${plan.slug}|${email}|${params.userId}`,
        subscriber: { email_address: email },
        application_context: {
          brand_name: "FamilyFlix",
          locale: "en-US",
          shipping_preference: "NO_SHIPPING",
          user_action: "SUBSCRIBE_NOW",
          return_url: returnUrl,
          cancel_url: cancelUrl,
        },
      }),
    });

    const subData = (await subRes.json().catch(() => ({}))) as {
      id?: string;
      links?: Array<{ rel?: string; href?: string }>;
      message?: string;
      details?: Array<{ description?: string; issue?: string }>;
    };
    const approveLink = subData.links?.find((l) => l.rel === "approve")?.href || "";
    if (!subRes.ok || !approveLink || !subData.id) {
      const detailMsg = subData.details?.[0]?.description || subData.message || `PayPal HTTP ${subRes.status}`;
      logger.error({ status: subRes.status, subData }, "Direct PayPal subscription creation failed");
      return {
        ok: false,
        status: 502,
        error: `Unable to initialize PayPal checkout: ${detailMsg}`,
        gateway: "paypal",
        checkoutMode: cfg.checkoutMode,
        environment: cfg.environment,
        planSlug: plan.slug,
        planName: plan.name,
        interval,
        priceUsd,
      };
    }
    checkoutUrl = approveLink;
    subscriptionId = subData.id;
  } else {
    const hubRes = await fetch(`${cfg.billingHubUrl}/api/checkout/paypal`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        planSlug: plan.slug,
        interval,
        email,
        returnUrl,
      }),
    });
    const hubData = (await hubRes.json().catch(() => ({}))) as {
      ok?: boolean;
      checkoutUrl?: string;
      subscriptionId?: string;
      error?: string;
    };
    if (!hubRes.ok || !hubData.checkoutUrl) {
      return {
        ok: false,
        status: hubRes.status >= 400 ? hubRes.status : 502,
        error: hubData.error || "Unable to create live PayPal subscription session.",
        gateway: "paypal",
        checkoutMode: cfg.checkoutMode,
        environment: cfg.environment,
        planSlug: plan.slug,
        planName: plan.name,
        interval,
        priceUsd,
      };
    }
    checkoutUrl = hubData.checkoutUrl;
    subscriptionId = hubData.subscriptionId || "";
  }

  // Record as PENDING in PostgreSQL; VIP stays locked until PayPal webhook / server verification confirms ACTIVE
  const rowId = subscriptionId || `pending_${params.userId}_${Date.now()}`;
  await pool.query(
    `INSERT INTO user_subscriptions (
       id, user_id, email, plan_slug, tier, provider, environment, paypal_subscription_id, paypal_plan_id,
       status, last_event_type, last_event_at, metadata_json, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, 'paypal', $6, $7, $8, 'pending', 'SUBSCRIPTION_CREATED', NOW(), $9::jsonb, NOW(), NOW())
     ON CONFLICT (paypal_subscription_id) DO UPDATE SET
       user_id = EXCLUDED.user_id,
       email = EXCLUDED.email,
       plan_slug = EXCLUDED.plan_slug,
       tier = EXCLUDED.tier,
       environment = EXCLUDED.environment,
       paypal_plan_id = EXCLUDED.paypal_plan_id,
       status = CASE WHEN user_subscriptions.status = 'active' THEN 'active' ELSE 'pending' END,
       last_event_type = 'SUBSCRIPTION_CREATED',
       last_event_at = NOW(),
       metadata_json = EXCLUDED.metadata_json,
       updated_at = NOW()`,
    [
      rowId,
      params.userId,
      email,
      plan.slug,
      plan.tier,
      cfg.environment,
      subscriptionId || null,
      usedPlanId,
      JSON.stringify({ interval, priceUsd, checkoutMode: cfg.checkoutMode }),
    ],
  );

  return {
    ok: true,
    gateway: "paypal",
    checkoutMode: cfg.checkoutMode,
    environment: cfg.environment,
    checkoutUrl,
    subscriptionId: subscriptionId || undefined,
    planSlug: plan.slug,
    planName: plan.name,
    interval,
    priceUsd,
  };
}

export interface ActiveSubscriptionSummary {
  isSubscribed: boolean;
  status: string;
  tier: "free" | "premium" | "pro" | "business" | "bundle_pro";
  planSlug: string;
  planName: string;
  provider: string;
  environment: string;
  paypalSubscriptionId: string | null;
  currentPeriodEnd: string | null;
}

async function fetchHubEntitlement(billingHubUrl: string, email: string) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 2500);
  try {
    const res = await fetch(
      `${billingHubUrl}/api/entitlements?email=${encodeURIComponent(email)}&app=familyflix`,
      { signal: controller.signal },
    );
    if (!res.ok) return null;
    return (await res.json()) as {
      status?: string;
      tier?: string;
      planSlug?: string;
      planName?: string;
      provider?: string;
      adminLifetime?: boolean;
      adsEnabled?: boolean;
      currentPeriodEnd?: number | null;
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

export async function getUserActiveSubscription(params: {
  userId?: string | null;
  email?: string | null;
  role?: string | null;
}): Promise<ActiveSubscriptionSummary> {
  if (params.role === "admin" || params.role === "premium") {
    return {
      isSubscribed: true,
      status: "active",
      tier: "premium",
      planSlug: "admin_vip",
      planName: "FamilyFlix VIP (Staff / Admin)",
      provider: "admin",
      environment: "live",
      paypalSubscriptionId: null,
      currentPeriodEnd: null,
    };
  }

  if (!params.userId) {
    return {
      isSubscribed: false,
      status: "free",
      tier: "free",
      planSlug: "familyflix-free",
      planName: "FamilyFlix Free (AVOD)",
      provider: "none",
      environment: "live",
      paypalSubscriptionId: null,
      currentPeriodEnd: null,
    };
  }

  await ensureBillingTables();
  const email = (params.email || "").trim().toLowerCase();

  // Check local PostgreSQL verified subscription rows first
  const localRes = await pool.query<{
    id: string;
    plan_slug: string;
    tier: string;
    provider: string;
    environment: string;
    paypal_subscription_id: string | null;
    status: string;
    current_period_end: Date | null;
    metadata_json: Record<string, any> | null;
  }>(
    `SELECT id, plan_slug, tier, provider, environment, paypal_subscription_id, status, current_period_end, metadata_json
     FROM user_subscriptions
     WHERE user_id = $1 OR ($2 <> '' AND LOWER(email) = $2)
     ORDER BY (status = 'active') DESC, updated_at DESC
     LIMIT 1`,
    [params.userId, email],
  );

  const row = localRes.rows[0];
  const cfg = await getPayPalRuntimeConfig();

  // Keep synced with central Demure Billing Hub when not purely direct PayPal
  if (email && !cfg.directConfigured) {
    const hubEnt = await fetchHubEntitlement(cfg.billingHubUrl, email);
    if (hubEnt) {
      const hubActive =
        (hubEnt.status === "active" && Boolean(hubEnt.tier) && hubEnt.tier !== "free") ||
        Boolean(hubEnt.adminLifetime);

      if (hubActive) {
        const plan = getPlanBySlug(cfg.plans, hubEnt.planSlug);
        const periodEndIso =
          hubEnt.currentPeriodEnd && Number.isFinite(hubEnt.currentPeriodEnd)
            ? new Date(hubEnt.currentPeriodEnd).toISOString()
            : new Date(Date.now() + 35 * 24 * 60 * 60 * 1000).toISOString();

        await pool.query(
          `INSERT INTO user_subscriptions (
             id, user_id, email, plan_slug, tier, provider, environment, paypal_subscription_id,
             status, current_period_end, last_event_type, last_event_at, metadata_json, created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, 'live', $7, 'active', $8::timestamptz, 'BILLING_HUB_ENTITLEMENT_SYNC', NOW(), '{"source":"billing_hub"}'::jsonb, NOW(), NOW())
           ON CONFLICT (id) DO UPDATE SET
             user_id = EXCLUDED.user_id,
             email = EXCLUDED.email,
             plan_slug = EXCLUDED.plan_slug,
             tier = EXCLUDED.tier,
             status = 'active',
             current_period_end = EXCLUDED.current_period_end,
             last_event_type = 'BILLING_HUB_ENTITLEMENT_SYNC',
             last_event_at = NOW(),
             updated_at = NOW()`,
          [
            row?.id || `hub_${params.userId}`,
            params.userId,
            email,
            plan.slug,
            plan.tier,
            hubEnt.provider || "paypal",
            row?.paypal_subscription_id || null,
            periodEndIso,
          ],
        );

        return {
          isSubscribed: true,
          status: "active",
          tier: "premium",
          planSlug: plan.slug,
          planName: hubEnt.planName || plan.name,
          provider: hubEnt.provider || "paypal",
          environment: "live",
          paypalSubscriptionId: row?.paypal_subscription_id || null,
          currentPeriodEnd: periodEndIso,
        };
      }

      // If local row was activated via billing_hub and hub says canceled/free, reflect revocation
      if (row && row.status === "active" && row.metadata_json?.checkoutMode === "billing_hub") {
        await pool.query(
          `UPDATE user_subscriptions SET status = 'cancelled', updated_at = NOW(), last_event_type = 'BILLING_HUB_REVOKED' WHERE id = $1`,
          [row.id],
        );
      }
    }
  }

  if (row && row.status === "active") {
    const expired = row.current_period_end && row.current_period_end.getTime() < Date.now();
    if (!expired) {
      const plan = getPlanBySlug(cfg.plans, row.plan_slug);
      return {
        isSubscribed: true,
        status: "active",
        tier: "premium",
        planSlug: row.plan_slug,
        planName: plan.name,
        provider: row.provider,
        environment: row.environment,
        paypalSubscriptionId: row.paypal_subscription_id,
        currentPeriodEnd: row.current_period_end ? row.current_period_end.toISOString() : null,
      };
    }
  }

  return {
    isSubscribed: false,
    status: row?.status || "free",
    tier: "free",
    planSlug: "familyflix-free",
    planName: "FamilyFlix Free (AVOD)",
    provider: row?.provider || "none",
    environment: cfg.environment,
    paypalSubscriptionId: row?.paypal_subscription_id || null,
    currentPeriodEnd: null,
  };
}

export async function confirmPayPalSubscription(params: {
  userId: string;
  email: string;
  subscriptionId?: string;
}): Promise<{
  ok: boolean;
  active: boolean;
  status: string;
  message: string;
  subscription?: ActiveSubscriptionSummary;
}> {
  await ensureBillingTables();
  const cfg = await getPayPalRuntimeConfig();
  const subId = (params.subscriptionId || "").trim();
  const email = params.email.trim().toLowerCase();

  // Direct PayPal verification when REST credentials are configured directly on this server
  if (cfg.directConfigured && subId) {
    const token = await getDirectPayPalAccessToken(cfg);
    if (!token) {
      return {
        ok: false,
        active: false,
        status: "error",
        message: "Unable to authenticate with PayPal to confirm subscription status.",
      };
    }
    const subRes = await fetch(`${cfg.paypalApiBase}/v1/billing/subscriptions/${encodeURIComponent(subId)}`, {
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    });
    const subData = (await subRes.json().catch(() => ({}))) as {
      id?: string;
      status?: string;
      plan_id?: string;
      custom_id?: string;
      subscriber?: { email_address?: string };
      billing_info?: { next_billing_time?: string };
    };
    if (!subRes.ok || !subData.id) {
      return {
        ok: false,
        active: false,
        status: "unverified",
        message: `PayPal subscription lookup failed (HTTP ${subRes.status}).`,
      };
    }

    const [customPlan, customEmail, customUserId] = (subData.custom_id || "").split("|");
    const plan = getPlanBySlug(cfg.plans, customPlan);
    const subStatus = (subData.status || "").toUpperCase();
    const mappedStatus =
      subStatus === "ACTIVE"
        ? "active"
        : subStatus === "APPROVAL_PENDING" || subStatus === "APPROVED"
        ? "pending"
        : subStatus === "CANCELLED"
        ? "cancelled"
        : subStatus === "SUSPENDED"
        ? "suspended"
        : subStatus === "EXPIRED"
        ? "expired"
        : "pending";

    const nextBilling = subData.billing_info?.next_billing_time
      ? new Date(subData.billing_info.next_billing_time)
      : new Date(Date.now() + 35 * 24 * 60 * 60 * 1000);

    await pool.query(
      `INSERT INTO user_subscriptions (
         id, user_id, email, plan_slug, tier, provider, environment, paypal_subscription_id, paypal_plan_id,
         status, current_period_end, last_event_type, last_event_at, metadata_json, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, 'paypal', $6, $7, $8, $9, $10::timestamptz, $11, NOW(), $12::jsonb, NOW(), NOW())
       ON CONFLICT (paypal_subscription_id) DO UPDATE SET
         status = EXCLUDED.status,
         current_period_end = EXCLUDED.current_period_end,
         last_event_type = EXCLUDED.last_event_type,
         last_event_at = NOW(),
         updated_at = NOW()`,
      [
        subData.id,
        customUserId || params.userId,
        (customEmail || subData.subscriber?.email_address || email).toLowerCase(),
        plan.slug,
        plan.tier,
        cfg.environment,
        subData.id,
        subData.plan_id || cfg.planId,
        mappedStatus,
        nextBilling.toISOString(),
        `PAYPAL_STATUS_${subStatus || "UNKNOWN"}`,
        JSON.stringify({ paypalStatus: subStatus }),
      ],
    );

    const summary = await getUserActiveSubscription({ userId: params.userId, email });
    return {
      ok: true,
      active: mappedStatus === "active",
      status: mappedStatus,
      message:
        mappedStatus === "active"
          ? "PayPal subscription confirmed active."
          : "Waiting for PayPal subscription activation.",
      subscription: summary,
    };
  }

  // When delegating through Billing Hub (platform.demuregram.org), check DB + Hub entitlements
  const summary = await getUserActiveSubscription({ userId: params.userId, email });
  if (summary.isSubscribed) {
    return {
      ok: true,
      active: true,
      status: "active",
      message: "PayPal subscription confirmed active via verified webhook/entitlement.",
      subscription: summary,
    };
  }

  return {
    ok: true,
    active: false,
    status: "pending",
    message: "Waiting for PayPal webhook confirmation (BILLING.SUBSCRIPTION.ACTIVATED).",
    subscription: summary,
  };
}

export async function cancelUserSubscription(params: {
  userId: string;
  email?: string | null;
}): Promise<{ ok: boolean; cancelled: boolean; manageInPayPal: boolean; message: string }> {
  await ensureBillingTables();
  const cfg = await getPayPalRuntimeConfig();
  const email = (params.email || "").trim().toLowerCase();

  const existing = await pool.query<{
    id: string;
    paypal_subscription_id: string | null;
    status: string;
  }>(
    `SELECT id, paypal_subscription_id, status
     FROM user_subscriptions
     WHERE (user_id = $1 OR ($2 <> '' AND LOWER(email) = $2)) AND status = 'active'
     ORDER BY updated_at DESC LIMIT 1`,
    [params.userId, email],
  );

  const row = existing.rows[0];
  if (!row) {
    return {
      ok: true,
      cancelled: false,
      manageInPayPal: false,
      message: "No active local subscription found.",
    };
  }

  if (cfg.directConfigured && row.paypal_subscription_id) {
    const token = await getDirectPayPalAccessToken(cfg);
    if (token) {
      await fetch(
        `${cfg.paypalApiBase}/v1/billing/subscriptions/${encodeURIComponent(row.paypal_subscription_id)}/cancel`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ reason: "Customer cancelled via FamilyFlix account settings" }),
        },
      ).catch(() => {});
    }
  }

  await pool.query(
    `UPDATE user_subscriptions
     SET status = 'cancelled', current_period_end = NOW(), last_event_type = 'USER_CANCELLED', last_event_at = NOW(), updated_at = NOW()
     WHERE id = $1`,
    [row.id],
  );

  return {
    ok: true,
    cancelled: true,
    manageInPayPal: !cfg.directConfigured,
    message: cfg.directConfigured
      ? "PayPal subscription cancelled."
      : "VIP membership deactivated locally. Manage recurring PayPal billing inside your PayPal account if active.",
  };
}

export async function handlePayPalWebhook(params: {
  headers: Record<string, string | undefined>;
  rawBody: string;
  parsedBody: any;
}): Promise<{ ok: boolean; status: number; body: Record<string, any> }> {
  await ensureBillingTables();
  const cfg = await getPayPalRuntimeConfig();
  const h = params.headers;

  const transmissionId = h["paypal-transmission-id"] || "";
  const transmissionSig = h["paypal-transmission-sig"] || "";
  const transmissionTime = h["paypal-transmission-time"] || "";
  const authAlgo = h["paypal-auth-algo"] || "";
  const certUrl = h["paypal-cert-url"] || "";
  const webhookIdHeader = (h["x-paypal-webhook-id"] || "").trim();

  if (!transmissionId || !transmissionSig || !transmissionTime || !authAlgo || !certUrl) {
    return {
      ok: false,
      status: 401,
      body: { error: "Missing required PayPal webhook signature headers." },
    };
  }

  let verified = false;
  if (cfg.directConfigured && cfg.webhookId) {
    const token = await getDirectPayPalAccessToken(cfg);
    if (!token) {
      return { ok: false, status: 502, body: { error: "PayPal authentication unavailable for signature verification." } };
    }
    const verifyRes = await fetch(`${cfg.paypalApiBase}/v1/notifications/verify-webhook-signature`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        auth_algo: authAlgo,
        cert_url: certUrl,
        transmission_id: transmissionId,
        transmission_sig: transmissionSig,
        transmission_time: transmissionTime,
        webhook_id: webhookIdHeader || cfg.webhookId,
        webhook_event: params.parsedBody,
      }),
    });
    const verifyData = (await verifyRes.json().catch(() => ({}))) as { verification_status?: string };
    verified = verifyRes.ok && verifyData.verification_status === "SUCCESS";
  } else {
    const relayRes = await fetch(`${cfg.billingHubUrl}/api/webhooks/paypal`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-paypal-webhook-id": webhookIdHeader || cfg.webhookId,
        "paypal-auth-algo": authAlgo,
        "paypal-cert-url": certUrl,
        "paypal-transmission-id": transmissionId,
        "paypal-transmission-sig": transmissionSig,
        "paypal-transmission-time": transmissionTime,
      },
      body: params.rawBody,
    });
    verified = relayRes.ok;
  }

  if (!verified) {
    return { ok: false, status: 401, body: { error: "Invalid PayPal webhook signature." } };
  }

  const event = params.parsedBody || {};
  const eventId = String(event.id || `pp_${transmissionId}`);
  const eventType = String(event.event_type || "UNKNOWN");
  const resource = event.resource || {};
  const subscriptionId = String(resource.id || resource.billing_agreement_id || "").trim() || null;
  const [customPlan, customEmail, customUserId] = String(resource.custom_id || "").split("|");
  const email = (customEmail || resource.subscriber?.email_address || "").trim().toLowerCase();

  // Deduplicate verified event IDs
  const dupCheck = await pool.query<{ id: string }>(
    `SELECT id FROM billing_webhook_events WHERE id = $1 LIMIT 1`,
    [eventId],
  );
  if (dupCheck.rows.length > 0) {
    return { ok: true, status: 200, body: { ok: true, duplicate: true, eventId, eventType } };
  }

  await pool.query(
    `INSERT INTO billing_webhook_events (id, provider, event_type, subscription_id, email, verified, payload_json, created_at)
     VALUES ($1, 'paypal', $2, $3, $4, TRUE, $5::jsonb, NOW())
     ON CONFLICT (id) DO NOTHING`,
    [eventId, eventType, subscriptionId, email || null, JSON.stringify(event)],
  );

  const plan = getPlanBySlug(cfg.plans, customPlan);
  const nextBillingRaw = resource.billing_info?.next_billing_time;
  const periodEnd = nextBillingRaw
    ? new Date(nextBillingRaw)
    : new Date(Date.now() + 35 * 24 * 60 * 60 * 1000);

  if (
    eventType === "BILLING.SUBSCRIPTION.ACTIVATED" ||
    eventType === "PAYMENT.SALE.COMPLETED" ||
    eventType === "BILLING.SUBSCRIPTION.RE-ACTIVATED"
  ) {
    let resolvedUserId = customUserId || "";
    if (email) {
      const existingUser = await pool.query<{ id: string }>(
        `SELECT id FROM "user" WHERE LOWER(email) = $1 LIMIT 1`,
        [email],
      );
      if (existingUser.rows[0]?.id) {
        resolvedUserId = existingUser.rows[0].id;
      } else {
        const subscriberNameParts = [
          resource.subscriber?.name?.given_name,
          resource.subscriber?.name?.surname,
        ]
          .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
          .map((v) => v.trim());
        const displayName =
          subscriberNameParts.join(" ") ||
          email.split("@")[0] ||
          "FamilyFlix Subscriber";
        const generatedId =
          customUserId && customUserId.trim()
            ? customUserId.trim()
            : `sub_${Buffer.from(email).toString("hex").slice(0, 24)}`;
        await pool.query(
          `INSERT INTO "user" (id, name, email, email_verified, role, banned, onboarded, created_at, updated_at)
           VALUES ($1, $2, $3, TRUE, 'user', FALSE, TRUE, NOW(), NOW())
           ON CONFLICT (email) DO NOTHING`,
          [generatedId, displayName, email],
        );
        const createdLookup = await pool.query<{ id: string }>(
          `SELECT id FROM "user" WHERE LOWER(email) = $1 LIMIT 1`,
          [email],
        );
        resolvedUserId = createdLookup.rows[0]?.id || generatedId;
      }
    }

    if (subscriptionId) {
      const updated = await pool.query(
        `UPDATE user_subscriptions
         SET status = 'active',
             user_id = CASE WHEN $4 <> '' THEN $4 ELSE user_id END,
             current_period_end = $2::timestamptz,
             last_event_type = $3,
             last_event_at = NOW(),
             updated_at = NOW()
         WHERE paypal_subscription_id = $1`,
        [subscriptionId, periodEnd.toISOString(), eventType, resolvedUserId],
      );
      if ((updated.rowCount ?? 0) === 0 && email) {
        await pool.query(
          `INSERT INTO user_subscriptions (
             id, user_id, email, plan_slug, tier, provider, environment, paypal_subscription_id, paypal_plan_id,
             status, current_period_end, last_event_type, last_event_at, created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, 'paypal', $6, $7, $8, 'active', $9::timestamptz, $10, NOW(), NOW(), NOW())
           ON CONFLICT (paypal_subscription_id) DO UPDATE SET
             status = 'active',
             user_id = EXCLUDED.user_id,
             current_period_end = EXCLUDED.current_period_end,
             last_event_type = EXCLUDED.last_event_type,
             last_event_at = NOW(),
             updated_at = NOW()`,
          [
            subscriptionId,
            resolvedUserId || email,
            email,
            plan.slug,
            plan.tier,
            cfg.environment,
            subscriptionId,
            resource.plan_id || cfg.planId || plan.slug,
            periodEnd.toISOString(),
            eventType,
          ],
        );
      }
    } else if (email) {
      await pool.query(
        `UPDATE user_subscriptions
         SET status = 'active',
             user_id = CASE WHEN $4 <> '' THEN $4 ELSE user_id END,
             current_period_end = $2::timestamptz,
             last_event_type = $3,
             last_event_at = NOW(),
             updated_at = NOW()
         WHERE LOWER(email) = $1`,
        [email, periodEnd.toISOString(), eventType, resolvedUserId],
      );
    }
  } else if (
    eventType === "BILLING.SUBSCRIPTION.CANCELLED" ||
    eventType === "BILLING.SUBSCRIPTION.SUSPENDED" ||
    eventType === "BILLING.SUBSCRIPTION.EXPIRED" ||
    eventType === "BILLING.SUBSCRIPTION.PAYMENT.FAILED" ||
    eventType === "PAYMENT.SALE.DENIED"
  ) {
    const newStatus =
      eventType === "BILLING.SUBSCRIPTION.PAYMENT.FAILED" || eventType === "PAYMENT.SALE.DENIED"
        ? "payment_failed"
        : eventType.includes("SUSPENDED")
        ? "suspended"
        : eventType.includes("EXPIRED")
        ? "expired"
        : "cancelled";

    if (subscriptionId) {
      await pool.query(
        `UPDATE user_subscriptions
         SET status = $2, last_event_type = $3, last_event_at = NOW(), updated_at = NOW()
         WHERE paypal_subscription_id = $1`,
        [subscriptionId, newStatus, eventType],
      );
    } else if (email) {
      await pool.query(
        `UPDATE user_subscriptions
         SET status = $2, last_event_type = $3, last_event_at = NOW(), updated_at = NOW()
         WHERE LOWER(email) = $1`,
        [email, newStatus, eventType],
      );
    }
  }

  return { ok: true, status: 200, body: { ok: true, received: eventType, eventId } };
}
