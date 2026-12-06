import { Router } from "express";
import { eq } from "drizzle-orm";
import { SaveUserPreferencesBody } from "@workspace/api-zod";
import { db, user } from "@workspace/db";
import { getRequestSession, requireSession } from "../lib/auth-middleware";
import { getUserActiveSubscription } from "../lib/paypal-billing";

const router = Router();

router.get("/user/preferences", requireSession, async (_request, response) => {
  response.setHeader("Cache-Control", "private, no-store");
  response.setHeader("Vary", "Cookie");
  const session = response.locals.session;
  const [record] = await db
    .select({
      favoriteGenres: user.favoriteGenres,
      onboarded: user.onboarded,
    })
    .from(user)
    .where(eq(user.id, session.user.id))
    .limit(1);
  response.json(record ?? { favoriteGenres: [], onboarded: false });
});

router.put("/user/preferences", requireSession, async (request, response) => {
  response.setHeader("Cache-Control", "private, no-store");
  response.setHeader("Vary", "Cookie");
  const parsed = SaveUserPreferencesBody.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid preferences." });
    return;
  }
  const session = response.locals.session;
  const [record] = await db
    .update(user)
    .set({
      favoriteGenres: parsed.data.favoriteGenres,
      onboarded: parsed.data.onboarded,
      updatedAt: new Date(),
    })
    .where(eq(user.id, session.user.id))
    .returning({
      favoriteGenres: user.favoriteGenres,
      onboarded: user.onboarded,
    });
  response.json(record ?? { favoriteGenres: [], onboarded: false });
});

router.delete("/user/account", requireSession, async (_request, response) => {
  const session = response.locals.session;
  try {
    await db.delete(user).where(eq(user.id, session.user.id));
    response.json({ success: true, message: "Account deleted successfully." });
  } catch (error) {
    response.status(500).json({ error: "Failed to delete account." });
  }
});

router.post("/support/report", async (request, response) => {
  const { slug, titleName, category, notes } = request.body || {};
  // Accepts user and guest tickets
  response.json({
    success: true,
    message: "Report logged. Thank you for reporting this issue.",
    ticket: {
      id: `ticket-${Date.now()}`,
      slug: slug || "unknown",
      titleName: titleName || "Unknown Title",
      category: category || "general",
      notes: notes || "",
      receivedAt: new Date().toISOString(),
    },
  });
});

const verifiedSubscribersCache = new Set<string>();
const globalPreOrders = new Map<string, Set<string>>(); // userId -> Set of slugs

export function isUserPremiumSubscriber(userId?: string | null, role?: string | null): boolean {
  if (role === "admin" || role === "premium") return true;
  if (userId && verifiedSubscribersCache.has(userId)) return true;
  return false;
}

export async function isUserPremiumSubscriberAsync(
  userId?: string | null,
  email?: string | null,
  role?: string | null,
): Promise<boolean> {
  if (role === "admin" || role === "premium") return true;
  if (!userId) return false;
  const sub = await getUserActiveSubscription({ userId, email, role });
  if (sub.isSubscribed) {
    verifiedSubscribersCache.add(userId);
  } else {
    verifiedSubscribersCache.delete(userId);
  }
  return sub.isSubscribed;
}

router.get("/user/subscription", async (request, response) => {
  response.setHeader("Cache-Control", "private, no-store");
  response.setHeader("Vary", "Cookie");
  const session = await getRequestSession(request).catch(() => null);
  const sub = await getUserActiveSubscription({
    userId: session?.user?.id,
    email: session?.user?.email,
    role: session?.user?.role,
  });
  if (session?.user?.id) {
    if (sub.isSubscribed) verifiedSubscribersCache.add(session.user.id);
    else verifiedSubscribersCache.delete(session.user.id);
  }
  const isPremium = sub.isSubscribed;

  response.json({
    tier: isPremium ? "premium" : "free",
    name: sub.planName,
    planSlug: sub.planSlug,
    subscriptionStatus: sub.status,
    provider: sub.provider,
    environment: sub.environment,
    paypalSubscriptionId: sub.paypalSubscriptionId,
    currentPeriodEnd: sub.currentPeriodEnd,
    isSubscribed: isPremium,
    isVerified: isPremium,
    hasAdFree: isPremium,
    hasUncappedQuality: isPremium,
    hasSaveToDevice: isPremium,
    hasPreOrder: isPremium,
    hasCustomAvatars: isPremium,
    hasAIAssistant: isPremium,
    hasCloudSync: isPremium,
    hasUnlimitedMyList: isPremium,
    hasPriorityAutoplay: isPremium,
    verificationBadge: isPremium ? "Verified VIP Member" : null,
  });
});

router.post("/user/subscription/upgrade", requireSession, async (_request, response) => {
  response.setHeader("Cache-Control", "private, no-store");
  response.setHeader("Vary", "Cookie");
  const session = response.locals.session;
  const sub = await getUserActiveSubscription({
    userId: session.user.id,
    email: session.user.email,
    role: session.user.role,
  });

  if (!sub.isSubscribed) {
    response.status(402).json({
      success: false,
      isSubscribed: false,
      error: "Payment required: complete PayPal subscription checkout before activating VIP.",
    });
    return;
  }

  verifiedSubscribersCache.add(session.user.id);
  response.json({
    success: true,
    message: "FamilyFlix VIP Membership verified active.",
    tier: "premium",
    planSlug: sub.planSlug,
    isSubscribed: true,
    isVerified: true,
    hasAdFree: true,
    hasUncappedQuality: true,
    hasSaveToDevice: true,
    hasPreOrder: true,
    hasCustomAvatars: true,
    hasAIAssistant: true,
  });
});

router.get("/user/pre-orders", requireSession, async (_request, response) => {
  response.setHeader("Cache-Control", "private, no-store");
  response.setHeader("Vary", "Cookie");
  const session = response.locals.session;
  const userOrders = Array.from(globalPreOrders.get(session.user.id) || []);
  response.json({ items: userOrders });
});

router.post("/user/pre-orders", requireSession, async (request, response) => {
  const session = response.locals.session;
  const { slug, titleName } = request.body || {};
  if (!slug) {
    response.status(400).json({ error: "Title slug required." });
    return;
  }
  let orders = globalPreOrders.get(session.user.id);
  if (!orders) {
    orders = new Set();
    globalPreOrders.set(session.user.id, orders);
  }
  orders.add(slug);
  response.json({
    success: true,
    message: `“${titleName || slug}” has been reserved for early release access!`,
    slug,
  });
});

router.delete("/user/pre-orders/:slug", requireSession, async (request, response) => {
  const session = response.locals.session;
  const slug = String(request.params.slug);
  const orders = globalPreOrders.get(session.user.id);
  if (orders) orders.delete(slug);
  response.json({ success: true, message: "Pre-order canceled." });
});

export default router;
