'use client';

import React, { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight, CheckCircle2, Clock, ShieldAlert, Sparkles, X } from 'lucide-react';
import { formatKycStatusLabel, MemberShell, useMemberProfile } from '@/components/MemberShell';
import { apiFetch, useOnlineStatus } from '@/lib/api-client';

interface BidItem {
  id: string;
  bid_id: string;
  version: number;
  buyer_ref: string;
  buyer_name: string;
  rate: string;
  available_capacity: string;
  min_inr: string;
  max_inr: string;
  payment_method_type: string;
  payment_window_minutes: number;
  completed_trades_30d: number;
  completion_percentage: number | null;
  is_new_buyer: boolean;
  viewer_eligible?: boolean;
  ineligible_reason?: string | null;
  estimated_net_inr: string | null;
  recalculated_usdt: string | null;
}

interface BidsResponse {
  bids: BidItem[];
  next_cursor: string | null;
  fee_bps: number;
  withholding_bps: number;
}

export default function SellPage() {
  const router = useRouter();
  const { data: meData, error: meError, reload: reloadMe } = useMemberProfile();
  const online = useOnlineStatus();
  const staleOrOffline = !online || Boolean(meError);

  const [inputMode, setInputMode] = useState<'usdt' | 'inr'>('usdt');
  const [amountInput, setAmountInput] = useState('100');
  const [appliedAmount, setAppliedAmount] = useState('100');
  const [appliedMode, setAppliedMode] = useState<'usdt' | 'inr'>('usdt');
  const [methodFilter, setMethodFilter] = useState<'ALL' | 'UPI' | 'IMPS' | 'BANK_TRANSFER'>('ALL');
  const [eligibleOnly, setEligibleOnly] = useState(false);
  const [kycGateOpen, setKycGateOpen] = useState(false);

  const bidsQuery = useQuery({
    queryKey: ['market', 'bids', methodFilter, appliedMode, appliedAmount, eligibleOnly],
    queryFn: () => {
      const qs = new URLSearchParams({ asset: 'USDT', fiat: 'INR', side: 'buy' });
      if (methodFilter !== 'ALL') qs.set('method', methodFilter);
      if (eligibleOnly) qs.set('eligible_only', 'true');
      if (appliedAmount.trim() !== '' && Number(appliedAmount) > 0) {
        qs.set(appliedMode === 'usdt' ? 'amount_usdt' : 'amount_inr', appliedAmount.trim());
      }
      return apiFetch<BidsResponse>(`/v1/bids?${qs.toString()}`);
    },
  });

  const isKycUnverified = Boolean(meData && meData.user.kyc_status !== 'APPROVED');

  function handleSellClick(bid: BidItem) {
    if (staleOrOffline) return;
    if (!meData) {
      router.push('/login');
      return;
    }
    if (isKycUnverified) {
      setKycGateOpen(true);
      return;
    }
    const effectiveQty = bid.recalculated_usdt ?? (appliedAmount || '100');
    router.push(`/sell/review?bidId=${encodeURIComponent(bid.id)}&quantity=${encodeURIComponent(effectiveQty)}`);
  }

  return (
    <MemberShell meData={meData} meError={meError} onRetryMe={reloadMe} allowGuest>
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-slate-50">
              Sell USDT for INR
            </h1>
            <p className="mt-0.5 text-sm text-brand-muted">
              Ranked by highest net INR payout, then 30-day completion rate.
            </p>
          </div>
          {meData?.buyer_profile?.approval_status === 'APPROVED' && (
            <Link
              href="/bids/new"
              className="inline-flex min-h-[44px] items-center rounded-xl border border-brand-border bg-brand-surface px-4 text-sm font-medium text-slate-200 transition hover:bg-brand-elevated"
            >
              Post Buyer Bid
            </Link>
          )}
        </div>

        {isKycUnverified && meData && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-amber-500/25 bg-amber-500/[0.08] p-4 text-sm text-amber-200">
            <div className="flex items-center gap-2.5">
              <ShieldAlert className="h-5 w-5 shrink-0 text-amber-400" />
              <span>
                Verification status: <strong className="text-amber-100">{formatKycStatusLabel(meData.user.kyc_status)}</strong>. Browse bids now; identity approval is required before locking USDT.
              </span>
            </div>
            <Link
              href="/account"
              className="inline-flex min-h-[44px] items-center rounded-xl bg-amber-500 px-4 text-xs font-semibold text-slate-950 transition hover:bg-amber-400"
            >
              Complete KYC
            </Link>
          </div>
        )}

        <section className="space-y-4 rounded-2xl border border-brand-border bg-brand-surface p-5">
          <div className="grid gap-4 lg:grid-cols-12 lg:items-end">
            <div className="lg:col-span-4">
              <div className="flex items-center justify-between">
                <label htmlFor="sell-amount" className="text-xs font-medium uppercase tracking-wider text-brand-muted">
                  Amount ({inputMode.toUpperCase()})
                </label>
                <div className="inline-flex rounded-xl border border-brand-border bg-brand-canvas p-0.5 text-xs">
                  <button
                    type="button"
                    onClick={() => setInputMode('usdt')}
                    className={`min-h-[44px] rounded-lg px-3.5 font-medium transition ${
                      inputMode === 'usdt' ? 'bg-brand-elevated text-emerald-300 ring-1 ring-emerald-500/30' : 'text-brand-muted hover:text-slate-200'
                    }`}
                  >
                    USDT
                  </button>
                  <button
                    type="button"
                    onClick={() => setInputMode('inr')}
                    className={`min-h-[44px] rounded-lg px-3.5 font-medium transition ${
                      inputMode === 'inr' ? 'bg-brand-elevated text-emerald-300 ring-1 ring-emerald-500/30' : 'text-brand-muted hover:text-slate-200'
                    }`}
                  >
                    INR
                  </button>
                </div>
              </div>
              <input
                id="sell-amount"
                type="number"
                step={inputMode === 'usdt' ? '0.01' : '1'}
                min="0"
                value={amountInput}
                onChange={(e) => setAmountInput(e.target.value)}
                placeholder={inputMode === 'usdt' ? '100' : '9000'}
                className="mt-1.5 min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-3 font-mono text-base text-slate-100 placeholder-slate-500 tabular-nums focus:border-emerald-500"
              />
            </div>

            <div className="lg:col-span-6">
              <div className="text-xs font-medium uppercase tracking-wider text-brand-muted">Payment Rail</div>
              <div className="mt-1.5 grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                {(
                  [
                    { id: 'ALL', label: 'All' },
                    { id: 'UPI', label: 'UPI' },
                    { id: 'IMPS', label: 'IMPS' },
                    { id: 'BANK_TRANSFER', label: 'Bank Transfer' },
                  ] as const
                ).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => setMethodFilter(m.id)}
                    className={`min-h-[44px] rounded-xl border px-2 text-xs font-medium transition ${
                      methodFilter === m.id
                        ? 'border-emerald-500/30 bg-emerald-500/15 text-emerald-300'
                        : 'border-brand-border bg-brand-elevated text-slate-300 hover:bg-[#1F2735]'
                    }`}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="lg:col-span-2">
              <button
                type="button"
                onClick={() => {
                  setAppliedMode(inputMode);
                  setAppliedAmount(amountInput);
                }}
                className="min-h-[44px] w-full rounded-xl bg-emerald-500 px-4 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400"
              >
                Match
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-brand-border pt-3">
            <label className="inline-flex min-h-[44px] cursor-pointer items-center gap-2.5 text-sm text-slate-300">
              <input
                type="checkbox"
                checked={eligibleOnly}
                onChange={(e) => setEligibleOnly(e.target.checked)}
                className="h-5 w-5 rounded border-brand-border bg-brand-elevated accent-emerald-500"
              />
              <span>Only show bids eligible for my verified rails &amp; balance</span>
            </label>

            {bidsQuery.data && (
              <div className="text-xs font-medium text-brand-muted tabular-nums">
                Seller fee: {(bidsQuery.data.fee_bps / 100).toFixed(2)}% · Withholding:{' '}
                {(bidsQuery.data.withholding_bps / 100).toFixed(2)}%
                {appliedMode === 'inr' &&
                  ' · INR input floors token quantity to 0.01 USDT and recalculates total.'}
              </div>
            )}
          </div>
        </section>

        {bidsQuery.isLoading ? (
          <div className="space-y-3">
            <div className="h-32 animate-pulse rounded-2xl bg-brand-surface" />
            <div className="h-32 animate-pulse rounded-2xl bg-brand-surface" />
          </div>
        ) : bidsQuery.error ? (
          <div className="rounded-2xl border border-rose-500/30 bg-rose-500/10 p-5 text-rose-300">
            <p className="text-sm font-medium">{bidsQuery.error.message}</p>
            <button
              type="button"
              onClick={() => void bidsQuery.refetch()}
              className="mt-3 min-h-[44px] rounded-xl bg-rose-500 px-4 text-sm font-semibold text-slate-950"
            >
              Retry
            </button>
          </div>
        ) : !bidsQuery.data || bidsQuery.data.bids.length === 0 ? (
          <div className="rounded-2xl border border-brand-border bg-brand-surface p-8 text-center text-brand-muted">
            No live buyer bids matched your filter and amount limits.
          </div>
        ) : (
          <div className="space-y-3">
            {bidsQuery.data.bids.map((b) => (
              <article
                key={b.id}
                className="rounded-2xl border border-brand-border bg-brand-surface p-5 transition hover:border-[#2A3548]"
              >
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div className="space-y-2.5">
                    <div className="flex flex-wrap items-center gap-2.5">
                      <span className="flex h-9 w-9 items-center justify-center rounded-full border border-brand-border bg-brand-elevated font-mono text-xs font-semibold text-slate-200">
                        {b.buyer_name.slice(0, 2).toUpperCase()}
                      </span>
                      <h2 className="text-base font-semibold text-slate-100">{b.buyer_name}</h2>
                      <span className="rounded-full border border-brand-border bg-brand-elevated px-2.5 py-0.5 font-mono text-xs text-brand-muted">
                        {b.buyer_ref}
                      </span>
                      {b.is_new_buyer ? (
                        <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/25 bg-amber-500/10 px-2.5 py-0.5 text-xs font-medium text-amber-300">
                          <Sparkles className="h-3 w-3" />
                          New Buyer
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-0.5 text-xs font-medium text-emerald-300 tabular-nums">
                          <CheckCircle2 className="h-3 w-3" />
                          {b.completed_trades_30d} trades · {b.completion_percentage}% (30d)
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-x-5 gap-y-1 text-sm text-brand-muted">
                      <span>
                        Available:{' '}
                        <strong className="font-mono tabular-nums text-slate-200">
                          {b.available_capacity} USDT
                        </strong>
                      </span>
                      <span>
                        Limits:{' '}
                        <strong className="font-mono tabular-nums text-slate-200">
                          ₹{b.min_inr} – ₹{b.max_inr}
                        </strong>
                      </span>
                      <span className="inline-flex items-center gap-1 tabular-nums">
                        <Clock className="h-3.5 w-3.5 text-slate-500" />
                        {b.payment_window_minutes} min window
                      </span>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-4">
                    <div className="text-right">
                      <div className="text-xs font-medium uppercase tracking-wider text-brand-muted">
                        Fixed Rate ({b.payment_method_type})
                      </div>
                      <div className="font-mono text-2xl font-semibold text-slate-50 tabular-nums">
                        ₹{Number(b.rate).toFixed(2)}
                      </div>
                      {b.estimated_net_inr && (
                        <div className="text-xs font-medium text-emerald-400 tabular-nums">
                          Receive ₹{b.estimated_net_inr} ({b.recalculated_usdt} USDT)
                        </div>
                      )}
                    </div>

                    <button
                      type="button"
                      disabled={staleOrOffline}
                      onClick={() => handleSellClick(b)}
                      className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl bg-emerald-500 px-5 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400 disabled:opacity-50"
                    >
                      {!meData ? 'Sign in to Sell' : 'Sell USDT'}
                      <ArrowRight className="h-4 w-4" />
                    </button>
                  </div>
                </div>
              </article>
            ))}
          </div>
        )}
      </div>

      {/* Non-blocking KYC Gate Modal */}
      {kycGateOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-labelledby="kyc-gate-title"
        >
          <div className="w-full max-w-md space-y-4 rounded-2xl border border-brand-border bg-brand-surface p-6 shadow-elevated">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5 text-slate-100">
                <ShieldAlert className="h-6 w-6 text-amber-400" />
                <h2 id="kyc-gate-title" className="text-lg font-semibold">
                  Identity Verification Required
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setKycGateOpen(false)}
                aria-label="Close verification prompt"
                className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl text-brand-muted hover:bg-brand-elevated hover:text-slate-100"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <p className="text-sm text-brand-muted">
              Your verification status is{' '}
              <strong className="text-slate-100">
                {meData ? formatKycStatusLabel(meData.user.kyc_status) : 'Pending'}
              </strong>
              . Complete identity review and verify your bank account before locking USDT in escrow.
            </p>
            <div className="flex flex-wrap gap-3 pt-1">
              <button
                type="button"
                onClick={() => setKycGateOpen(false)}
                className="min-h-[44px] flex-1 rounded-xl border border-brand-border bg-brand-elevated px-4 text-sm font-medium text-slate-200 hover:bg-[#1F2735]"
              >
                Keep Browsing
              </button>
              <Link
                href="/account"
                className="inline-flex min-h-[44px] flex-1 items-center justify-center rounded-xl bg-emerald-500 px-4 text-sm font-semibold text-slate-950 hover:bg-emerald-400"
              >
                Verify Identity Now
              </Link>
            </div>
          </div>
        </div>
      )}
    </MemberShell>
  );
}
