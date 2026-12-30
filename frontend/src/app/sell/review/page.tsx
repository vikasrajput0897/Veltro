'use client';

import React, { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useMutation } from '@tanstack/react-query';
import { Clock, AlertTriangle, RefreshCw, ShieldCheck } from 'lucide-react';
import { MemberShell, useMemberProfile } from '@/components/MemberShell';
import { apiFetch, HttpClientError, newIdempotencyKey, useOnlineStatus } from '@/lib/api-client';

interface QuoteResponse {
  quote_id: string;
  bid_id: string;
  bid_version: number;
  side?: 'BUY' | 'SELL';
  role?: 'BUYER' | 'SELLER';
  counterparty_name?: string;
  counterparty_ref?: string;
  rate: string;
  quantity: string;
  fee_units: string;
  required_units: string;
  gross_inr: string;
  withholding_inr: string;
  expected_inr: string;
  payment_method_type: string;
  payment_window_minutes: number;
  expires_at: string;
}

function ReviewContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const { data: meData, error: meError, reload: reloadMe } = useMemberProfile({
    redirectToLoginOn401: true,
  });
  const online = useOnlineStatus();
  const staleOrOffline = !online || Boolean(meError);

  const bidId = searchParams.get('bidId') ?? '';
  const initialQty = searchParams.get('quantity') ?? '100';
  const paramSide = (searchParams.get('side') ?? '').toLowerCase();
  const [quantity, setQuantity] = useState(initialQty);
  const [nowMs, setNowMs] = useState(Date.now());
  const [idemKey, setIdemKey] = useState(() => newIdempotencyKey('ord'));

  const quoteMutation = useMutation<QuoteResponse, HttpClientError, string>({
    mutationFn: (qty) =>
      apiFetch<QuoteResponse>('/v1/quotes', {
        method: 'POST',
        body: JSON.stringify({ bid_id: bidId, quantity: qty.trim() }),
      }),
    onSuccess: () => {
      setIdemKey(newIdempotencyKey('ord'));
    },
  });

  const createOrderMutation = useMutation({
    mutationFn: (quoteId: string) =>
      apiFetch<{ id: string }>('/v1/orders', {
        method: 'POST',
        idempotencyKey: idemKey,
        body: JSON.stringify({ quote_id: quoteId, simulate_behavior: 'NORMAL' }),
      }),
    onSuccess: (created) => {
      router.push(`/orders/${created.id}`);
    },
  });

  useEffect(() => {
    if (bidId) quoteMutation.mutate(initialQty);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bidId]);

  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 500);
    return () => clearInterval(t);
  }, []);

  const quote = quoteMutation.data ?? null;
  const isBuyMode = quote ? quote.side === 'SELL' : paramSide === 'sell';
  const backHref = isBuyMode ? '/buy' : '/sell';
  const secondsLeft = quote
    ? Math.max(0, Math.ceil((new Date(quote.expires_at).getTime() - nowMs) / 1000))
    : 0;
  const expired = quote ? secondsLeft <= 0 : false;
  const errObj = (quoteMutation.error ?? createOrderMutation.error) as HttpClientError | null;

  return (
    <MemberShell meData={meData} meError={meError} onRetryMe={reloadMe}>
      <div className="mx-auto max-w-xl space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-slate-50">
              {isBuyMode ? 'Review Buy USDT Order' : 'Review Locked Quote'}
            </h1>
            <p className="mt-0.5 text-sm text-brand-muted">
              {isBuyMode
                ? "Seller's USDT locks in custody immediately. Transfer INR straight to their verified bank rail."
                : 'Exact bank credit is calculated before locking USDT. Prices never silently swap.'}
            </p>
          </div>
          <Link
            href={backHref}
            className="inline-flex min-h-[44px] items-center rounded-xl border border-brand-border bg-brand-surface px-4 text-sm font-medium text-slate-200 hover:bg-brand-elevated"
          >
            Back to Offers
          </Link>
        </div>

        <div className="flex items-end gap-3 rounded-2xl border border-brand-border bg-brand-surface p-4">
          <div className="flex-1">
            <label htmlFor="quote-qty" className="block text-xs font-medium uppercase tracking-wider text-brand-muted">
              USDT Quantity
            </label>
            <input
              id="quote-qty"
              type="text"
              value={quantity}
              onChange={(e) => setQuantity(e.target.value)}
              className="mt-1.5 min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-3 font-mono text-slate-100 tabular-nums focus:border-emerald-500"
            />
          </div>
          <button
            type="button"
            onClick={() => quoteMutation.mutate(quantity)}
            disabled={quoteMutation.isPending || staleOrOffline}
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-brand-border bg-brand-elevated px-4 text-sm font-medium text-slate-100 transition hover:bg-[#1F2735] disabled:opacity-50"
          >
            <RefreshCw className="h-4 w-4" />
            Refresh Quote
          </button>
        </div>

        {quoteMutation.isPending ? (
          <div className="h-64 animate-pulse rounded-2xl bg-brand-surface" />
        ) : errObj ? (
          <div className="space-y-3 rounded-2xl border border-rose-500/30 bg-rose-500/10 p-5 text-rose-200">
            <div className="flex items-center gap-2 font-semibold text-rose-300">
              <AlertTriangle className="h-5 w-5" />
              <span>{errObj.code ?? 'ERROR'}</span>
            </div>
            <p className="text-sm">{errObj.message}</p>
            <div className="flex flex-wrap gap-2">
              {errObj.code === 'KYC_REQUIRED' && (
                <Link
                  href="/account"
                  className="inline-flex min-h-[44px] items-center rounded-xl bg-emerald-500 px-4 text-sm font-semibold text-slate-950"
                >
                  Complete Verification
                </Link>
              )}
              {errObj.code === 'PAYMENT_METHOD_REQUIRED' && (
                <Link
                  href="/account#bank-methods"
                  className="inline-flex min-h-[44px] items-center rounded-xl bg-emerald-500 px-4 text-sm font-semibold text-slate-950"
                >
                  Add Bank / UPI Method
                </Link>
              )}
              {errObj.code === 'INSUFFICIENT_BALANCE' && (
                <Link
                  href="/wallet?tab=deposit"
                  className="inline-flex min-h-[44px] items-center rounded-xl bg-emerald-500 px-4 text-sm font-semibold text-slate-950"
                >
                  Deposit USDT
                </Link>
              )}
              {errObj.code === 'SELLER_INSUFFICIENT_BALANCE' && (
                <Link
                  href="/buy"
                  className="inline-flex min-h-[44px] items-center rounded-xl bg-emerald-500 px-4 text-sm font-semibold text-slate-950"
                >
                  Browse Other Sellers
                </Link>
              )}
              <button
                type="button"
                onClick={() => quoteMutation.mutate(quantity)}
                disabled={staleOrOffline}
                className="min-h-[44px] rounded-xl border border-rose-500/30 bg-brand-surface px-4 text-sm font-medium text-rose-200"
              >
                Refresh Quote
              </button>
            </div>
          </div>
        ) : quote ? (
          <div className="space-y-5 rounded-2xl border border-brand-border bg-brand-surface p-6">
            <div className="flex items-center justify-between border-b border-brand-border pb-4">
              <div>
                <div className="text-xs font-medium uppercase tracking-wider text-brand-muted">
                  {isBuyMode ? 'Sell Ad' : 'Bid'} {quote.bid_id} · v{quote.bid_version}
                  {quote.counterparty_name ? ` · ${quote.counterparty_name}` : ''}
                </div>
                <div className="font-mono text-sm font-semibold text-slate-100">
                  {quote.quote_id}
                </div>
              </div>
              <div
                className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 font-mono text-sm font-semibold tabular-nums ${
                  expired
                    ? 'border-rose-500/30 bg-rose-500/10 text-rose-300'
                    : secondsLeft <= 10
                      ? 'border-amber-500/30 bg-amber-500/10 text-amber-300'
                      : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                }`}
              >
                <Clock className="h-4 w-4" />
                {expired ? 'EXPIRED' : `${secondsLeft}s`}
              </div>
            </div>

            {isBuyMode ? (
              <dl className="space-y-3 text-sm">
                <div className="flex justify-between">
                  <dt className="text-brand-muted">Verified Seller</dt>
                  <dd className="font-medium text-slate-100">
                    {quote.counterparty_name ?? 'Merchant'} ({quote.counterparty_ref ?? 'Verified'})
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-brand-muted">Fixed Price</dt>
                  <dd className="font-mono font-medium text-slate-100 tabular-nums">
                    ₹{Number(quote.rate).toFixed(2)} / USDT
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-brand-muted">USDT You Receive (Escrow Locked)</dt>
                  <dd className="font-mono font-semibold text-emerald-300 tabular-nums">
                    {quote.quantity} USDT
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-brand-muted">Buyer Platform Fee</dt>
                  <dd className="font-mono text-slate-200 tabular-nums">0.00 USDT</dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-brand-muted">Payment Window</dt>
                  <dd className="font-mono text-slate-200 tabular-nums">
                    {quote.payment_window_minutes} minutes
                  </dd>
                </div>
                <div className="flex justify-between rounded-xl border border-emerald-500/25 bg-emerald-500/10 p-3.5 text-base">
                  <dt className="font-semibold text-slate-100">
                    Total INR You Pay ({quote.payment_method_type})
                  </dt>
                  <dd className="font-mono font-semibold text-emerald-300 tabular-nums">
                    ₹{quote.expected_inr}
                  </dd>
                </div>
              </dl>
            ) : (
              <dl className="space-y-3 text-sm">
                <div className="flex justify-between">
                  <dt className="text-brand-muted">Bid Version</dt>
                  <dd className="font-mono font-medium text-slate-100">v{quote.bid_version}</dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-brand-muted">USDT Quantity</dt>
                  <dd className="font-mono font-medium text-slate-100 tabular-nums">{quote.quantity} USDT</dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-brand-muted">Fixed Rate</dt>
                  <dd className="font-mono font-medium text-slate-100 tabular-nums">
                    ₹{Number(quote.rate).toFixed(2)} / USDT
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-brand-muted">Gross INR</dt>
                  <dd className="font-mono text-slate-200 tabular-nums">₹{quote.gross_inr}</dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-brand-muted">Seller Fee (USDT)</dt>
                  <dd className="font-mono font-medium text-slate-200 tabular-nums">{quote.fee_units} USDT</dd>
                </div>
                <div className="flex justify-between border-t border-brand-border pt-2.5">
                  <dt className="font-semibold text-slate-100">Total USDT Required</dt>
                  <dd className="font-mono font-semibold text-slate-50 tabular-nums">
                    {quote.required_units} USDT
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-brand-muted">Applicable Withholding</dt>
                  <dd className="font-mono text-slate-200 tabular-nums">₹{quote.withholding_inr}</dd>
                </div>
                <div className="flex justify-between rounded-xl border border-emerald-500/25 bg-emerald-500/10 p-3.5 text-base">
                  <dt className="font-semibold text-slate-100">
                    Exact Expected Bank Credit ({quote.payment_method_type})
                  </dt>
                  <dd className="font-mono font-semibold text-emerald-300 tabular-nums">
                    ₹{quote.expected_inr}
                  </dd>
                </div>
              </dl>
            )}

            {expired ? (
              <div className="space-y-3">
                <div className="rounded-xl border border-amber-500/25 bg-amber-500/10 p-3.5 text-sm font-medium text-amber-200">
                  This 30-second quote has expired. Confirm is disabled; request a Refresh Quote before continuing.
                </div>
                <button
                  type="button"
                  disabled
                  className="min-h-[48px] w-full cursor-not-allowed rounded-xl border border-brand-border bg-brand-elevated px-4 text-sm font-medium text-slate-500"
                >
                  Confirm Locked (Quote Expired)
                </button>
                <button
                  type="button"
                  disabled={staleOrOffline}
                  onClick={() => quoteMutation.mutate(quantity)}
                  className="flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-4 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400 disabled:opacity-50"
                >
                  <RefreshCw className="h-4 w-4" />
                  Refresh Quote
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => createOrderMutation.mutate(quote.quote_id)}
                disabled={createOrderMutation.isPending || staleOrOffline}
                className="flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-4 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400 disabled:opacity-50"
              >
                <ShieldCheck className="h-5 w-5" />
                {createOrderMutation.isPending
                  ? isBuyMode
                    ? 'Creating Buy Order & Locking Escrow...'
                    : 'Reserving USDT...'
                  : isBuyMode
                    ? `Confirm Buy (${quote.quantity} USDT for ₹${quote.expected_inr})`
                    : `Lock ${quote.required_units} USDT & Confirm`}
              </button>
            )}
          </div>
        ) : null}
      </div>
    </MemberShell>
  );
}

export default function SellReviewPage() {
  return (
    <Suspense fallback={<div className="p-8 text-center text-brand-muted">Loading quote review...</div>}>
      <ReviewContent />
    </Suspense>
  );
}
