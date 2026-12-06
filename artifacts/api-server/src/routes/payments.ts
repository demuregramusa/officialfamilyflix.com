import { Router, type IRouter } from "express";
import { requireSession } from "../lib/auth-middleware";
import { logger } from "../lib/logger";
import {
  cancelUserSubscription,
  confirmPayPalSubscription,
  createPayPalSubscription,
  getPayPalRuntimeConfig,
  handlePayPalWebhook,
} from "../lib/paypal-billing";

const router: IRouter = Router();

function resolvePublicOrigin(request: import("express").Request): string {
  const configured = process.env.FAMILYFLIX_PUBLIC_URL?.trim();
  if (configured && /^https?:\/\//i.test(configured)) {
    return configured.replace(/\/+$/, "");
  }
  const proto = (request.headers["x-forwarded-proto"] as string)?.split(",")[0]?.trim() || request.protocol || "https";
  const host = (request.headers["x-forwarded-host"] as string)?.split(",")[0]?.trim() || request.get("host") || "familyflix.demuregram.org";
  return `${proto}://${host}`;
}

router.get("/v1/payments/config", async (request, response) => {
  try {
    const cfg = await getPayPalRuntimeConfig();
    const defaultPlan = cfg.plans[0];
    const origin = resolvePublicOrigin(request);
    response.setHeader("Cache-Control", "no-store");
    response.json({
      paypalEnabled: cfg.paypalEnabled,
      environment: cfg.environment,
      checkoutMode: cfg.checkoutMode,
      directConfigured: cfg.directConfigured,
      paypalClientId: cfg.clientId || null,
      paypalPlanId: cfg.planId || null,
      whopEnabled: cfg.whopEnabled,
      whopCheckoutUrl: cfg.whopCheckoutUrl || null,
      monthlyPrice: defaultPlan.monthlyUsd,
      yearlyPrice: defaultPlan.yearlyUsd,
      currency: "USD",
      plans: cfg.plans,
      requiresAuth: true,
      webhookUrl: `${origin}/api/webhooks/paypal`,
      billingHubWebhookUrl: `${cfg.billingHubUrl}/api/webhooks/paypal`,
    });
  } catch (error) {
    logger.error({ err: error }, "Failed to load payment configuration");
    response.status(500).json({ error: "Unable to load payment configuration." });
  }
});

router.post("/v1/payments/paypal/create-subscription", requireSession, async (request, response) => {
  response.setHeader("Cache-Control", "no-store");
  const session = response.locals.session;
  const email = session?.user?.email;
  const userId = session?.user?.id;
  if (!userId || !email) {
    response.status(401).json({ error: "Please sign in with an account email before starting PayPal checkout." });
    return;
  }

  const body = (request.body || {}) as {
    planSlug?: string;
    interval?: "monthly" | "yearly";
  };

  try {
    const result = await createPayPalSubscription({
      userId,
      email,
      planSlug: body.planSlug,
      interval: body.interval === "yearly" ? "yearly" : "monthly",
      origin: resolvePublicOrigin(request),
    });

    if (!result.ok || !result.checkoutUrl) {
      response.status(result.status || 502).json({
        ok: false,
        error: result.error || "Unable to create PayPal subscription checkout session.",
      });
      return;
    }

    response.json(result);
  } catch (error) {
    logger.error({ err: error }, "Failed creating PayPal subscription");
    response.status(500).json({ error: "Unexpected error creating PayPal subscription." });
  }
});

router.post("/v1/payments/paypal/confirm", requireSession, async (request, response) => {
  response.setHeader("Cache-Control", "no-store");
  const session = response.locals.session;
  const userId = session?.user?.id;
  const email = session?.user?.email || "";
  if (!userId) {
    response.status(401).json({ error: "Authentication required." });
    return;
  }

  const body = (request.body || {}) as { subscriptionId?: string };
  try {
    const result = await confirmPayPalSubscription({
      userId,
      email,
      subscriptionId: body.subscriptionId,
    });
    response.json(result);
  } catch (error) {
    logger.error({ err: error }, "Error confirming PayPal subscription");
    response.status(500).json({ error: "Unable to verify PayPal subscription right now." });
  }
});

router.post("/v1/payments/paypal/cancel", requireSession, async (request, response) => {
  response.setHeader("Cache-Control", "no-store");
  const session = response.locals.session;
  try {
    const result = await cancelUserSubscription({
      userId: session.user.id,
      email: session.user.email,
    });
    response.json(result);
  } catch (error) {
    logger.error({ err: error }, "Error cancelling subscription");
    response.status(500).json({ error: "Unable to cancel subscription right now." });
  }
});

router.post("/v1/payments/verify", requireSession, async (request, response) => {
  response.setHeader("Cache-Control", "no-store");
  const session = response.locals.session;
  const { subscriptionId } = (request.body || {}) as { subscriptionId?: string };
  try {
    const result = await confirmPayPalSubscription({
      userId: session.user.id,
      email: session.user.email || "",
      subscriptionId,
    });
    if (!result.active) {
      response.status(402).json({
        success: false,
        active: false,
        status: result.status,
        message: result.message || "Payment has not been verified by PayPal yet.",
      });
      return;
    }
    response.json({
      success: true,
      active: true,
      status: "active",
      plan: result.subscription?.planSlug || "familyflix-pro",
      verifiedAt: new Date().toISOString(),
      message: result.message,
    });
  } catch (error) {
    logger.error({ err: error }, "Error verifying payment");
    response.status(500).json({ error: "Payment verification failed." });
  }
});

async function paypalWebhookRouteHandler(request: import("express").Request, response: import("express").Response) {
  try {
    const rawBody =
      typeof (request as any).rawBody === "string"
        ? (request as any).rawBody
        : JSON.stringify(request.body || {});
    const headers: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(request.headers)) {
      headers[k.toLowerCase()] = Array.isArray(v) ? v[0] : v;
    }
    const result = await handlePayPalWebhook({
      headers,
      rawBody,
      parsedBody: request.body,
    });
    response.status(result.status).json(result.body);
  } catch (error) {
    logger.error({ err: error }, "PayPal webhook processing failed");
    response.status(500).json({ error: "Webhook processing failed." });
  }
}

router.post("/webhooks/paypal", paypalWebhookRouteHandler);
router.post("/v1/payments/paypal/webhook", paypalWebhookRouteHandler);

export default router;
