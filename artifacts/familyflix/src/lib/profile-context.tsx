import { createContext, useContext, useEffect, useState, useMemo, type ReactNode } from "react";
import { authClient } from "./auth-client";
import { getUserScopeId, purgeLegacyUnscopedStorage } from "./user-scope";

export interface TubiProfile {
  id: string;
  name: string;
  isKids: boolean;
  avatarColor: string;
  avatarIcon: string;
  avatar?: string;
  avatarCover?: string;
  createdAt: number;
}

function buildDefaultProfiles(userScope: string): TubiProfile[] {
  return [
    {
      id: `profile-${userScope}-main`,
      name: userScope === "guest" ? "Guest" : "Primary",
      isKids: false,
      avatarColor: "linear-gradient(135deg, #7c3aed, #4f46e5)",
      avatarIcon: "user",
      avatar: "/avatars/adults/adult-1.png",
      createdAt: 1,
    },
    {
      id: `profile-${userScope}-kids`,
      name: "Kids",
      isKids: true,
      avatarColor: "linear-gradient(135deg, #f59e0b, #ec4899)",
      avatarIcon: "sparkles",
      avatar: "/avatars/kids/kid-1.png",
      createdAt: 2,
    },
  ];
}

function loadScopedProfiles(userScope: string): TubiProfile[] {
  const defaults = buildDefaultProfiles(userScope);
  try {
    const saved = localStorage.getItem(`familyflix:profiles:${userScope}`);
    if (saved) {
      const parsed = JSON.parse(saved);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.map((p: TubiProfile) => {
          const isKids = Boolean(p.isKids);
          const needsAvatar = !p.avatar || p.avatar.includes("unsplash.com");
          return {
            ...p,
            avatar: needsAvatar
              ? (isKids ? "/avatars/kids/kid-1.png" : "/avatars/adults/adult-1.png")
              : p.avatar,
          };
        });
      }
    }
  } catch {}
  return defaults;
}

function loadScopedActiveId(userScope: string): string {
  try {
    const saved = localStorage.getItem(`familyflix:active-profile-id:${userScope}`);
    if (saved) return saved;
  } catch {}
  return `profile-${userScope}-main`;
}

interface ProfileContextType {
  profiles: TubiProfile[];
  activeProfile: TubiProfile;
  isKidsMode: boolean;
  switchProfile: (id: string) => void;
  createProfile: (data: {
    name: string;
    isKids: boolean;
    avatarColor: string;
    avatarIcon: string;
    avatar?: string;
    avatarCover?: string;
  }) => TubiProfile;
  updateProfile: (id: string, updates: Partial<TubiProfile>) => void;
  deleteProfile: (id: string) => void;
  toggleKidsMode: () => void;
  exitKidsMode: () => void;
}

const ProfileContext = createContext<ProfileContextType | null>(null);

