'use client';

import React, { createContext, useContext, useEffect, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Home,
  ArrowLeftRight,
  ClipboardList,
  Wallet,
  UserCircle,
  WifiOff,
  AlertTriangle,
  ShieldCheck,
  ArrowRight,
  LogOut,
  Lock,
  Bell,
  Eye,
  EyeOff,
} from 'lucide-react';
import { apiFetch, HttpClientError, setStoredToken, useOnlineStatus } from '@/lib/api-client';
import { AppFooter } from '@/components/AppFooter';

export interface MePayload {
  user: {
    id: string;
    public_ref: string;
    display_name: string;
    phone_mask: string;
    role: string;
    kyc_status: string;
    status: string;
    risk_tier: string;
    totp_enabled: boolean;
    passkey_registered: boolean;
    withdrawal_hold_until: string | null;
  };
  balances: {
    asset: string;
    available: string;
    reserved: string;
    pending_deposits: string;
  };
  required_actions: string[];
  active_orders: Array<{
    id: string;
    order_id: string;
    state: string;
    role: string;
    quantity: string;
    deadline: string | null;
  }>;
  buyer_profile: {
    approval_status: string;
    daily_exposure_inr: string;
    max_open_orders: number;
    permitted_methods: string[];
  } | null;
  payment_methods: Array<{
    id: string;
    method_type: string;
    display_mask: string;
    verified_owner_name: string;
    version: number;
    status: string;
  }>;
  notifications: Array<{
    id: string;
    title: string;
    body: string;
    deep_link: string;
    category: string;
    read_at: string | null;
    created_at: string;
  }>;
  sessions: Array<{
    id: string;
    device_label: string;
    ip_address: string;
    is_current: boolean;
    last_seen_at: string;
  }>;
}

const BalanceVisibilityContext = createContext<{
  hideBalances: boolean;
  toggleHideBalances: () => void;
}>({
  hideBalances: false,
  toggleHideBalances: () => {},
});

export function useBalanceVisibility() {
  return useContext(BalanceVisibilityContext);
}

export function formatKycStatusLabel(status: string): string {
  switch (status) {
    case 'NOT_STARTED':
      return 'Not started';
    case 'PENDING':
      return 'Pending';
    case 'APPROVED':
      return 'Approved';
    case 'ACTION_REQUIRED':
      return 'Action required';
    case 'RESTRICTED':
      return 'Restricted';
    default:
      return status;
  }
}

export function kycBadgeClass(status: string): string {
  switch (status) {
    case 'APPROVED':
      return 'border-emerald-500/25 bg-emerald-500/10 text-emerald-300';
    case 'RESTRICTED':
      return 'border-rose-500/25 bg-rose-500/10 text-rose-300';
    case 'ACTION_REQUIRED':
    case 'PENDING':
    case 'NOT_STARTED':
    default:
      return 'border-amber-500/25 bg-amber-500/10 text-amber-300';
  }
}

const NAV_ITEMS = [
  { href: '/buy', label: 'P2P', icon: ArrowLeftRight },
  { href: '/orders', label: 'Orders', icon: ClipboardList },
  { href: '/wallet', label: 'Wallet', icon: Wallet },
  { href: '/account', label: 'Account', icon: UserCircle },
];
const ALL_NAV_ITEMS = [{ href: '/home', label: 'Home', icon: Home }, ...NAV_ITEMS];

function isNavItemActive(href: string, pathname: string): boolean {
  if (href === '/buy') {
    return pathname === '/buy' || pathname.startsWith('/buy/') || pathname === '/sell' || pathname.startsWith('/sell/');
  }
  return pathname === href || pathname.startsWith(`${href}/`);
}

