import { useState, useEffect, useCallback } from "react";
import { Users, Shield, Ban, KeyRound, Search, CheckCircle2, Crown, RefreshCw } from "lucide-react";
import { cn } from "@/lib/utils";

interface AdminUserSubscription {
  id: string | null;
  planSlug: string;
  tier: string;
  provider: string;
  status: string;
  priceUsd: number | null;
  paypalSubscriptionId: string | null;
  currentPeriodEnd: string | null;
  lastEventType: string | null;
}

interface AdminUserRow {
  id: string;
  name: string;
  email: string;
  role: "admin" | "moderator" | "user";
  banned: boolean;
  banReason?: string | null;
  emailVerified?: boolean;
  createdAt?: string;
  subscription?: AdminUserSubscription | null;
}

interface AdminUsersSummary {
  totalUsers: number;
  activeSubscribers: number;
  pendingSubscribers: number;
  staffCount: number;
}

function formatPlanLabel(slug: string): string {
  if (slug === "demure-one-pro") return "Demure One All-Access";
  if (slug === "familyflix-family") return "FamilyFlix Family 4K";
  if (slug === "familyflix-pro") return "FamilyFlix Ad-Free Pro";
  return slug;
}

export function UserManager() {
  const [users, setUsers] = useState<AdminUserRow[]>([]);
  const [summary, setSummary] = useState<AdminUsersSummary>({
    totalUsers: 0,
    activeSubscribers: 0,
    pendingSubscribers: 0,
    staffCount: 0,
  });
  const [isLoading, setIsLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [roleFilter, setRoleFilter] = useState<"all" | "subscribed" | "admin" | "moderator" | "user">("all");
  const [resetModalUser, setResetModalUser] = useState<{ id: string; name: string } | null>(null);
  const [newPassword, setNewPassword] = useState("");
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const loadUsers = useCallback(async () => {
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const res = await fetch("/api/admin/users", { credentials: "include", cache: "no-store" });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error || `Failed to load users (${res.status})`);
      }
      const data = (await res.json()) as { users?: AdminUserRow[]; summary?: AdminUsersSummary };
      setUsers(Array.isArray(data.users) ? data.users : []);
      if (data.summary) setSummary(data.summary);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Could not load user directory.");
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadUsers();
  }, [loadUsers]);

  const filteredUsers = users.filter((u) => {
    if (roleFilter === "subscribed") {
      if (u.subscription?.status !== "active") return false;
    } else if (roleFilter !== "all" && u.role !== roleFilter) {
      return false;
    }
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      return (
        u.name.toLowerCase().includes(q) ||
        u.email.toLowerCase().includes(q) ||
        u.role.toLowerCase().includes(q) ||
        (u.subscription?.planSlug || "").toLowerCase().includes(q) ||
        (u.subscription?.status || "").toLowerCase().includes(q)
      );
    }
    return true;
  });

  async function patchUser(id: string, payload: Record<string, unknown>, successText: string) {
    const res = await fetch(`/api/admin/users/${encodeURIComponent(id)}`, {
      method: "PATCH",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) {
      throw new Error(body.error || "Update failed");
    }
    setStatusMsg(successText);
    setTimeout(() => setStatusMsg(null), 4000);
    await loadUsers();
  }

  const handleRoleChange = async (id: string, newRole: "admin" | "moderator" | "user") => {
    try {
      await patchUser(id, { action: "role", role: newRole }, `Updated user role to ${newRole}.`);
    } catch (err) {
      alert(err instanceof Error ? err.message : "Failed to update user role.");
    }
  };

  const handleToggleBan = async (id: string, currentlyBanned: boolean) => {
    const action = currentlyBanned ? "unban" : "ban";
    try {
      await patchUser(
        id,
        { action, reason: currentlyBanned ? undefined : "Suspended by administrator." },
        currentlyBanned ? "User access restored." : "User account suspended.",
      );
    } catch (err) {
      alert(err instanceof Error ? err.message : "Failed to update user status.");
    }
  };

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resetModalUser || newPassword.length < 10) return;
    try {
      await patchUser(
        resetModalUser.id,
        { action: "password", password: newPassword },
        `Password updated for ${resetModalUser.name}.`,
      );
      setResetModalUser(null);
      setNewPassword("");
    } catch (err) {
      alert(err instanceof Error ? err.message : "Failed to reset password.");
    }
  };

  if (isLoading && users.length === 0) {
    return (
      <div className="p-8 text-center text-white/50 text-sm">
        Loading users and subscriber directory...
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* KPI Summary Cards */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <div className="rounded-2xl border border-white/10 bg-[#14171d] p-4">
          <div className="text-[11px] font-bold uppercase tracking-wider text-white/50">Total Users</div>
          <div className="mt-1 text-2xl font-black text-white">{summary.totalUsers}</div>
        </div>
        <div className="rounded-2xl border border-emerald-500/30 bg-emerald-500/10 p-4">
          <div className="text-[11px] font-bold uppercase tracking-wider text-emerald-300">Active Subscribers</div>
          <div className="mt-1 text-2xl font-black text-emerald-200">{summary.activeSubscribers}</div>
        </div>
        <div className="rounded-2xl border border-amber-500/30 bg-amber-500/10 p-4">
          <div className="text-[11px] font-bold uppercase tracking-wider text-amber-300">Pending Checkouts</div>
          <div className="mt-1 text-2xl font-black text-amber-200">{summary.pendingSubscribers}</div>
        </div>
        <div className="rounded-2xl border border-purple-500/30 bg-purple-500/10 p-4">
          <div className="text-[11px] font-bold uppercase tracking-wider text-purple-300">Staff / Admins</div>
          <div className="mt-1 text-2xl font-black text-purple-200">{summary.staffCount}</div>
        </div>
      </div>

      {/* Header & Controls */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-center gap-3 flex-1">
          <div className="relative flex-1 max-w-sm">
            <Search size={16} className="absolute left-3.5 top-2.5 text-white/40" />
            <input
              type="text"
              placeholder="Search users or subscribers..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full rounded-xl border border-white/15 bg-black/40 pl-9 pr-4 py-2 text-xs text-white placeholder-white/30 outline-none focus:border-purple-400"
            />
          </div>

          <select
            value={roleFilter}
            onChange={(e) => setRoleFilter(e.target.value as typeof roleFilter)}
            className="rounded-xl border border-white/15 bg-[#12161b] px-3 py-2 text-xs font-semibold text-white outline-none focus:border-purple-400"
          >
            <option value="all">All Accounts</option>
            <option value="subscribed">Active Subscribers</option>
            <option value="user">Standard Users</option>
            <option value="moderator">Moderators</option>
            <option value="admin">Admins</option>
          </select>

          <button
            type="button"
            onClick={() => void loadUsers()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-white/15 bg-white/5 px-3 py-2 text-xs font-semibold text-white/80 hover:bg-white/10 transition"
            title="Refresh Users"
          >
            <RefreshCw size={13} className={isLoading ? "animate-spin" : ""} />
            <span>Refresh</span>
          </button>
        </div>

        <div className="flex items-center gap-2 text-xs font-bold text-white/60">
          <Users size={14} className="text-purple-400" />
          <span>{filteredUsers.length} accounts shown</span>
        </div>
      </div>

      {errorMsg && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-300">
          {errorMsg}
        </div>
      )}

      {statusMsg && (
        <div className="flex items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-300 animate-fade-in">
          <CheckCircle2 size={14} />
          <span>{statusMsg}</span>
        </div>
      )}

      {/* User Table */}
      <div className="overflow-x-auto rounded-2xl border border-white/10 bg-[#14171d] shadow-xl">
        <table className="w-full text-left border-collapse">
          <thead>
            <tr className="border-b border-white/10 bg-white/[0.02] text-[11px] font-bold uppercase tracking-wider text-white/50">
              <th className="p-4">User / Email</th>
              <th className="p-4">Subscription Plan</th>
              <th className="p-4">Role</th>
              <th className="p-4">Status</th>
              <th className="p-4 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-white/[0.06] text-xs">
            {filteredUsers.map((u) => {
              const sub = u.subscription;
              const isSubActive = sub?.status === "active";
              return (
                <tr key={`${u.id}-${u.email}`} className="hover:bg-white/[0.02] transition">
                  <td className="p-4">
                    <div className="font-bold text-white">{u.name}</div>
                    <div className="text-[11px] text-white/50">{u.email}</div>
                    {u.createdAt && (
                      <div className="text-[10px] text-white/35 mt-0.5">
                        Joined {new Date(u.createdAt).toLocaleDateString()}
                      </div>
                    )}
                  </td>
                  <td className="p-4">
                    {sub ? (
                      <div className="space-y-1">
                        <span
                          className={cn(
                            "inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-bold",
                            isSubActive
                              ? "bg-amber-500/20 text-amber-200 border border-amber-400/30"
                              : "bg-white/10 text-white/70 border border-white/15",
                          )}
                        >
                          <Crown size={11} className={isSubActive ? "text-amber-400" : "text-white/50"} />
                          {formatPlanLabel(sub.planSlug)}
                          {sub.priceUsd ? ` ($${sub.priceUsd.toFixed(2)}/mo)` : ""}
                        </span>
                        <div className="text-[10px] text-white/45 flex items-center gap-2">
                          <span className={isSubActive ? "text-emerald-400 font-bold uppercase" : "text-amber-300 uppercase"}>
                            {sub.status}
                          </span>
                          {sub.paypalSubscriptionId && (
                            <span className="font-mono text-white/35">{sub.paypalSubscriptionId}</span>
                          )}
                        </div>
                      </div>
                    ) : (
                      <span className="text-white/40">Free (AVOD)</span>
                    )}
                  </td>
                  <td className="p-4">
                    <select
                      value={u.role || "user"}
                      onChange={(e) => void handleRoleChange(u.id, e.target.value as "admin" | "moderator" | "user")}
                      className={cn(
                        "rounded-lg border border-white/10 bg-black/50 px-2.5 py-1 text-xs font-bold outline-none focus:border-purple-400",
                        u.role === "admin" ? "text-purple-400" : u.role === "moderator" ? "text-sky-400" : "text-white/80"
                      )}
                    >
                      <option value="user">Standard User</option>
                      <option value="moderator">Moderator</option>
                      <option value="admin">Admin</option>
                    </select>
                  </td>
                  <td className="p-4">
                    {u.banned ? (
                      <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/20 px-2.5 py-0.5 text-[11px] font-bold text-rose-300">
                        <Ban size={11} />
                        Suspended
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/20 px-2.5 py-0.5 text-[11px] font-bold text-emerald-300">
                        <Shield size={11} />
                        Active
                      </span>
                    )}
                  </td>
                  <td className="p-4 text-right space-x-2">
                    <button
                      type="button"
                      onClick={() => setResetModalUser({ id: u.id, name: u.name })}
                      className="inline-flex items-center gap-1 rounded-lg bg-white/10 px-2.5 py-1 text-xs font-semibold text-white/80 hover:bg-white/20 transition"
                      title="Reset Password"
                    >
                      <KeyRound size={11} />
                      <span>Reset Password</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleToggleBan(u.id, Boolean(u.banned))}
                      className={cn(
                        "rounded-lg px-2.5 py-1 text-xs font-semibold transition",
                        u.banned
                          ? "bg-emerald-500/20 text-emerald-300 hover:bg-emerald-500/30"
                          : "bg-rose-500/20 text-rose-300 hover:bg-rose-500/30"
                      )}
                    >
                      {u.banned ? "Unban" : "Suspend"}
                    </button>
                  </td>
                </tr>
              );
            })}

            {filteredUsers.length === 0 && (
              <tr>
                <td colSpan={5} className="p-8 text-center text-white/40">
                  No users found matching the query.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* Password Reset Modal */}
      {resetModalUser && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md animate-fade-in">
          <div className="relative w-full max-w-sm rounded-3xl border border-white/20 bg-[#140f22] p-6 shadow-2xl">
            <h3 className="text-base font-bold text-white mb-1">
              Reset Password for {resetModalUser.name}
            </h3>
            <p className="text-xs text-white/50 mb-4">
              Enter a temporary password with at least 10 characters.
            </p>

            <form onSubmit={(e) => void handleResetPassword(e)} className="space-y-4">
              <input
                type="password"
                required
                minLength={10}
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="New password (10+ characters)"
                className="w-full rounded-xl border border-white/15 bg-black/50 px-3 py-2 text-xs text-white outline-none focus:border-purple-400"
              />

              <div className="flex items-center justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setResetModalUser(null)}
                  className="rounded-xl border border-white/15 px-3 py-1.5 text-xs text-white/70 hover:bg-white/10"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="rounded-xl bg-purple-600 px-4 py-1.5 text-xs font-bold text-white hover:bg-purple-500 shadow-md shadow-purple-600/30"
                >
                  Confirm Reset
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
