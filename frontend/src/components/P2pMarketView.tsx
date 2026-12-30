'use client';

import React, { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import {
  ArrowRight,
  CheckCircle2,
  Clock,
  Landmark,
  Lock,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Wallet,
  X,
} from 'lucide-react';
import { formatKycStatusLabel, MemberShell, useMemberProfile } from '@/components/MemberShell';
import { PaginationBar, type PaginationMeta } from '@/components/PaginationBar';
import { apiFetch, useOnlineStatus } from '@/lib/api-client';

interface MarketOfferItem {
  id: string;
  bid_id: string;
  merchant_id?: string;
  advertiser_ref?: string;
  advertiser_name?: string;
  rate: string;
  available_capacity: string;
  escrow_locked?: boolean;
  min_usdt?: string;
  payment_method_type: string;
  payment_window_minutes: number;
  completed_trades_30d: number;
  completion_percentage: number | null;
  is_new_buyer: boolean;
  median_payment_seconds?: number | null;
  terms?: string | null;
  matches_limits?: boolean;
  viewer_eligible?: boolean;
  ineligible_label?: string | null;
  estimated_net_inr: string | null;
  recalculated_usdt: string | null;
  estimated_buyer_fee_usdt?: string | null;
  estimated_net_receive_usdt?: string | null;
}

interface OffersResponse {
  bids: MarketOfferItem[];
  pagination?: PaginationMeta;
  fee_bps: number;
  buyer_fee_bps?: number;
}

function formatSpeed(sec?: number | null): string {
  if (!sec || sec <= 0) return 'Fast release';
  return sec < 60 ? `~${sec}s avg` : `~${Math.round(sec / 60)}m avg`;
}

function railAccentClass(rail: string): string {
  switch (rail) {
    case 'UPI':
      return 'border-l-[#0ECB81] text-[#0ECB81]';
    case 'IMPS':
      return 'border-l-cyan-400 text-cyan-300';
    case 'NEFT':
      return 'border-l-slate-400 text-slate-200';
    case 'RTGS':
      return 'border-l-amber-400 text-amber-300';
    default:
      return 'border-l-[#0ECB81] text-[#0ECB81]';
  }
}

const USDT_PRESETS = ['10', '50', '100', '500'];
const INR_PRESETS = ['1000', '5000', '10000', '25000'];

function BuyMarketInner({ showHero = false }: { showHero?: boolean }) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { data: meData, error: meError, reload: reloadMe } = useMemberProfile();
  const online = useOnlineStatus();
  const staleOrOffline = !online || Boolean(meError);

  const [inputMode, setInputMode] = useState<'usdt' | 'inr'>(
    searchParams.get('mode') === 'inr' ? 'inr' : 'usdt'
  );
  const [amountInput, setAmountInput] = useState(searchParams.get('amount') ?? '');
  const [appliedMode, setAppliedMode] = useState<'usdt' | 'inr'>(
    searchParams.get('mode') === 'inr' ? 'inr' : 'usdt'
  );
  const [appliedAmount, setAppliedAmount] = useState(searchParams.get('amount') ?? '');
  const [methodFilter, setMethodFilter] = useState<'ALL' | 'UPI' | 'IMPS' | 'NEFT' | 'RTGS'>(
    (searchParams.get('method') as 'ALL' | 'UPI' | 'IMPS' | 'NEFT' | 'RTGS') || 'ALL'
  );
  const [eligibleOnly, setEligibleOnly] = useState(searchParams.get('eligible') === 'true');
  const [page, setPage] = useState(Math.max(1, Number(searchParams.get('page') ?? 1) || 1));
  const [kycGateOpen, setKycGateOpen] = useState(false);

  useEffect(() => {
    if (pathname === '/' || pathname === '/home') return;
    const next = new URLSearchParams();
    if (appliedMode !== 'usdt') next.set('mode', appliedMode);
    if (appliedAmount) next.set('amount', appliedAmount);
    if (methodFilter !== 'ALL') next.set('method', methodFilter);
    if (eligibleOnly) next.set('eligible', 'true');
    if (page > 1) next.set('page', String(page));
    const qs = next.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  }, [appliedMode, appliedAmount, methodFilter, eligibleOnly, page, pathname, router]);

  const bidsQuery = useQuery({
    queryKey: ['market', 'sell-ads', methodFilter, appliedMode, appliedAmount, eligibleOnly, page],
    queryFn: () => {
      const qs = new URLSearchParams({
        asset: 'USDT',
        fiat: 'INR',
        page: String(page),
        limit: '10',
      });
      if (methodFilter !== 'ALL') qs.set('method', methodFilter);
      if (eligibleOnly) qs.set('eligible_only', 'true');
      if (appliedAmount.trim() !== '' && Number(appliedAmount) > 0) {
        qs.set(appliedMode === 'usdt' ? 'amount_usdt' : 'amount_inr', appliedAmount.trim());
      }
      return apiFetch<OffersResponse>(`/v1/bids?${qs.toString()}`);
    },
    placeholderData: (prev) => prev,
  });

  const isKycUnverified = Boolean(
    meData && meData.require_kyc === true && meData.user.kyc_status !== 'APPROVED'
  );
  const offers = bidsQuery.data?.bids ?? [];
  const totalOffers = bidsQuery.data?.pagination?.total ?? offers.length;
  const bestPriceOffer = page === 1 ? offers[0] ?? null : null;
  const presets = inputMode === 'usdt' ? USDT_PRESETS : INR_PRESETS;

  function applyFilterAmount(nextVal: string, nextMode = inputMode) {
    setPage(1);
    setAmountInput(nextVal);
    setAppliedMode(nextMode);
    setAppliedAmount(nextVal);
  }

  function handleBuyClick(offer: MarketOfferItem) {
    if (staleOrOffline || offer.matches_limits === false) return;
    const currentUrl = searchParams.toString() ? `${pathname}?${searchParams.toString()}` : '/buy';
    if (!meData) {
      router.push(`/login?returnTo=${encodeURIComponent(currentUrl)}`);
      return;
    }
    if (isKycUnverified) {
      setKycGateOpen(true);
      return;
    }
    const qs = new URLSearchParams({ bidId: offer.id });
    if (appliedAmount.trim() && Number(appliedAmount) > 0) {
      if (appliedMode === 'inr') {
        qs.set('mode', 'inr');
        qs.set('targetInr', appliedAmount.trim());
      } else {
        qs.set('quantity', appliedAmount.trim());
      }
    } else {
      const cap = Math.floor(Number(offer.available_capacity));
      qs.set('quantity', String(Math.max(1, Math.min(10, cap || 1))));
    }
    router.push(`/sell/review?${qs.toString()}`);
  }

  return (
    <MemberShell meData={meData} meError={meError} onRetryMe={reloadMe} allowGuest>
      <div className="space-y-6">
        {/* Exchange-Grade Hero Strip */}
        {showHero && (
          <section className="relative overflow-hidden rounded-2xl border border-[#1E2329] bg-gradient-to-b from-[#0E1318] via-[#070A0D] to-black px-6 py-7 sm:px-9 sm:py-9">
            <div className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-[#0ECB81]/60 to-transparent" />
            <div className="pointer-events-none absolute -right-28 -top-28 h-72 w-72 rounded-full bg-[#0ECB81]/[0.09] blur-3xl" />

            <div className="relative flex flex-col gap-6 lg:flex-row lg:items-center lg:justify-between">
              <div className="max-w-2xl space-y-3">
                <div className="inline-flex items-center gap-2 rounded-full border border-[#0ECB81]/25 bg-[#0ECB81]/[0.08] px-3 py-1 text-[11px] font-semibold tracking-wide text-[#0ECB81]">
                  <span className="relative flex h-2 w-2">
                    <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[#0ECB81] opacity-60" />
                    <span className="relative inline-flex h-2 w-2 rounded-full bg-[#0ECB81]" />
                  </span>
                  LIVE P2P MARKET · TRON TRC-20
                </div>

                <h1 className="text-3xl font-bold tracking-tight text-white sm:text-[2.5rem] sm:leading-[1.12]">
                  Trade <span className="text-[#0ECB81]">USDT</span> with INR directly.
                </h1>

                <p className="max-w-xl text-sm leading-relaxed text-[#9AA4B2] sm:text-[15px]">
                  Instant peer-to-peer transfers via <span className="text-[#EAECEF]">UPI, IMPS, NEFT &amp; RTGS</span>.
                  Every seller offer is backed by escrow lock — buy or sell from <strong className="text-white">1 USDT</strong> with no maximum limit.
                </p>
              </div>

              <div className="flex flex-wrap items-stretch gap-3 sm:flex-nowrap">
                {bestPriceOffer && (
                  <div className="flex min-w-[168px] flex-col justify-between rounded-xl border border-[#1E2329] bg-black/70 px-4 py-3 backdrop-blur-sm">
                    <div className="flex items-center justify-between gap-2 text-[10px] font-semibold uppercase tracking-wider text-[#848E9C]">
                      <span>Lowest Ask</span>
                      <span className="font-mono text-[#0ECB81]">{totalOffers} live</span>
                    </div>
                    <div className="mt-1 font-mono text-2xl font-bold tracking-tight text-white tabular-nums">
                      ₹{Number(bestPriceOffer.rate).toFixed(2)}
                    </div>
                    <div className="text-[11px] text-[#5E6673]">per USDT · {bestPriceOffer.payment_method_type}</div>
                  </div>
                )}

                <div className="flex flex-col justify-center gap-2">
                  <Link
                    href="/sell"
                    className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl bg-[#0ECB81] px-5 text-sm font-bold text-black transition hover:bg-[#16D98F] active:scale-[0.99]"
                  >
                    <Plus className="h-4 w-4" />
                    Post Sell Bid
                  </Link>
                  <Link
                    href="/wallet?tab=deposit"
                    className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl border border-[#1E2329] bg-[#0B0E11] px-5 text-xs font-semibold text-[#EAECEF] transition hover:border-[#0ECB81]/40 hover:text-white"
                  >
                    <Wallet className="h-3.5 w-3.5 text-[#0ECB81]" />
                    Deposit USDT
                  </Link>
                </div>
              </div>
            </div>
          </section>
        )}

        {/* Mode Switcher + Key Rules + Live Refresh */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="inline-flex rounded-xl border border-[#1E2329] bg-[#0B0E11] p-1">
            <Link
              href="/buy"
              className="inline-flex min-h-[40px] items-center rounded-lg bg-[#0ECB81] px-5 text-sm font-bold text-black transition hover:bg-[#16D98F]"
            >
              Buy USDT
            </Link>
            <Link
              href="/sell"
              className="inline-flex min-h-[40px] items-center rounded-lg px-5 text-sm font-semibold text-[#848E9C] transition hover:text-white"
            >
              Sell USDT
            </Link>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-[11px] font-medium text-[#848E9C]">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-[#1E2329] bg-[#0B0E11] px-3 py-1.5">
              <ShieldCheck className="h-3.5 w-3.5 text-[#0ECB81]" />
              Escrow protected
            </span>
            <span className="hidden items-center gap-1 rounded-full border border-[#1E2329] bg-[#0B0E11] px-3 py-1.5 sm:inline-flex">
              Min <strong className="text-white">1 USDT</strong> · No max
            </span>
            <span className="inline-flex items-center gap-1 rounded-full border border-[#1E2329] bg-[#0B0E11] px-3 py-1.5">
              Flat fee <strong className="text-[#0ECB81]">0.50%</strong>
            </span>
            <button
              type="button"
              onClick={() => void bidsQuery.refetch()}
              disabled={bidsQuery.isFetching}
              title="Refresh live rates"
              className="inline-flex min-h-[34px] items-center gap-1.5 rounded-full border border-[#1E2329] bg-[#0B0E11] px-3 text-[11px] font-semibold text-[#EAECEF] transition hover:border-[#0ECB81]/40 hover:text-[#0ECB81] disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${bidsQuery.isFetching ? 'animate-spin text-[#0ECB81]' : ''}`} />
              Refresh
            </button>
          </div>
        </div>

        {/* Institutional Filter Bar */}
        <section className="space-y-3 rounded-2xl border border-[#1E2329] bg-[#0B0E11] p-4">
          <div className="flex flex-wrap items-center gap-3">
            {/* Amount + Currency Toggle */}
            <div className="flex w-full overflow-hidden rounded-xl border border-[#1E2329] bg-[#14181D] focus-within:border-[#0ECB81]/60 sm:w-80">
              <input
                id="buy-amt"
                type="number"
                min="0"
                step="any"
                value={amountInput}
                onChange={(e) => setAmountInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') applyFilterAmount(amountInput);
                }}
                placeholder={inputMode === 'usdt' ? 'Enter USDT amount (min 1)' : 'Enter INR amount'}
                className="min-h-[42px] w-full bg-transparent px-3.5 font-mono text-sm text-white placeholder-[#5E6673] focus:outline-none"
              />
              <div className="flex items-center border-l border-[#1E2329] bg-[#0D1115] px-1">
                {(['usdt', 'inr'] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => {
                      setInputMode(mode);
                      if (amountInput) {
                        setPage(1);
                        setAppliedMode(mode);
                      }
                    }}
                    className={`rounded-md px-2 py-1 text-[10px] font-bold uppercase transition ${
                      inputMode === mode
                        ? 'bg-[#0ECB81]/20 text-[#0ECB81]'
                        : 'text-[#848E9C] hover:text-white'
                    }`}
                  >
                    {mode}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() => applyFilterAmount(amountInput)}
                className="border-l border-[#1E2329] bg-[#192028] px-4 text-xs font-semibold text-[#0ECB81] transition hover:bg-[#222B35]"
              >
                Apply
              </button>
            </div>

            {/* Payment Rail Tabs */}
            <div className="flex flex-wrap gap-1.5">
              {(['ALL', 'UPI', 'IMPS', 'NEFT', 'RTGS'] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => {
                    setPage(1);
                    setMethodFilter(m);
                  }}
                  className={`min-h-[40px] rounded-xl border px-3.5 text-xs font-semibold transition ${
                    methodFilter === m
                      ? 'border-[#0ECB81]/60 bg-[#0ECB81]/15 text-[#0ECB81]'
                      : 'border-[#1E2329] bg-[#14181D] text-[#848E9C] hover:border-[#2B3139] hover:text-white'
                  }`}
                >
                  {m === 'ALL' ? 'All Rails' : m}
                </button>
              ))}
            </div>

            <label className="ml-auto inline-flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1 text-xs font-medium text-[#848E9C] transition hover:text-white">
              <input
                type="checkbox"
                checked={eligibleOnly}
                onChange={(e) => {
                  setPage(1);
                  setEligibleOnly(e.target.checked);
                }}
                className="h-4 w-4 rounded accent-[#0ECB81]"
              />
              My rails only
            </label>
          </div>

          {/* Quick Amount Presets */}
          <div className="flex flex-wrap items-center gap-2 border-t border-[#1E2329]/80 pt-3 text-[11px]">
            <span className="font-medium text-[#5E6673]">Quick amount:</span>
            {presets.map((val) => {
              const active = appliedMode === inputMode && appliedAmount === val;
              return (
                <button
                  key={val}
                  type="button"
                  onClick={() => applyFilterAmount(active ? '' : val, inputMode)}
                  className={`rounded-lg border px-2.5 py-1 font-mono font-semibold transition ${
                    active
                      ? 'border-[#0ECB81]/50 bg-[#0ECB81]/15 text-[#0ECB81]'
                      : 'border-[#1E2329] bg-[#14181D] text-[#9AA4B2] hover:border-[#2B3139] hover:text-white'
                  }`}
                >
                  {inputMode === 'inr' ? `₹${Number(val).toLocaleString('en-IN')}` : `${val} USDT`}
                </button>
              );
            })}
            {(appliedAmount || methodFilter !== 'ALL' || eligibleOnly) && (
              <button
                type="button"
                onClick={() => {
                  setPage(1);
                  setAmountInput('');
                  setAppliedAmount('');
                  setMethodFilter('ALL');
                  setEligibleOnly(false);
                }}
                className="ml-auto inline-flex items-center gap-1 rounded-lg px-2 py-1 font-semibold text-[#848E9C] transition hover:text-white"
              >
                <RotateCcw className="h-3 w-3" />
                Clear all
              </button>
            )}
          </div>
        </section>

        {/* Live Order Book */}
        <section className="overflow-hidden rounded-2xl border border-[#1E2329] bg-[#0B0E11] shadow-elevated">
          <div className="hidden grid-cols-12 items-center border-b border-[#1E2329] bg-[#0E1216] px-5 py-3.5 text-[11px] font-semibold uppercase tracking-wider text-[#5E6673] md:grid">
            <div className="col-span-4">Advertiser</div>
            <div className="col-span-2">Price</div>
            <div className="col-span-3">Available / Order Size</div>
            <div className="col-span-1">Payment</div>
            <div className="col-span-2 text-right">Trade</div>
          </div>

          {bidsQuery.isLoading ? (
            <div className="space-y-3 p-5">
              {[0, 1, 2, 3].map((n) => (
                <div key={n} className="h-[78px] animate-pulse rounded-xl border border-[#1E2329]/50 bg-[#14181D]" />
              ))}
            </div>
          ) : bidsQuery.error ? (
            <div className="space-y-3 p-10 text-center">
              <p className="text-sm font-medium text-rose-400">{bidsQuery.error.message}</p>
              <button
                type="button"
                onClick={() => void bidsQuery.refetch()}
                className="rounded-lg bg-rose-500 px-4 py-2 text-xs font-bold text-black hover:bg-rose-400"
              >
                Retry Loading Offers
              </button>
            </div>
          ) : offers.length === 0 ? (
            <div className="space-y-3 p-14 text-center">
              <p className="text-base font-semibold text-white">No live USDT sell offers match your filters.</p>
              <p className="text-xs text-[#848E9C]">
                Clear filters or publish your own locked sell bid starting from 1 USDT.
              </p>
              <div className="flex flex-wrap justify-center gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={() => {
                    setPage(1);
                    setAmountInput('');
                    setAppliedAmount('');
                    setMethodFilter('ALL');
                    setEligibleOnly(false);
                  }}
                  className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-[#1E2329] bg-[#14181D] px-4 text-xs font-semibold text-white hover:bg-[#1E2329]"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  Reset Filters
                </button>
                <Link
                  href="/sell"
                  className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl bg-[#0ECB81] px-4 text-xs font-bold text-black hover:bg-[#16D98F]"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Post Sell Bid
                </Link>
              </div>
            </div>
          ) : (
            <div className="divide-y divide-[#1E2329]">
              {offers.map((offer, idx) => {
                const alias = offer.advertiser_name ?? offer.advertiser_ref ?? 'Seller';
                const isUnavailable = offer.matches_limits === false;
                const isBest = page === 1 && idx === 0 && !isUnavailable;

                return (
                  <div
                    key={offer.id}
                    className={`grid grid-cols-1 gap-4 px-5 py-5 transition md:grid-cols-12 md:items-center ${
                      isUnavailable
                        ? 'opacity-50'
                        : isBest
                          ? 'bg-[#0ECB81]/[0.03] hover:bg-[#0ECB81]/[0.06]'
                          : 'hover:bg-[#12171D]'
                    }`}
                  >
                    {/* Advertiser */}
                    <div className="md:col-span-4">
                      <div className="flex items-center gap-3.5">
                        <div className="relative flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-[#0ECB81]/30 bg-[#0ECB81]/[0.12] font-mono text-xs font-bold text-[#0ECB81]">
                          {alias.slice(0, 2).toUpperCase()}
                          <span className="absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-[#0B0E11] bg-[#0ECB81]" />
                        </div>
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Link
                              href={`/merchant/${encodeURIComponent(offer.merchant_id ?? alias)}`}
                              className="truncate text-sm font-semibold text-white transition hover:text-[#0ECB81]"
                            >
                              {alias}
                            </Link>
                            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[#0ECB81]" />
                            {isBest && (
                              <span className="inline-flex items-center gap-0.5 rounded-full border border-[#0ECB81]/30 bg-[#0ECB81]/15 px-2 py-0.5 text-[10px] font-bold text-[#0ECB81]">
                                <Sparkles className="h-2.5 w-2.5" />
                                Best Price
                              </span>
                            )}
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-x-2 text-[11px] text-[#848E9C]">
                            <span>
                              {offer.is_new_buyer
                                ? 'Verified merchant'
                                : `${offer.completed_trades_30d} orders · ${offer.completion_percentage}%`}
                            </span>
                            <span className="text-[#2B3139]">|</span>
                            <span className="inline-flex items-center gap-1">
                              <Clock className="h-3 w-3 text-[#5E6673]" />
                              {offer.payment_window_minutes}m · {formatSpeed(offer.median_payment_seconds)}
                            </span>
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* Price */}
                    <div className="md:col-span-2">
                      <div className="flex items-baseline gap-1">
                        <span className="text-xs font-semibold text-[#848E9C]">₹</span>
                        <span className="font-mono text-[1.4rem] font-bold tracking-tight text-white tabular-nums">
                          {Number(offer.rate).toFixed(2)}
                        </span>
                      </div>
                      <div className="text-[11px] text-[#5E6673]">per 1 USDT</div>
                    </div>

                    {/* Available & Order Size */}
                    <div className="space-y-1 text-xs md:col-span-3">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[#848E9C]">Available</span>
                        <span className="font-mono text-sm font-semibold text-white tabular-nums">
                          {offer.available_capacity} USDT
                        </span>
                        {offer.escrow_locked && (
                          <span className="inline-flex items-center gap-0.5 rounded-md border border-[#0ECB81]/25 bg-[#0ECB81]/10 px-1.5 py-0.5 text-[10px] font-semibold text-[#0ECB81]">
                            <Lock className="h-2.5 w-2.5" />
                            Locked
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-[#848E9C]">
                        Order size: <span className="text-[#EAECEF]">Min 1 USDT</span> · No max limit
                      </div>
                      {offer.estimated_net_inr && offer.estimated_net_receive_usdt && (
                        <div className="font-mono text-[11px] font-medium text-[#0ECB81]">
                          Pay ₹{offer.estimated_net_inr} → Net {offer.estimated_net_receive_usdt} USDT
                          <span className="text-[#5E6673]"> (0.50% fee)</span>
                        </div>
                      )}
                    </div>

                    {/* Payment Rail */}
                    <div className="md:col-span-1">
                      <span
                        className={`inline-flex items-center rounded-md border border-[#1E2329] border-l-2 bg-[#14181D] px-2.5 py-1 text-[11px] font-semibold ${railAccentClass(offer.payment_method_type)}`}
                      >
                        {offer.payment_method_type}
                      </span>
                    </div>

                    {/* Action CTA */}
                    <div className="md:col-span-2 md:text-right">
                      <button
                        type="button"
                        disabled={staleOrOffline || isUnavailable}
                        onClick={() => handleBuyClick(offer)}
                        className="inline-flex min-h-[42px] w-full items-center justify-center gap-1.5 rounded-xl bg-[#0ECB81] px-5 text-sm font-bold text-black transition hover:bg-[#16D98F] active:scale-[0.98] disabled:cursor-not-allowed disabled:bg-[#1E2329] disabled:text-[#5E6673] md:w-auto"
                      >
                        {isUnavailable ? (
                          offer.ineligible_label ?? 'Unavailable'
                        ) : (
                          <>
                            Buy USDT
                            <ArrowRight className="h-3.5 w-3.5" />
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          <PaginationBar
            pagination={bidsQuery.data?.pagination}
            onPageChange={setPage}
            isFetching={bidsQuery.isFetching}
            itemLabel="offers"
          />
        </section>

        {/* Clean 3-Step Trust Bar */}
        <section className="grid gap-3 md:grid-cols-3">
          {[
            {
              step: '01',
              icon: Lock,
              title: 'Escrow-Locked Offers',
              desc: 'Every seller bid locks USDT upfront before appearing live. 0.50% flat fee on buy & sell.',
            },
            {
              step: '02',
              icon: Landmark,
              title: 'Direct Bank / UPI Transfer',
              desc: 'Pay exact INR directly to the seller’s UPI ID or Account + IFSC and submit your UTR.',
            },
            {
              step: '03',
              icon: ShieldCheck,
              title: 'Seller Confirms & Unlocks',
              desc: 'USDT stays protected in escrow until payment is verified, then unlocks straight to your wallet.',
            },
          ].map((item) => {
            const Icon = item.icon;
            return (
              <div
                key={item.step}
                className="flex items-start gap-3.5 rounded-xl border border-[#1E2329] bg-[#0B0E11] px-4 py-3.5"
              >
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-[#0ECB81]/25 bg-[#0ECB81]/10 text-[#0ECB81]">
                  <Icon className="h-4 w-4" />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-[10px] font-bold text-[#0ECB81]">{item.step}</span>
                    <h2 className="text-sm font-semibold text-white">{item.title}</h2>
                  </div>
                  <p className="mt-1 text-xs leading-relaxed text-[#848E9C]">{item.desc}</p>
                </div>
              </div>
            );
          })}
        </section>
      </div>

      {kycGateOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-md space-y-4 rounded-2xl border border-[#1E2329] bg-[#0B0E11] p-6">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-white">
                <ShieldAlert className="h-5 w-5 text-amber-400" />
                <h2 className="text-base font-bold">Verify Identity First</h2>
              </div>
              <button
                type="button"
                onClick={() => setKycGateOpen(false)}
                aria-label="Close"
                className="text-[#848E9C] hover:text-white"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <p className="text-sm text-[#848E9C]">
              Your status is{' '}
              <strong className="text-white">
                {meData ? formatKycStatusLabel(meData.user.kyc_status) : 'Unverified'}
              </strong>
              . Complete KYC and add a payment method before buying USDT.
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setKycGateOpen(false)}
                className="min-h-[44px] flex-1 rounded-lg border border-[#1E2329] bg-[#14181D] text-xs font-semibold text-white"
              >
                Cancel
              </button>
              <Link
                href="/account"
                className="flex min-h-[44px] flex-1 items-center justify-center rounded-lg bg-[#0ECB81] text-xs font-bold text-black"
              >
                Verify Account
              </Link>
            </div>
          </div>
        </div>
      )}
    </MemberShell>
  );
}

export function P2pMarketView({ showHero = false }: { activeTab?: 'buy' | 'sell'; showHero?: boolean }) {
  return (
    <Suspense fallback={<div className="p-10 text-center text-sm text-[#848E9C]">Loading P2P marketplace...</div>}>
      <BuyMarketInner showHero={showHero} />
    </Suspense>
  );
}
