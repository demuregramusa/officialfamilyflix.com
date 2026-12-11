import React, { createContext, useContext, useState, useEffect, useCallback } from "react";
import { authClient } from "./auth-client";
import { getUserScopeId, purgeLegacyUnscopedStorage } from "./user-scope";

export const FREE_MY_LIST_LIMIT = 10;

export interface OfflineDownloadItem {
  slug: string;
  name: string;
  posterUrl?: string;
  savedAt: number;
  size: string;
  episodeId?: string;
  episodeName?: string;
}

export interface SubscriptionMeta {
  planSlug: string;
  planName: string;
  provider: string;
  subscriptionStatus: string;
  currentPeriodEnd: string | null;
}

export interface BillingNotice {
  type: "pending" | "success" | "error" | "info";
  message: string;
}

export interface SubscriptionContextType {
  tier: "free" | "premium";
  isSubscribed: boolean;
  isVerified: boolean;
  isAuthenticated: boolean;
  userEmail: string | null;
  subscriptionMeta: SubscriptionMeta;
  billingNotice: BillingNotice | null;
  clearBillingNotice: () => void;
  hasAdFree: boolean;
  hasUncappedQuality: boolean;
  hasSaveToDevice: boolean;
  hasPreOrder: boolean;
  hasCustomAvatars: boolean;
  hasAIAssistant: boolean;
  hasCloudSync: boolean;
  hasUnlimitedMyList: boolean;
  hasPriorityAutoplay: boolean;
  voiceChatEnabled: boolean;
  setVoiceChatEnabled: (enabled: boolean) => void;
  humanVoice: string;
  setHumanVoice: (voice: string) => void;
  preOrders: string[];
  offlineDownloads: OfflineDownloadItem[];
  isPreOrdered: (slug: string) => boolean;
  isDownloaded: (slug: string, episodeId?: string) => boolean;
  togglePreOrder: (slug: string, titleName: string) => Promise<boolean>;
  saveToDevice: (item: Omit<OfflineDownloadItem, "savedAt" | "size">) => Promise<void>;
  removeDownload: (slug: string, episodeId?: string) => void;
  refreshSubscription: () => Promise<boolean>;
  cancelVIP: () => Promise<void>;
  openSubscriptionModal: () => void;
  closeSubscriptionModal: () => void;
  isSubscriptionModalOpen: boolean;
}

const DEFAULT_SUB_META: SubscriptionMeta = {
  planSlug: "familyflix-free",
  planName: "FamilyFlix Free (AVOD)",
  provider: "none",
  subscriptionStatus: "free",
  currentPeriodEnd: null,
};

const SubscriptionContext = createContext<SubscriptionContextType | null>(null);

const VOICE_KEY_PREFIX = "familyflix_voice_chat_enabled";
const HUMAN_VOICE_KEY_PREFIX = "familyflix_human_voice_selection";

function scopedKey(prefix: string, userScope: string): string {
  return `${prefix}:${userScope}`;
}

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

