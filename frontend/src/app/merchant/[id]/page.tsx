'use client';

import React, { useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Ban, CheckCircle2, Clock, ShieldCheck, Sparkles } from 'lucide-react';
import { MemberShell, useMemberProfile } from '@/components/MemberShell';
import { apiFetch } from '@/lib/api-client';

interface MerchantProfileResponse {
  merchant: {
    id: string;
    public_ref: string;
    alias: string;
    verification_scope: string;
    kyc_verified: boolean;
    is_approved_buyer: boolean;
    join_month: string;
    completed_trades_30d: number;
    outcomes_30d: number;
    completion_percentage: number | null;
    is_new_buyer: boolean;
    median_payment_seconds: number | null;
    active_bids: Array<{
      id: string;
      bid_id: string;
      side: 'BUY' | 'SELL';
      rate: string;
      available_capacity: string;
      min_inr: string;
      max_inr: string;
      payment_method_type: string;
      payment_window_minutes: number;
      available_now: boolean;
    }>;
  };
}

function formatPaySpeed(sec: number | null): string {
  if (!sec || sec <= 0) return 'No speed history yet';
  return sec < 60 ? `~${sec}s median` : `~${Math.round(sec / 60)}m median`;
}

export default function MerchantProfilePage() {
  const params = useParams<{ id: string }>();
  const queryClient = useQueryClient();
  const { data: meData, error: meError, reload: reloadMe } = useMemberProfile();
  const [notice, setNotice] = useState<string | null>(null);

  const merchantQuery = useQuery({
    queryKey: ['merchant', params.id],
    queryFn: () => apiFetch<MerchantProfileResponse>(`/v1/merchants/${encodeURIComponent(params.id)}`),
  });

  const blockMutation = useMutation({
    mutationFn: (blockedId: string) =>
      apiFetch('/v1/blocks', { method: 'POST', body: JSON.stringify({ blocked_id: blockedId }) }),
    onSuccess: () => {
      setNotice('Merchant blocked. Their offers will no longer appear in your marketplace.');
      void queryClient.invalidateQueries({ queryKey: ['market', 'bids'] });
    },
  });

  const m = merchantQuery.data?.merchant;

  return (
    <MemberShell meData={meData} meError={meError} onRetryMe={reloadMe} allowGuest>
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Link
            href="/sell"
            className="inline-flex min-h-[44px] items-center rounded-xl border border-brand-border bg-brand-surface px-4 text-sm font-medium text-slate-200 hover:bg-brand-elevated"
          >
            ← Back to Offers
          </Link>
          {meData && m && m.id !== meData.user.id && (
            <button
              type="button"
              disabled={blockMutation.isPending}
              onClick={() => blockMutation.mutate(m.id)}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 text-xs font-semibold text-rose-300 hover:bg-rose-500/20"
            >
              <Ban className="h-4 w-4" />
              Block Counterparty
            </button>
          )}
        </div>

        {notice && (
          <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3.5 text-sm text-amber-200">
            {notice}
          </div>
        )}

        {merchantQuery.isLoading ? (
          <div className="h-48 animate-pulse rounded-2xl bg-brand-surface" />
        ) : merchantQuery.error || !m ? (
          <div className="rounded-2xl border border-rose-500/30 bg-rose-500/10 p-5 text-rose-300">
            {merchantQuery.error instanceof Error ? merchantQuery.error.message : 'Merchant not found'}
          </div>
        ) : (
          <>
            <section className="space-y-4 rounded-2xl border border-brand-border bg-brand-surface p-6">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="flex items-center gap-3">
                  <div className="flex h-12 w-12 items-center justify-center rounded-full border border-emerald-500/30 bg-emerald-500/10 font-mono text-base font-bold text-emerald-300">
                    {m.alias.slice(0, 2).toUpperCase()}
                  </div>
                  <div>
                    <h1 className="text-2xl font-semibold text-slate-50">{m.alias}</h1>
                    <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-brand-muted">
                      <span className="font-mono">{m.public_ref}</span>
                      <span>· Joined {m.join_month}</span>
                      <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 text-emerald-300">
                        <ShieldCheck className="h-3.5 w-3.5" />
                        {m.verification_scope}
                      </span>
                    </div>
                  </div>
                </div>
                {m.is_new_buyer ? (
                  <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/25 bg-amber-500/10 px-3 py-1 text-xs font-semibold text-amber-300">
                    <Sparkles className="h-3.5 w-3.5" />
                    New (&lt; 10 outcomes)
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-3 py-1 text-xs font-semibold text-emerald-300">
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    {m.completion_percentage}% (30d)
                  </span>
                )}
              </div>

              <div className="grid gap-3 border-t border-brand-border pt-4 sm:grid-cols-3 text-sm">
                <div className="rounded-xl border border-brand-border bg-brand-elevated/50 p-3.5">
                  <div className="text-xs text-brand-muted">Completed Trades (30d)</div>
                  <div className="mt-1 font-mono text-xl font-semibold text-slate-100 tabular-nums">
                    {m.completed_trades_30d}
                  </div>
                </div>
                <div className="rounded-xl border border-brand-border bg-brand-elevated/50 p-3.5">
                  <div className="text-xs text-brand-muted">Payment Speed</div>
                  <div className="mt-1 flex items-center gap-1.5 font-mono text-base font-semibold text-slate-100">
                    <Clock className="h-4 w-4 text-emerald-400" />
                    {formatPaySpeed(m.median_payment_seconds)}
                  </div>
                </div>
                <div className="rounded-xl border border-brand-border bg-brand-elevated/50 p-3.5">
                  <div className="text-xs text-brand-muted">Active Offers</div>
                  <div className="mt-1 font-mono text-xl font-semibold text-slate-100 tabular-nums">
                    {m.active_bids.length}
                  </div>
                </div>
              </div>
              <p className="text-[11px] text-brand-muted">
                Legal name and full bank account details are strictly hidden from public profiles. Payment details appear only inside an authorized order after custody hold confirmation.
              </p>
            </section>

            <section className="space-y-3">
              <h2 className="text-lg font-semibold text-slate-100">Active Bids</h2>
              {m.active_bids.length === 0 ? (
                <div className="rounded-2xl border border-brand-border bg-brand-surface p-6 text-center text-sm text-brand-muted">
                  No active offers currently listed.
                </div>
              ) : (
                m.active_bids.map((b) => (
                  <div
                    key={b.id}
                    className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-brand-border bg-brand-surface p-4"
                  >
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-sm font-semibold text-slate-100">{b.bid_id}</span>
                        <span className="rounded-full border border-brand-border bg-brand-elevated px-2 py-0.5 text-xs text-slate-200">
                          {b.side} · {b.payment_method_type}
                        </span>
                      </div>
                      <div className="mt-1 text-xs text-brand-muted">
                        Available: <strong className="font-mono text-slate-200">{b.available_capacity} USDT</strong> · Limits: ₹{b.min_inr} – ₹{b.max_inr} · {b.payment_window_minutes}m window
                      </div>
                    </div>
                    <div className="flex items-center gap-4">
                      <div className="font-mono text-xl font-semibold text-emerald-300 tabular-nums">
                        ₹{Number(b.rate).toFixed(2)}
                      </div>
                      <Link
                        href={`/sell/review?bidId=${encodeURIComponent(b.id)}&quantity=50`}
                        className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl bg-[#0ECB81] px-4 text-sm font-bold text-black hover:bg-[#16D98F]"
                      >
                        Buy USDT
                        <ArrowRight className="h-4 w-4" />
                      </Link>
                    </div>
                  </div>
                ))
              )}
            </section>
          </>
        )}
      </div>
    </MemberShell>
  );
}
