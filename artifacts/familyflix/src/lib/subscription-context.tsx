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

export interface SubscriptionContextType {
  tier: "free" | "premium";
  isSubscribed: boolean;
  isVerified: boolean;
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
  upgradeToVIP: () => void;
  cancelVIP: () => void;
  openSubscriptionModal: () => void;
  closeSubscriptionModal: () => void;
  isSubscriptionModalOpen: boolean;
}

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
  const userId = (session as unknown as { user?: { id?: string; role?: string } } | null)?.user?.id;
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
  }, [userScope]);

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
  }, [userScope]);

  const isAdmin = session?.user?.role === "admin";

  const [localSubscribed, setLocalSubscribed] = useState<boolean>(() => {
    try {
      return localStorage.getItem(scopedKey("familyflix_vip_tier", userScope)) === "premium";
    } catch {
      return false;
    }
  });

  const isSubscribed = isAdmin || localSubscribed;
  const tier: "free" | "premium" = isSubscribed ? "premium" : "free";

  const [preOrders, setPreOrders] = useState<string[]>(() =>
    readJson<string[]>(scopedKey("familyflix_user_preorders", userScope), [])
  );

  const [offlineDownloads, setOfflineDownloads] = useState<OfflineDownloadItem[]>(() =>
    readJson<OfflineDownloadItem[]>(scopedKey("familyflix_offline_downloads", userScope), [])
  );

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
      setLocalSubscribed(false);
      setPreOrders([]);
      setOfflineDownloads([]);
      return;
    }

    try {
      setLocalSubscribed(localStorage.getItem(scopedKey("familyflix_vip_tier", userScope)) === "premium");
    } catch {
      setLocalSubscribed(false);
    }
    setPreOrders(readJson<string[]>(scopedKey("familyflix_user_preorders", userScope), []));
    setOfflineDownloads(readJson<OfflineDownloadItem[]>(scopedKey("familyflix_offline_downloads", userScope), []));

    let cancelled = false;
    fetch("/api/user/subscription", { credentials: "include", cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (cancelled || !data) return;
        const serverSub = Boolean(data.isSubscribed);
        setLocalSubscribed(serverSub);
        try {
          if (serverSub) {
            localStorage.setItem(scopedKey("familyflix_vip_tier", userScope), "premium");
          } else {
            localStorage.removeItem(scopedKey("familyflix_vip_tier", userScope));
          }
        } catch {}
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
  }, [session?.user, userScope]);

  const upgradeToVIP = useCallback(() => {
    setLocalSubscribed(true);
    try {
      localStorage.setItem(scopedKey("familyflix_vip_tier", userScope), "premium");
    } catch {}
    fetch("/api/user/subscription/upgrade", { method: "POST", credentials: "include" }).catch(() => {});
    setIsModalOpen(false);
  }, [userScope]);

  const cancelVIP = useCallback(() => {
    if (isAdmin) return;
    setLocalSubscribed(false);
    try {
      localStorage.removeItem(scopedKey("familyflix_vip_tier", userScope));
    } catch {}
  }, [isAdmin, userScope]);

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
        upgradeToVIP,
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