export function SubscriptionProvider({ children }: { children: React.ReactNode }) {
  const { data: session } = authClient.useSession();
  const sessionUser = (session as unknown as { user?: { id?: string; role?: string; email?: string } } | null)?.user;
  const userId = sessionUser?.id;
  const userEmail = sessionUser?.email || null;
  const userScope = getUserScopeId(userId);
  const [isModalOpen, setIsModalOpen] = useState(false);

  const [voiceChatEnabled, setVoiceChatEnabledState] = useState<boolean>(() => {
    purgeLegacyUnscopedStorage();
    return readJson<boolean>(scopedKey(VOICE_KEY_PREFIX, userScope), true);
  });

  const setVoiceChatEnabled = useCallback((enabled: boolean) => {
    setVoiceChatEnabledState(enabled);
    try {
      localStorage.setItem(scopedKey(VOICE_KEY_PREFIX, userScope), JSON.stringify(enabled));
    } catch {}
    if (userId) {
      fetch("/api/user/profile-settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ voiceChatEnabled: enabled }),
      }).catch(() => {});
    }
  }, [userId, userScope]);

  const [humanVoice, setHumanVoiceState] = useState<string>(() => {
    try {
      return localStorage.getItem(scopedKey(HUMAN_VOICE_KEY_PREFIX, userScope)) || "emma";
    } catch {
      return "emma";
    }
  });

  const setHumanVoice = useCallback((v: string) => {
    setHumanVoiceState(v);
    try {
      localStorage.setItem(scopedKey(HUMAN_VOICE_KEY_PREFIX, userScope), v);
    } catch {}
    if (userId) {
      fetch("/api/user/profile-settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ humanVoice: v }),
      }).catch(() => {});
    }
  }, [userId, userScope]);

  const isAdmin = session?.user?.role === "admin";
  const isAuthenticated = Boolean(userId);

  const [serverSubscribed, setServerSubscribed] = useState<boolean>(false);
  const [subscriptionMeta, setSubscriptionMeta] = useState<SubscriptionMeta>(DEFAULT_SUB_META);
  const [billingNotice, setBillingNotice] = useState<BillingNotice | null>(null);

  const isSubscribed = isAdmin || serverSubscribed;
  const tier: "free" | "premium" = isSubscribed ? "premium" : "free";

  const [preOrders, setPreOrders] = useState<string[]>(() =>
    readJson<string[]>(scopedKey("familyflix_user_preorders", userScope), [])
  );

  const [offlineDownloads, setOfflineDownloads] = useState<OfflineDownloadItem[]>(() =>
    readJson<OfflineDownloadItem[]>(scopedKey("familyflix_offline_downloads", userScope), [])
  );

  const refreshSubscription = useCallback(async (): Promise<boolean> => {
    if (!session?.user) {
      setServerSubscribed(false);
      setSubscriptionMeta(DEFAULT_SUB_META);
      return false;
    }
    try {
      const res = await fetch("/api/user/subscription", { credentials: "include", cache: "no-store" });
      if (!res.ok) return false;
      const data = await res.json();
      const active = Boolean(data?.isSubscribed);
      setServerSubscribed(active);
      setSubscriptionMeta({
        planSlug: data?.planSlug || (active ? "familyflix-pro" : "familyflix-free"),
        planName: data?.name || (active ? "FamilyFlix Ad-Free Pro" : "FamilyFlix Free (AVOD)"),
        provider: data?.provider || "none",
        subscriptionStatus: data?.subscriptionStatus || (active ? "active" : "free"),
        currentPeriodEnd: data?.currentPeriodEnd || null,
      });
      try {
        localStorage.removeItem(scopedKey("familyflix_vip_tier", userScope));
      } catch {}
      return active;
    } catch {
      return false;
    }
  }, [session?.user, userScope]);

  // Sync cleanly per userScope & reset whenever user switches or signs out
  useEffect(() => {
    purgeLegacyUnscopedStorage();
    setVoiceChatEnabledState(readJson<boolean>(scopedKey(VOICE_KEY_PREFIX, userScope), true));
    try {
      setHumanVoiceState(localStorage.getItem(scopedKey(HUMAN_VOICE_KEY_PREFIX, userScope)) || "emma");
    } catch {
      setHumanVoiceState("emma");
    }

    if (!session?.user) {
      setServerSubscribed(false);
      setSubscriptionMeta(DEFAULT_SUB_META);
      setPreOrders([]);
      setOfflineDownloads([]);
      return;
    }

    setPreOrders(readJson<string[]>(scopedKey("familyflix_user_preorders", userScope), []));
    setOfflineDownloads(readJson<OfflineDownloadItem[]>(scopedKey("familyflix_offline_downloads", userScope), []));

    let cancelled = false;
    refreshSubscription();

    fetch("/api/user/profile-settings", { credentials: "include", cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (cancelled || !data) return;
        if (typeof data.voiceChatEnabled === "boolean") {
          setVoiceChatEnabledState(data.voiceChatEnabled);
          try {
            localStorage.setItem(scopedKey(VOICE_KEY_PREFIX, userScope), JSON.stringify(data.voiceChatEnabled));
          } catch {}
        }
        if (typeof data.humanVoice === "string" && data.humanVoice.trim()) {
          setHumanVoiceState(data.humanVoice.trim());
          try {
            localStorage.setItem(scopedKey(HUMAN_VOICE_KEY_PREFIX, userScope), data.humanVoice.trim());
          } catch {}
        }
      })
      .catch(() => {});

    fetch("/api/user/pre-orders", { credentials: "include", cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (cancelled) return;
        if (Array.isArray(data?.items)) {
          setPreOrders(data.items);
          try {
            localStorage.setItem(scopedKey("familyflix_user_preorders", userScope), JSON.stringify(data.items));
          } catch {}
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [session?.user, userScope, refreshSubscription]);

  // Confirm PayPal subscription return URL after checkout redirect
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const params = new URLSearchParams(window.location.search);
    const billingState = params.get("billing");
    if (!billingState) return undefined;

    const cleanBillingParams = () => {
      const nextUrl = new URL(window.location.href);
      ["billing", "provider", "plan", "interval", "subscription_id", "ba_token", "token"].forEach((k) =>
        nextUrl.searchParams.delete(k)
      );
      window.history.replaceState({}, "", `${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`);
    };

    if (billingState === "canceled") {
      cleanBillingParams();
      setBillingNotice({
        type: "info",
        message: "PayPal checkout was canceled. Your account remains on the free plan.",
      });
      return undefined;
    }

    if (billingState === "success" && session?.user) {
      const subscriptionId = params.get("subscription_id") || "";
      let stopped = false;

      const verifyReturn = async () => {
        setBillingNotice({
          type: "pending",
          message: "Verifying your PayPal subscription with our billing server...",
        });

        for (let attempt = 0; attempt < 5 && !stopped; attempt++) {
          try {
            const res = await fetch("/api/v1/payments/paypal/confirm", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              credentials: "include",
              body: JSON.stringify({ subscriptionId }),
            });
            const data = await res.json().catch(() => ({}));
            if (data?.active) {
              await refreshSubscription();
              if (!stopped) {
                cleanBillingParams();
                setBillingNotice({
                  type: "success",
                  message: "PayPal subscription confirmed! Your FamilyFlix VIP membership is active.",
                });
                setIsModalOpen(false);
              }
              return;
            }
          } catch {}
          if (attempt < 4) {
            await new Promise((r) => setTimeout(r, 1500));
          }
        }

        if (!stopped) {
          cleanBillingParams();
          setBillingNotice({
            type: "info",
            message: "PayPal approval received. Waiting for PayPal webhook confirmation — refresh shortly if status has not updated yet.",
          });
        }
      };

      verifyReturn();
      return () => {
        stopped = true;
      };
    }
    return undefined;
  }, [session?.user, refreshSubscription]);

  const cancelVIP = useCallback(async () => {
    if (isAdmin) return;
    try {
      await fetch("/api/v1/payments/paypal/cancel", {
        method: "POST",
        credentials: "include",
      });
    } catch {}
    await refreshSubscription();
  }, [isAdmin, refreshSubscription]);

  const isPreOrdered = useCallback(
    (slug: string) => preOrders.includes(slug),
    [preOrders]
  );

  const togglePreOrder = useCallback(
    async (slug: string, titleName: string): Promise<boolean> => {
      const exists = preOrders.includes(slug);
      let updated: string[];
      if (exists) {
        updated = preOrders.filter((s) => s !== slug);
        fetch(`/api/user/pre-orders/${encodeURIComponent(slug)}`, { method: "DELETE", credentials: "include" }).catch(() => {});
      } else {
        updated = [...preOrders, slug];
        fetch("/api/user/pre-orders", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({ slug, titleName }),
        }).catch(() => {});
      }
      setPreOrders(updated);
      try {
        localStorage.setItem(scopedKey("familyflix_user_preorders", userScope), JSON.stringify(updated));
      } catch {}
      return !exists;
    },
    [preOrders, userScope]
  );

  const isDownloaded = useCallback(
    (slug: string, episodeId?: string) => {
      if (!isSubscribed) return false;
      return offlineDownloads.some(
        (d) => d.slug === slug && (episodeId ? d.episodeId === episodeId : !d.episodeId)
      );
    },
    [isSubscribed, offlineDownloads]
  );

  const saveToDevice = useCallback(
    async (item: Omit<OfflineDownloadItem, "savedAt" | "size">) => {
      if (!isSubscribed) {
        setIsModalOpen(true);
        return;
      }
      const existing = offlineDownloads.filter(
        (d) => !(d.slug === item.slug && (item.episodeId ? d.episodeId === item.episodeId : !d.episodeId))
      );
      const randomMb = Math.floor(Math.random() * 500) + 750;
      const newItem: OfflineDownloadItem = {
        ...item,
        savedAt: Date.now(),
        size: `${(randomMb / 1024).toFixed(2)} GB`,
      };
      const updated = [newItem, ...existing];
      setOfflineDownloads(updated);
      try {
        localStorage.setItem(scopedKey("familyflix_offline_downloads", userScope), JSON.stringify(updated));
      } catch {}
    },
    [isSubscribed, offlineDownloads, userScope]
  );

  const removeDownload = useCallback(
    (slug: string, episodeId?: string) => {
      const updated = offlineDownloads.filter(
        (d) => !(d.slug === slug && (episodeId ? d.episodeId === episodeId : !d.episodeId))
      );
      setOfflineDownloads(updated);
      try {
        localStorage.setItem(scopedKey("familyflix_offline_downloads", userScope), JSON.stringify(updated));
      } catch {}
    },
    [offlineDownloads, userScope]
  );

  return (
    <SubscriptionContext.Provider
      value={{
        tier,
        isSubscribed,
        isVerified: isSubscribed,
        isAuthenticated,
        userEmail,
        subscriptionMeta,
        billingNotice,
        clearBillingNotice: () => setBillingNotice(null),
        hasAdFree: isSubscribed,
        hasUncappedQuality: isSubscribed,
        hasSaveToDevice: isSubscribed,
        hasPreOrder: isSubscribed,
        hasCustomAvatars: isSubscribed,
        hasAIAssistant: true,
        hasCloudSync: isSubscribed,
        hasUnlimitedMyList: isSubscribed,
        hasPriorityAutoplay: isSubscribed,
        voiceChatEnabled,
        setVoiceChatEnabled,
        humanVoice,
        setHumanVoice,
        preOrders,
        offlineDownloads: isSubscribed ? offlineDownloads : [],
        isPreOrdered,
        isDownloaded,
        togglePreOrder,
        saveToDevice,
        removeDownload,
        refreshSubscription,
        cancelVIP,
        openSubscriptionModal: () => setIsModalOpen(true),
        closeSubscriptionModal: () => setIsModalOpen(false),
        isSubscriptionModalOpen: isModalOpen,
      }}
    >
      {children}
    </SubscriptionContext.Provider>
  );
}

export function useSubscription() {
  const context = useContext(SubscriptionContext);
  if (!context) {
    throw new Error("useSubscription must be used within a SubscriptionProvider");
  }
  return context;
}