export function useMemberProfile(options: { redirectToLoginOn401?: boolean } = {}) {
  const router = useRouter();
  const query = useQuery<MePayload, HttpClientError>({
    queryKey: ['member', 'me'],
    queryFn: () => apiFetch<MePayload>('/v1/auth/me'),
    retry: false,
  });

  useEffect(() => {
    if (query.error?.status === 401 && options.redirectToLoginOn401) {
      router.replace('/login');
    }
  }, [query.error, options.redirectToLoginOn401, router]);

  const nonAuthError =
    query.error && query.error.status !== 401 ? query.error.message : null;

  return {
    data: query.data ?? null,
    loading: query.isLoading,
    error: nonAuthError,
    reload: () => {
      void query.refetch();
    },
  };
}

function initialsFromName(name: string): string {
  const parts = name.trim().split(/\s+/).slice(0, 2);
  return parts.map((p) => p[0]?.toUpperCase() ?? '').join('') || 'VL';
}

function pageHeadingFromPath(pathname: string): string {
  if (pathname.startsWith('/sell/review')) return 'Review Locked Quote';
  if (pathname.startsWith('/buy')) return 'Buy USDT · P2P Market';
  if (pathname.startsWith('/sell')) return 'Sell USDT · P2P Market';
  if (pathname.startsWith('/orders/')) return 'Escrow Order Details';
  if (pathname.startsWith('/orders')) return 'Orders & Disputes';
  if (pathname.startsWith('/wallet')) return 'Custody Wallet & Ledger';
  if (pathname.startsWith('/account')) return 'Account, KYC & Bank Rails';
  if (pathname.startsWith('/bids/new')) return 'Post P2P Ad';
  return 'Overview';
}

