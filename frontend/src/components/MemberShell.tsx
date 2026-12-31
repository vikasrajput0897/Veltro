'use client';

import React, { createContext, useContext, useEffect, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeftRight,
  ClipboardList,
  Wallet,
  UserCircle,
  WifiOff,
  AlertTriangle,
  ShieldCheck,
  ArrowRight,
  LogOut,
  Eye,
  EyeOff,
  PlusCircle,
} from 'lucide-react';
import { apiFetch, HttpClientError, setStoredToken, useOnlineStatus } from '@/lib/api-client';
import { AppFooter } from '@/components/AppFooter';

export interface MePayload {
  require_kyc?: boolean;
  user: {
    id: string;
    public_ref: string;
    display_name: string;
    public_alias?: string;
    phone_mask: string;
    role: string;
    kyc_status: string;
    pending_kyc_ref?: string | null;
    pending_bank_ref?: string | null;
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
    user_agent?: string;
    ip_address: string;
    is_current: boolean;
    created_at?: string;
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
      return 'Unverified';
    case 'PENDING':
      return 'Pending';
    case 'APPROVED':
      return 'Verified';
    case 'ACTION_REQUIRED':
      return 'Action needed';
    case 'RESTRICTED':
      return 'Restricted';
    default:
      return status;
  }
}

export function kycBadgeClass(status: string): string {
  switch (status) {
    case 'APPROVED':
      return 'border-emerald-500/30 bg-emerald-500/10 text-[#0ECB81]';
    case 'RESTRICTED':
      return 'border-rose-500/30 bg-rose-500/10 text-rose-400';
    default:
      return 'border-amber-500/30 bg-amber-500/10 text-amber-300';
  }
}

// Simplified Binance P2P navigation (5 clean items!)
const NAV_ITEMS = [
  { href: '/buy', label: 'Buy USDT', icon: ArrowLeftRight },
  { href: '/sell', label: 'Sell USDT', icon: PlusCircle },
  { href: '/orders', label: 'Orders', icon: ClipboardList },
  { href: '/wallet', label: 'Wallet', icon: Wallet },
  { href: '/account', label: 'Account', icon: UserCircle },
];