export function ProfileProvider({ children }: { children: ReactNode }) {
  const { data: sessionData } = authClient.useSession();
  const userId = (sessionData as unknown as { user?: { id?: string } } | null)?.user?.id;
  const userScope = getUserScopeId(userId);

  const [profiles, setProfiles] = useState<TubiProfile[]>(() => {
    purgeLegacyUnscopedStorage();
    return loadScopedProfiles(userScope);
  });

  const [activeId, setActiveId] = useState<string>(() => loadScopedActiveId(userScope));
  const [serverHydratedScope, setServerHydratedScope] = useState<string | null>(null);

  // Reload isolated profile list whenever user changes & hydrate from Postgres when signed in
  useEffect(() => {
    purgeLegacyUnscopedStorage();
    setProfiles(loadScopedProfiles(userScope));
    setActiveId(loadScopedActiveId(userScope));
    if (!userId) {
      setServerHydratedScope("guest");
      return;
    }
    let cancelled = false;
    setServerHydratedScope(null);
    fetch("/api/user/profile-settings", { credentials: "include", cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (cancelled) return;
        if (Array.isArray(data?.profiles) && data.profiles.length > 0) {
          setProfiles(data.profiles);
        }
        if (typeof data?.activeProfileId === "string" && data.activeProfileId) {
          setActiveId(data.activeProfileId);
        }
        setServerHydratedScope(userScope);
      })
      .catch(() => {
        if (!cancelled) setServerHydratedScope(userScope);
      });
    return () => {
      cancelled = true;
    };
  }, [userId, userScope]);

  const activeProfile = useMemo(() => {
    return profiles.find((p) => p.id === activeId) || profiles[0] || buildDefaultProfiles(userScope)[0];
  }, [profiles, activeId, userScope]);

  const isKidsMode = Boolean(activeProfile.isKids);

  useEffect(() => {
    try {
      localStorage.setItem(`familyflix:profiles:${userScope}`, JSON.stringify(profiles));
    } catch {}
  }, [profiles, userScope]);

  useEffect(() => {
    try {
      localStorage.setItem(`familyflix:active-profile-id:${userScope}`, activeProfile.id);
    } catch {}
  }, [activeProfile.id, userScope]);

  useEffect(() => {
    if (!userId || serverHydratedScope !== userScope) return;
    fetch("/api/user/profile-settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({
        profiles,
        activeProfileId: activeProfile.id,
      }),
    }).catch(() => {});
  }, [userId, userScope, serverHydratedScope, profiles, activeProfile.id]);

  function switchProfile(id: string) {
    const target = profiles.find((p) => p.id === id);
    if (target) {
      setActiveId(target.id);
    }
  }

  function createProfile(data: {
    name: string;
    isKids: boolean;
    avatarColor: string;
    avatarIcon: string;
    avatar?: string;
    avatarCover?: string;
  }) {
    if (profiles.length >= 6) {
      return activeProfile;
    }
    const newProfile: TubiProfile = {
      id: `profile-${userScope}-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
      name: data.name.trim() || (data.isKids ? "Kids" : "Profile"),
      isKids: data.isKids,
      avatarColor: data.avatarColor,
      avatarIcon: data.avatarIcon || (data.isKids ? "sparkles" : "user"),
      avatar: data.avatar || (data.isKids ? "/avatars/kids/kid-1.png" : "/avatars/adults/adult-1.png"),
      avatarCover: data.avatarCover,
      createdAt: Date.now(),
    };
    setProfiles((prev) => [...prev, newProfile]);
    setActiveId(newProfile.id);
    return newProfile;
  }

  function updateProfile(id: string, updates: Partial<TubiProfile>) {
    setProfiles((prev) =>
      prev.map((p) => (p.id === id ? { ...p, ...updates } : p))
    );
  }

  function deleteProfile(id: string) {
    if (id.endsWith("-main") || id.endsWith("-kids")) return;
    setProfiles((prev) => {
      const next = prev.filter((p) => p.id !== id);
      if (activeId === id) {
        setActiveId(next[0]?.id || `profile-${userScope}-main`);
      }
      return next;
    });
  }

  function toggleKidsMode() {
    if (isKidsMode) {
      exitKidsMode();
    } else {
      const kidsProfile = profiles.find((p) => p.isKids);
      if (kidsProfile) {
        setActiveId(kidsProfile.id);
      } else {
        const created = createProfile({
          name: "Kids",
          isKids: true,
          avatarColor: "linear-gradient(135deg, #f59e0b, #ec4899)",
          avatarIcon: "sparkles",
        });
        setActiveId(created.id);
      }
    }
  }

  function exitKidsMode() {
    const nonKid = profiles.find((p) => !p.isKids) || buildDefaultProfiles(userScope)[0];
    setActiveId(nonKid.id);
  }

  return (
    <ProfileContext.Provider
      value={{
        profiles,
        activeProfile,
        isKidsMode,
        switchProfile,
        createProfile,
        updateProfile,
        deleteProfile,
        toggleKidsMode,
        exitKidsMode,
      }}
    >
      {children}
    </ProfileContext.Provider>
  );
}

export function useProfile() {
  const context = useContext(ProfileContext);
  if (!context) {
    throw new Error("useProfile must be used within a ProfileProvider");
  }
  return context;
}
