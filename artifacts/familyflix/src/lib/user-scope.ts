import type { QueryClient } from "@tanstack/react-query";

const LEGACY_SHARED_KEYS = [
  "ff_progress_global",
  "ff_progress_profile-guest",
  "ff_progress_profile-kids",
  "ff-list",
  "ff_watchlist_profile-guest",
  "ff_watchlist_profile-kids",
  "familyflix:profiles",
  "familyflix:active-profile-id",
  "familyflix_vip_tier",
  "familyflix_user_preorders",
  "familyflix_offline_downloads",
];

export function getUserScopeId(userId?: string | null): string {
  const normalized = typeof userId === "string" ? userId.trim() : "";
  return normalized ? `u_${normalized}` : "guest";
}

export function purgeLegacyUnscopedStorage(): void {
  if (typeof window === "undefined") return;
  try {
    for (const key of LEGACY_SHARED_KEYS) {
      localStorage.removeItem(key);
    }
    // Also clean any old unscoped ff_progress_profile-* keys
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k && k.startsWith("ff_progress_profile-")) {
        localStorage.removeItem(k);
      }
    }
  } catch {}
}

export function resetSessionClientState(queryClient?: QueryClient): void {
  purgeLegacyUnscopedStorage();
  if (queryClient) {
    queryClient.removeQueries({
      predicate: (query) => {
        const key = String(query.queryKey[0] ?? "");
        return key.includes("/progress") || key.includes("/playback/history") || key.includes("/user/") || key.includes("/admin");
      },
    });
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event("ff_progress_updated"));
    window.dispatchEvent(new Event("ff_list_updated"));
    window.dispatchEvent(new Event("ff_session_reset"));
  }
}
