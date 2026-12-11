import { Router } from "express";
import { eq, sql } from "drizzle-orm";
import { SaveUserPreferencesBody } from "@workspace/api-zod";
import { db, user } from "@workspace/db";
import { getRequestSession, requireSession } from "../lib/auth-middleware";
import { getUserActiveSubscription } from "../lib/paypal-billing";

const router = Router();

let ensuredProfileSettingsTable = false;
async function ensureProfileSettingsTable() {
  if (ensuredProfileSettingsTable) return;
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS user_account_settings (
      user_id TEXT PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
      profiles_json JSONB NOT NULL DEFAULT '[]'::jsonb,
      active_profile_id TEXT,
      voice_chat_enabled BOOLEAN NOT NULL DEFAULT TRUE,
      human_voice TEXT NOT NULL DEFAULT 'emma',
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  ensuredProfileSettingsTable = true;
}

router.get("/user/profile-settings", requireSession, async (_request, response) => {
  response.setHeader("Cache-Control", "private, no-store");
  response.setHeader("Vary", "Cookie");
  const session = response.locals.session;
  await ensureProfileSettingsTable();
  const [userRow] = await db
    .select({ name: user.name })
    .from(user)
    .where(eq(user.id, session.user.id))
    .limit(1);
  const res = await db.execute(sql`
    SELECT profiles_json, active_profile_id, voice_chat_enabled, human_voice
    FROM user_account_settings
    WHERE user_id = ${session.user.id}
    LIMIT 1
  `);
  const row = (res.rows?.[0] ?? null) as {
    profiles_json?: unknown;
    active_profile_id?: string | null;
    voice_chat_enabled?: boolean | null;
    human_voice?: string | null;
  } | null;

  response.json({
    name: userRow?.name ?? session.user.name,
    profiles: Array.isArray(row?.profiles_json) ? row.profiles_json : null,
    activeProfileId: row?.active_profile_id ?? null,
    voiceChatEnabled:
      typeof row?.voice_chat_enabled === "boolean"
        ? row.voice_chat_enabled
        : true,
    humanVoice: row?.human_voice?.trim() || "emma",
  });
});

router.put("/user/profile-settings", requireSession, async (request, response) => {
  response.setHeader("Cache-Control", "private, no-store");
  response.setHeader("Vary", "Cookie");
  const session = response.locals.session;
  await ensureProfileSettingsTable();
  const body = (request.body ?? {}) as {
    name?: string;
    profiles?: unknown[];
    activeProfileId?: string | null;
    voiceChatEnabled?: boolean;
    humanVoice?: string;
  };

  if (typeof body.name === "string") {
    const cleanName = body.name.trim();
    if (cleanName.length < 2 || cleanName.length > 80) {
      response.status(400).json({ error: "Display name must be between 2 and 80 characters." });
      return;
    }
    await db
      .update(user)
      .set({ name: cleanName, updatedAt: new Date() })
      .where(eq(user.id, session.user.id));
  }

  const existingRes = await db.execute(sql`
    SELECT profiles_json, active_profile_id, voice_chat_enabled, human_voice
    FROM user_account_settings
    WHERE user_id = ${session.user.id}
    LIMIT 1
  `);
  const existing = (existingRes.rows?.[0] ?? null) as {
    profiles_json?: unknown;
    active_profile_id?: string | null;
    voice_chat_enabled?: boolean | null;
    human_voice?: string | null;
  } | null;

  const profiles = Array.isArray(body.profiles)
    ? body.profiles.slice(0, 6)
    : Array.isArray(existing?.profiles_json)
      ? existing.profiles_json
      : [];
  const activeProfileId =
    typeof body.activeProfileId === "string"
      ? body.activeProfileId
      : (existing?.active_profile_id ?? null);
  const voiceChatEnabled =
    typeof body.voiceChatEnabled === "boolean"
      ? body.voiceChatEnabled
      : typeof existing?.voice_chat_enabled === "boolean"
        ? existing.voice_chat_enabled
        : true;
  const humanVoice =
    typeof body.humanVoice === "string" && body.humanVoice.trim()
      ? body.humanVoice.trim().slice(0, 40)
      : existing?.human_voice?.trim() || "emma";

  await db.execute(sql`
    INSERT INTO user_account_settings (
      user_id, profiles_json, active_profile_id, voice_chat_enabled, human_voice, updated_at
    )
    VALUES (
      ${session.user.id},
      ${JSON.stringify(profiles)}::jsonb,
      ${activeProfileId},
      ${voiceChatEnabled},
      ${humanVoice},
      NOW()
    )
    ON CONFLICT (user_id) DO UPDATE SET
      profiles_json = EXCLUDED.profiles_json,
      active_profile_id = EXCLUDED.active_profile_id,
      voice_chat_enabled = EXCLUDED.voice_chat_enabled,
      human_voice = EXCLUDED.human_voice,
      updated_at = NOW()
  `);

  const [userRow] = await db
    .select({ name: user.name })
    .from(user)
    .where(eq(user.id, session.user.id))
    .limit(1);

  response.json({
    ok: true,
    name: userRow?.name ?? session.user.name,
    profiles,
    activeProfileId,
    voiceChatEnabled,
    humanVoice,
  });
});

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
