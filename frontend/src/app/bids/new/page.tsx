'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useMutation, useQuery } from '@tanstack/react-query';
import { MemberShell, useMemberProfile } from '@/components/MemberShell';
import { apiFetch, useOnlineStatus } from '@/lib/api-client';

interface BuyerLimitsPayload {
  buyer_profile: {
    approval_status: string;
    daily_exposure_inr: string;
    used_exposure_inr: string;
    remaining_exposure_inr: string;
    max_open_orders: number;
    current_open_orders: number;
  };
}

export default function NewBidPage() {
  const router = useRouter();
  const { data: meData, error: meError, reload: reloadMe } = useMemberProfile({
    redirectToLoginOn401: true,
  });
  const online = useOnlineStatus();
  const staleOrOffline = !online || Boolean(meError);

  const [rate, setRate] = useState('90.25');
  const [totalUsdt, setTotalUsdt] = useState('250');
  const [minInr, setMinInr] = useState('1000');
  const [maxInr, setMaxInr] = useState('50000');
  const [methodId, setMethodId] = useState('');
  const [windowMin, setWindowMin] = useState('15');
  const [expiresHours, setExpiresHours] = useState('72');
  const [validationErr, setValidationErr] = useState<string | null>(null);

  const limitsQuery = useQuery({
    queryKey: ['buyer-profile'],
    queryFn: () => apiFetch<BuyerLimitsPayload>('/v1/buyer-profile'),
    enabled: Boolean(meData),
  });

  useEffect(() => {
    if (meData?.payment_methods?.length && !methodId) {
      const active = meData.payment_methods.find((m) => m.status === 'ACTIVE');
      if (active) setMethodId(active.id);
    }
  }, [meData, methodId]);

  const createBidMutation = useMutation({
    mutationFn: () =>
      apiFetch('/v1/bids', {
        method: 'POST',
        body: JSON.stringify({
          rate,
          total_usdt: totalUsdt,
          min_inr: minInr,
          max_inr: maxInr,
          payment_method_id: methodId,
          payment_window_minutes: Number(windowMin),
          expires_in_hours: Number(expiresHours),
        }),
      }),
    onSuccess: () => router.push('/account#buyer-bids'),
  });

  const limits = limitsQuery.data?.buyer_profile;
  const estBidInr = Number(rate || '0') * Number(totalUsdt || '0');
  const remExposure = Number(limits?.remaining_exposure_inr ?? '0');

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setValidationErr(null);
    if (Number(rate) <= 0 || Number(totalUsdt) <= 0) {
      setValidationErr('Rate and total USDT capacity must be positive.');
      return;
    }
    if (Number(minInr) > Number(maxInr)) {
      setValidationErr('Minimum INR limit cannot exceed maximum INR limit.');
      return;
    }
    if (limits && estBidInr > remExposure) {
      setValidationErr(`Total bid value (₹${estBidInr.toFixed(2)}) exceeds remaining daily exposure (₹${limits.remaining_exposure_inr}).`);
      return;
    }
    createBidMutation.mutate();
  }

  return (
    <MemberShell meData={meData} meError={meError} onRetryMe={reloadMe}>
      <div className="mx-auto max-w-xl space-y-6">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-slate-50">Post Buyer Bid</h1>
            <p className="mt-0.5 text-sm text-brand-muted">Publish a fixed-rate INR buy offer.</p>
          </div>
          <Link
            href="/account#buyer-bids"
            className="inline-flex min-h-[44px] items-center rounded-xl border border-brand-border bg-brand-surface px-4 text-sm font-medium text-slate-200 hover:bg-brand-elevated"
          >
            Back
          </Link>
        </div>

        {limits && (
          <div className="grid gap-3 rounded-2xl border border-emerald-500/25 bg-emerald-500/10 p-4 text-sm sm:grid-cols-2">
            <div>
              Remaining Daily Exposure:{' '}
              <strong className="font-mono tabular-nums text-emerald-300">
                ₹{limits.remaining_exposure_inr}
              </strong>{' '}
              <span className="text-xs text-brand-muted tabular-nums">/ ₹{limits.daily_exposure_inr}</span>
            </div>
            <div>
              Open Orders:{' '}
              <strong className="font-mono tabular-nums text-slate-100">
                {limits.current_open_orders} / {limits.max_open_orders}
              </strong>
            </div>
          </div>
        )}

        <form
          onSubmit={handleSubmit}
          className="space-y-4 rounded-2xl border border-brand-border bg-brand-surface p-6"
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="bid-rate" className="block text-xs font-medium uppercase tracking-wider text-brand-muted">
                INR per USDT Rate
              </label>
              <input
                id="bid-rate"
                type="text"
                value={rate}
                onChange={(e) => setRate(e.target.value)}
                required
                className="mt-1.5 min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-3 font-mono text-slate-100 tabular-nums focus:border-emerald-500"
              />
            </div>
            <div>
              <label htmlFor="bid-cap" className="block text-xs font-medium uppercase tracking-wider text-brand-muted">
                Total USDT Capacity
              </label>
              <input
                id="bid-cap"
                type="text"
                value={totalUsdt}
                onChange={(e) => setTotalUsdt(e.target.value)}
                required
                className="mt-1.5 min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-3 font-mono text-slate-100 tabular-nums focus:border-emerald-500"
              />
            </div>
            <div>
              <label htmlFor="bid-min" className="block text-xs font-medium uppercase tracking-wider text-brand-muted">
                Min Order (INR)
              </label>
              <input
                id="bid-min"
                type="text"
                value={minInr}
                onChange={(e) => setMinInr(e.target.value)}
                required
                className="mt-1.5 min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-3 font-mono text-slate-100 tabular-nums focus:border-emerald-500"
              />
            </div>
            <div>
              <label htmlFor="bid-max" className="block text-xs font-medium uppercase tracking-wider text-brand-muted">
                Max Order (INR)
              </label>
              <input
                id="bid-max"
                type="text"
                value={maxInr}
                onChange={(e) => setMaxInr(e.target.value)}
                required
                className="mt-1.5 min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-3 font-mono text-slate-100 tabular-nums focus:border-emerald-500"
              />
            </div>
          </div>

          <div>
            <label htmlFor="bid-pm" className="block text-xs font-medium uppercase tracking-wider text-brand-muted">
              Verified Payment Source
            </label>
            <select
              id="bid-pm"
              value={methodId}
              onChange={(e) => setMethodId(e.target.value)}
              required
              className="mt-1.5 min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-3 text-sm text-slate-100"
            >
              <option value="">Select active payment method</option>
              {meData?.payment_methods
                .filter((m) => m.status === 'ACTIVE')
                .map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.method_type} · {m.display_mask}
                  </option>
                ))}
            </select>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="bid-win" className="block text-xs font-medium uppercase tracking-wider text-brand-muted">
                Payment Window (min)
              </label>
              <input
                id="bid-win"
                type="number"
                min={10}
                max={60}
                value={windowMin}
                onChange={(e) => setWindowMin(e.target.value)}
                className="mt-1.5 min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-3 font-mono text-slate-100 tabular-nums focus:border-emerald-500"
              />
            </div>
            <div>
              <label htmlFor="bid-exp" className="block text-xs font-medium uppercase tracking-wider text-brand-muted">
                Expiry (hours)
              </label>
              <input
                id="bid-exp"
                type="number"
                min={1}
                max={720}
                value={expiresHours}
                onChange={(e) => setExpiresHours(e.target.value)}
                className="mt-1.5 min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-3 font-mono text-slate-100 tabular-nums focus:border-emerald-500"
              />
            </div>
          </div>

          {(validationErr || createBidMutation.error) && (
            <div role="alert" className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-sm font-medium text-rose-300">
              {validationErr ?? (createBidMutation.error instanceof Error ? createBidMutation.error.message : 'Bid error')}
            </div>
          )}

          <button
            type="submit"
            disabled={createBidMutation.isPending || staleOrOffline}
            className="min-h-[48px] w-full rounded-xl bg-emerald-500 px-4 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400 disabled:opacity-50"
          >
            {createBidMutation.isPending ? 'Publishing...' : 'Publish Buyer Bid'}
          </button>
        </form>
      </div>
    </MemberShell>
  );
}