export function MemberShell({
  children,
  meData,
  meError,
  onRetryMe,
  allowGuest = false,
}: {
  children: React.ReactNode;
  meData?: MePayload | null;
  meError?: string | null;
  onRetryMe?: () => void;
  allowGuest?: boolean;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const queryClient = useQueryClient();
  const online = useOnlineStatus();
  const [signingOut, setSigningOut] = useState(false);
  const [hideBalances, setHideBalances] = useState(false);

  const isStaleOrOffline = !online || Boolean(meError && !allowGuest);
  const activeOrders = meData?.active_orders ?? [];
  const otherActiveOrders = activeOrders.filter((o) => !pathname.startsWith(`/orders/${o.id}`));
  const primaryActive = otherActiveOrders[0] ?? activeOrders[0] ?? null;
  const actionCount = meData?.required_actions?.length ?? 0;

  async function handleSignOut() {
    setSigningOut(true);
    try {
      await apiFetch('/v1/auth/logout', { method: 'POST' });
    } finally {
      setStoredToken('member', null);
      queryClient.clear();
      router.push('/login');
    }
  }

  return (
    <BalanceVisibilityContext.Provider
      value={{
        hideBalances,
        toggleHideBalances: () => setHideBalances((v) => !v),
      }}
    >
      <div className="min-h-screen bg-brand-canvas text-brand-ink">
        {/* Minimalist Dark Desktop Sidebar (1440px) */}
        <aside className="hidden lg:fixed lg:inset-y-0 lg:left-0 lg:flex lg:w-64 lg:flex-col lg:border-r lg:border-brand-border lg:bg-[#0D1117]">
          <div className="flex h-16 items-center gap-3 border-b border-brand-border px-5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/15 font-mono text-sm font-bold text-emerald-300">
              VL
            </div>
            <div>
              <div className="text-base font-semibold tracking-tight text-slate-100">Veltro</div>
              <div className="flex items-center gap-1 text-[11px] font-medium text-brand-muted">
                <Lock className="h-3 w-3 text-emerald-400" />
                TRC-20 Escrow
              </div>
            </div>
          </div>

          <nav className="flex-1 space-y-1 px-3 py-5" aria-label="Member navigation">
            {ALL_NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const active = isNavItemActive(item.href, pathname);
              const showBadge = item.href === '/account' && actionCount > 0;
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  className={`group relative flex min-h-[44px] items-center justify-between rounded-xl px-3.5 py-2.5 text-sm font-medium transition-colors ${
                    active
                      ? 'bg-brand-elevated text-slate-100 ring-1 ring-white/[0.07]'
                      : 'text-brand-muted hover:bg-brand-surface hover:text-slate-200'
                  }`}
                >
                  {active && (
                    <span className="absolute left-0 top-2.5 bottom-2.5 w-0.5 rounded-r bg-emerald-400" />
                  )}
                  <span className="flex items-center gap-3">
                    <Icon
                      className={`h-[18px] w-[18px] transition-colors ${
                        active ? 'text-emerald-400' : 'text-slate-500 group-hover:text-slate-300'
                      }`}
                    />
                    {item.label}
                  </span>
                  {showBadge && (
                    <span className="rounded-full border border-amber-500/30 bg-amber-500/15 px-2 py-0.5 font-mono text-[11px] font-semibold text-amber-300">
                      {actionCount}
                    </span>
                  )}
                </Link>
              );
            })}
          </nav>

          <div className="space-y-3 border-t border-brand-border p-4">
            {meData ? (
              <>
                <div className="flex items-center gap-3 rounded-xl border border-brand-border bg-brand-surface p-3">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-emerald-500/30 bg-emerald-500/10 font-mono text-xs font-semibold text-emerald-300">
                    {initialsFromName(meData.user.display_name)}
                  </div>
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium text-slate-100">
                      {meData.user.display_name}
                    </div>
                    <div className="truncate font-mono text-[11px] text-brand-muted">
                      {meData.user.public_ref}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={handleSignOut}
                  disabled={signingOut}
                  className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-brand-border bg-brand-surface px-3 text-sm font-medium text-slate-300 transition hover:bg-brand-elevated hover:text-slate-100"
                >
                  <LogOut className="h-4 w-4 text-slate-400" />
                  Sign out
                </button>
              </>
            ) : (
              <div className="space-y-2">
                <Link
                  href="/login"
                  className="flex min-h-[44px] w-full items-center justify-center rounded-xl bg-emerald-500 px-3 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400"
                >
                  Sign in
                </Link>
                <Link
                  href="/ops/login"
                  className="flex min-h-[44px] w-full items-center justify-center rounded-xl border border-brand-border bg-brand-surface px-3 text-xs font-medium text-brand-muted transition hover:bg-brand-elevated hover:text-slate-200"
                >
                  Staff Console
                </Link>
              </div>
            )}
          </div>
        </aside>

        <div className="flex min-h-screen flex-col lg:pl-64">
          {/* Desktop Sticky Top Bar */}
          <header className="hidden lg:sticky lg:top-0 lg:z-30 lg:flex lg:h-16 lg:items-center lg:justify-between lg:border-b lg:border-brand-border lg:bg-[#090B0E]/90 lg:px-8 lg:backdrop-blur-md">
            <div className="flex items-center gap-3">
              <h2 className="text-sm font-semibold tracking-tight text-slate-100">
                {pageHeadingFromPath(pathname)}
              </h2>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-brand-border bg-brand-surface px-2.5 py-0.5 text-[11px] font-medium text-brand-muted">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                TRON TRC-20 · INR Direct
              </span>
            </div>

            <div className="flex items-center gap-2">
              {meData ? (
                <>
                  <button
                    type="button"
                    onClick={() => setHideBalances((v) => !v)}
                    aria-label={hideBalances ? 'Show balances' : 'Hide balances'}
                    className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-brand-border bg-brand-surface px-3 text-xs font-medium text-slate-300 transition hover:bg-brand-elevated hover:text-slate-100"
                  >
                    {hideBalances ? <Eye className="h-4 w-4" /> : <EyeOff className="h-4 w-4" />}
                    <span>{hideBalances ? 'Show' : 'Hide'}</span>
                  </button>
                  <Link
                    href="/wallet"
                    className="inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-brand-border bg-brand-surface px-3.5 text-xs font-medium text-slate-200 transition hover:border-emerald-500/40 hover:bg-brand-elevated"
                  >
                    <Wallet className="h-4 w-4 text-emerald-400" />
                    <span className="font-mono tabular-nums">
                      {hideBalances ? '••••••' : `${meData.balances.available} USDT`}
                    </span>
                  </Link>
                  <Link
                    href="/account"
                    className={`inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border px-3 text-xs font-medium transition ${kycBadgeClass(meData.user.kyc_status)}`}
                  >
                    <ShieldCheck className="h-4 w-4" />
                    Verification: {formatKycStatusLabel(meData.user.kyc_status)}
                  </Link>
                  <Link
                    href="/account#alerts"
                    aria-label="Account notifications"
                    className="relative inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl border border-brand-border bg-brand-surface text-slate-300 transition hover:bg-brand-elevated hover:text-slate-100"
                  >
                    <Bell className="h-4 w-4" />
                    {actionCount > 0 && (
                      <span className="absolute -right-1 -top-1 flex h-5 w-5 items-center justify-center rounded-full bg-amber-500 text-[10px] font-bold text-slate-950">
                        {actionCount}
                      </span>
                    )}
                  </Link>
                  <Link
                    href="/buy"
                    aria-disabled={isStaleOrOffline}
                    className={`inline-flex min-h-[44px] items-center gap-1.5 rounded-xl bg-emerald-500 px-4 text-xs font-semibold text-slate-950 transition hover:bg-emerald-400 ${
                      isStaleOrOffline ? 'pointer-events-none opacity-50' : ''
                    }`}
                  >
                    P2P Trade
                    <ArrowRight className="h-4 w-4" />
                  </Link>
                </>
              ) : meError && !allowGuest ? (
                <button
                  type="button"
                  onClick={onRetryMe}
                  className="inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 text-xs font-semibold text-rose-300"
                >
                  Balance Unavailable · Retry
                </button>
              ) : (
                <div className="flex items-center gap-2">
                  <Link
                    href="/login"
                    className="inline-flex min-h-[44px] items-center rounded-xl border border-brand-border bg-brand-surface px-4 text-xs font-medium text-slate-200 transition hover:bg-brand-elevated"
                  >
                    Sign In
                  </Link>
                  <Link
                    href="/register"
                    className="inline-flex min-h-[44px] items-center rounded-xl bg-emerald-500 px-4 text-xs font-semibold text-slate-950 transition hover:bg-emerald-400"
                  >
                    Get Started
                  </Link>
                </div>
              )}
            </div>
          </header>

          {/* Mobile Sticky Top Bar (360px) */}
          <header className="sticky top-0 z-30 flex h-14 items-center justify-between gap-2 border-b border-brand-border bg-[#090B0E]/90 px-3 backdrop-blur-md lg:hidden">
            <Link href="/home" className="flex min-h-[44px] items-center gap-2 font-semibold text-slate-100">
              <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-emerald-500/30 bg-emerald-500/15 font-mono text-xs font-bold text-emerald-300">
                VL
              </span>
              <span className="text-base tracking-tight">Veltro</span>
            </Link>
            {meData ? (
              <div className="flex items-center gap-1.5">
                <Link
                  href="/account"
                  className={`inline-flex min-h-[36px] items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-semibold ${kycBadgeClass(meData.user.kyc_status)}`}
                >
                  <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
                  <span>{formatKycStatusLabel(meData.user.kyc_status)}</span>
                </Link>
                <button
                  type="button"
                  onClick={() => setHideBalances((v) => !v)}
                  aria-label={hideBalances ? 'Show balances' : 'Hide balances'}
                  className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl border border-brand-border bg-brand-surface text-slate-200"
                >
                  {hideBalances ? <Eye className="h-4 w-4" /> : <EyeOff className="h-4 w-4" />}
                </button>
              </div>
            ) : (
              <Link
                href="/login"
                className="inline-flex min-h-[44px] items-center rounded-xl bg-emerald-500 px-3.5 text-sm font-semibold text-slate-950"
              >
                Sign in
              </Link>
            )}
          </header>

          {/* Global Offline / Stale Data Banner */}
          {!online && (
            <div
              role="alert"
              className="flex items-center gap-2.5 border-b border-amber-500/30 bg-amber-500/15 px-4 py-3 text-sm font-medium text-amber-200"
            >
              <WifiOff className="h-5 w-5 shrink-0 text-amber-400" />
              <span>
                Offline mode: Connectivity lost. Financial actions are disabled to prevent stale submissions.
              </span>
            </div>
          )}

          {meError && !allowGuest && (
            <div role="alert" className="mx-auto mt-4 w-full max-w-5xl px-4 lg:px-8">
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-rose-500/30 bg-rose-500/10 p-4 text-rose-200">
                <div className="flex items-center gap-2.5">
                  <AlertTriangle className="h-5 w-5 shrink-0 text-rose-400" />
                  <span className="text-sm font-medium">
                    Stale data warning: Unable to refresh account ({meError}). Financial actions paused; zero is never substituted.
                  </span>
                </div>
                {onRetryMe && (
                  <button
                    type="button"
                    onClick={onRetryMe}
                    className="min-h-[44px] rounded-xl bg-rose-500 px-4 text-sm font-semibold text-slate-950 transition hover:bg-rose-400"
                  >
                    Retry Sync
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Persistent One-Tap Active Order Bar */}
          {activeOrders.length > 0 && primaryActive && (
            <div className="border-b border-emerald-500/20 bg-emerald-500/[0.08] px-3 py-2.5 lg:px-8">
              <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-1 items-center gap-2.5">
                  <span className="flex h-2 w-2 shrink-0 rounded-full bg-emerald-400 animate-pulse" />
                  <div className="min-w-0">
                    <div className="text-[11px] font-semibold uppercase tracking-wider text-emerald-300">
                      Active Order{activeOrders.length > 1 ? `s (${activeOrders.length})` : ''} · {primaryActive.role}
                    </div>
                    <div className="truncate font-mono text-sm font-semibold text-slate-100 tabular-nums">
                      {primaryActive.order_id} · {primaryActive.quantity} USDT · {primaryActive.state}
                    </div>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {activeOrders.slice(1, 3).map((extra) => (
                    <Link
                      key={extra.id}
                      href={`/orders/${extra.id}`}
                      className="inline-flex min-h-[44px] items-center rounded-xl border border-emerald-500/30 bg-brand-surface px-3 font-mono text-xs font-medium text-emerald-200 transition hover:bg-brand-elevated"
                    >
                      {extra.order_id}
                    </Link>
                  ))}
                  {!pathname.startsWith(`/orders/${primaryActive.id}`) && (
                    <Link
                      href={`/orders/${primaryActive.id}`}
                      className="inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-xl bg-emerald-500 px-4 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400"
                    >
                      Open Order
                      <ArrowRight className="h-4 w-4" />
                    </Link>
                  )}
                </div>
              </div>
            </div>
          )}

          <main className="mx-auto w-full max-w-5xl flex-1 px-4 pb-12 pt-6 lg:px-8 lg:pt-8">
            {children}
          </main>

          <div className="pb-20 lg:pb-0">
            <AppFooter variant="dark" />
          </div>
        </div>

        {/* Mobile Bottom Navigation Bar (360px) */}
        <nav
          aria-label="Mobile bottom navigation"
          className="fixed inset-x-0 bottom-0 z-40 grid grid-cols-5 border-t border-brand-border bg-[#0D1117]/95 backdrop-blur-md lg:hidden"
        >
          {ALL_NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = isNavItemActive(item.href, pathname);
            const showBadge = item.href === '/account' && actionCount > 0;
            return (
              <Link
                key={item.href}
                href={item.href}
                className={`relative flex min-h-[56px] flex-col items-center justify-center gap-1 text-[11px] font-medium transition ${
                  active ? 'text-emerald-300' : 'text-slate-500 hover:text-slate-200'
                }`}
              >
                {active && (
                  <span className="absolute top-0 h-0.5 w-8 rounded-b-full bg-emerald-400" />
                )}
                <Icon className="h-5 w-5" />
                <span>{item.label}</span>
                {showBadge && (
                  <span className="absolute right-3 top-2 h-2 w-2 rounded-full bg-amber-400" />
                )}
              </Link>
            );
          })}
        </nav>
      </div>
    </BalanceVisibilityContext.Provider>
  );
}