function isNavItemActive(href: string, pathname: string): boolean {
  if (href === '/buy') {
    return pathname === '/' || pathname === '/buy' || pathname.startsWith('/buy/') || pathname.startsWith('/sell/review');
  }
  if (href === '/sell') {
    return pathname === '/sell' || pathname.startsWith('/bids') || pathname.startsWith('/desk');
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
      <div className="flex min-h-screen flex-col bg-black text-[#EAECEF]">
        {/* Binance P2P Style Clean Black Top Navigation Bar */}
        <header className="sticky top-0 z-40 border-b border-[#1E2329] bg-black/95 backdrop-blur-md">
          <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-4 px-4 lg:px-6">
            <div className="flex items-center gap-6">
              <Link href="/buy" className="flex min-h-[44px] items-center gap-2.5">
                <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-[#0ECB81] font-mono text-xs font-black text-black">
                  VL
                </span>
                <div className="leading-none">
                  <div className="text-base font-bold tracking-tight text-white">Veltro</div>
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-[#0ECB81]">
                    P2P
                  </div>
                </div>
              </Link>

              <nav className="hidden items-center gap-1 md:flex" aria-label="Main navigation">
                {NAV_ITEMS.map((item) => {
                  const active = isNavItemActive(item.href, pathname);
                  const showBadge = item.href === '/account' && actionCount > 0;
                  return (
                    <Link
                      key={item.href}
                      href={item.href}
                      className={`relative inline-flex min-h-[40px] items-center gap-1.5 rounded-lg px-3.5 text-sm font-medium transition ${
                        active
                          ? 'bg-[#14181D] text-[#0ECB81]'
                          : 'text-[#848E9C] hover:bg-[#0B0E11] hover:text-white'
                      }`}
                    >
                      <span>{item.label}</span>
                      {showBadge && (
                        <span className="h-2 w-2 rounded-full bg-amber-400" />
                      )}
                    </Link>
                  );
                })}
              </nav>
            </div>

            <div className="flex items-center gap-2">
              {meData ? (
                <>
                  <button
                    type="button"
                    onClick={() => setHideBalances((v) => !v)}
                    aria-label={hideBalances ? 'Show balances' : 'Hide balances'}
                    className="hidden sm:inline-flex min-h-[38px] min-w-[38px] items-center justify-center rounded-lg border border-[#1E2329] bg-[#0B0E11] text-[#848E9C] hover:text-white"
                  >
                    {hideBalances ? <Eye className="h-4 w-4" /> : <EyeOff className="h-4 w-4" />}
                  </button>
                  <Link
                    href="/wallet"
                    className="hidden sm:inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-[#1E2329] bg-[#0B0E11] px-3 font-mono text-xs font-semibold text-white transition hover:border-[#0ECB81]/50"
                  >
                    <Wallet className="h-3.5 w-3.5 text-[#0ECB81]" />
                    <span className="tabular-nums">
                      {hideBalances ? '••••••' : `${meData.balances.available} USDT`}
                    </span>
                  </Link>
                  {meData.require_kyc !== false && (
                    <Link
                      href="/account"
                      className={`hidden lg:inline-flex min-h-[38px] items-center gap-1 rounded-lg border px-2.5 text-xs font-medium ${kycBadgeClass(meData.user.kyc_status)}`}
                    >
                      <ShieldCheck className="h-3.5 w-3.5" />
                      {formatKycStatusLabel(meData.user.kyc_status)}
                    </Link>
                  )}
                  <button
                    type="button"
                    onClick={handleSignOut}
                    disabled={signingOut}
                    title="Sign out"
                    className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-[#1E2329] bg-[#0B0E11] px-3 text-xs font-medium text-[#848E9C] transition hover:border-rose-500/40 hover:text-rose-300"
                  >
                    <LogOut className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">Sign out</span>
                  </button>
                </>
              ) : (
                <div className="flex items-center gap-2">
                  <Link
                    href="/login"
                    className="inline-flex min-h-[38px] items-center rounded-lg border border-[#1E2329] bg-[#0B0E11] px-3.5 text-xs font-medium text-white hover:bg-[#14181D]"
                  >
                    Sign In
                  </Link>
                  <Link
                    href="/register"
                    className="inline-flex min-h-[38px] items-center rounded-lg bg-[#0ECB81] px-4 text-xs font-bold text-black hover:bg-[#16D98F]"
                  >
                    Register
                  </Link>
                </div>
              )}
            </div>
          </div>
        </header>

        {/* Offline / Sync Error Banners */}
        {!online && (
          <div role="alert" className="flex items-center justify-center gap-2 border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs font-medium text-amber-200">
            <WifiOff className="h-4 w-4 text-amber-400" />
            Offline mode — financial actions are paused until reconnected.
          </div>
        )}
        {meError && !allowGuest && (
          <div role="alert" className="mx-auto mt-4 w-full max-w-6xl px-4 lg:px-6">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-xs text-rose-200">
              <span className="flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 text-rose-400" />
                Account sync error: {meError}
              </span>
              {onRetryMe && (
                <button type="button" onClick={onRetryMe} className="rounded-lg bg-rose-500 px-3 py-1.5 font-semibold text-black">
                  Retry
                </button>
              )}
            </div>
          </div>
        )}

        {/* Active Escrow Order Bar (hide when already viewing the sole active order) */}
        {activeOrders.length > 0 && primaryActive && !(activeOrders.length === 1 && pathname.startsWith(`/orders/${primaryActive.id}`)) && (
          <div className="border-b border-[#0ECB81]/25 bg-[#0ECB81]/[0.07] px-4 py-2">
            <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2">
                <span className="h-2 w-2 rounded-full bg-[#0ECB81] animate-pulse" />
                <span className="font-semibold text-[#0ECB81]">Active Order ({activeOrders.length})</span>
                <span className="font-mono text-white">
                  {primaryActive.order_id} · {primaryActive.quantity} USDT · {primaryActive.state}
                </span>
              </div>
              {!pathname.startsWith(`/orders/${primaryActive.id}`) && (
                <Link
                  href={`/orders/${primaryActive.id}`}
                  className="inline-flex items-center gap-1 rounded-lg bg-[#0ECB81] px-3 py-1.5 font-bold text-black hover:bg-[#16D98F]"
                >
                  Open Order
                  <ArrowRight className="h-3.5 w-3.5" />
                </Link>
              )}
            </div>
          </div>
        )}

        {/* Main Content */}
        <main className="mx-auto w-full max-w-6xl flex-1 px-4 pb-24 pt-6 lg:px-6 lg:pb-12">
          {children}
        </main>

        <div className="pb-16 md:pb-0">
          <AppFooter variant="dark" />
        </div>

        {/* Mobile Bottom Navigation */}
        <nav
          aria-label="Mobile bottom navigation"
          className="fixed inset-x-0 bottom-0 z-40 grid grid-cols-5 border-t border-[#1E2329] bg-[#0B0E11]/95 backdrop-blur-md md:hidden"
        >
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = isNavItemActive(item.href, pathname);
            return (
              <Link
                key={item.href}
                href={item.href}
                className={`relative flex min-h-[58px] flex-col items-center justify-center gap-1 text-[10px] font-medium transition ${
                  active ? 'text-[#0ECB81]' : 'text-[#848E9C] hover:text-white'
                }`}
              >
                {active && <span className="absolute top-0 h-0.5 w-8 rounded-b bg-[#0ECB81]" />}
                <Icon className="h-5 w-5" />
                <span>{item.label}</span>
              </Link>
            );
          })}
        </nav>
      </div>
    </BalanceVisibilityContext.Provider>
  );
}
