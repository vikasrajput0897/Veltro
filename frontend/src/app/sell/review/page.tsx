'use client';

import React, { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useMutation } from '@tanstack/react-query';
import { AlertTriangle, Clock, Lock, RefreshCw, ShieldCheck } from 'lucide-react';
import { MemberShell, useMemberProfile } from '@/components/MemberShell';
import { apiFetch, HttpClientError, newIdempotencyKey, useOnlineStatus } from '@/lib/api-client';

interface QuoteResponse {
  quote_id: string;
  bid_id: string;
  bid_version: number;
  counterparty_alias?: string;
  counterparty_name?: string;
  counterparty_ref?: string;
  rate: string;
  quantity: string;
  buyer_fee_usdt?: string;
  net_receive_usdt?: string;
  expected_inr: string;
  payment_method_type: string;
  payment_window_minutes: number;
  expires_at: string;
}

function ReviewBuyContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const { data: meData, error: meError, reload: reloadMe } = useMemberProfile({
    redirectToLoginOn401: true,
  });
  const online = useOnlineStatus();
  const staleOrOffline = !online || Boolean(meError);

  const bidId = searchParams.get('bidId') ?? '';
  const initialMode = searchParams.get('mode') === 'inr' ? 'inr' : 'usdt';
  const initialVal = initialMode === 'inr' ? (searchParams.get('targetInr') ?? '1000') : (searchParams.get('quantity') ?? '10');

  const [inputMode, setInputMode] = useState<'inr' | 'usdt'>(initialMode);
  const [amountVal, setAmountVal] = useState(initialVal);
  const [nowMs, setNowMs] = useState(Date.now());
  const [idemKey, setIdemKey] = useState(() => newIdempotencyKey('buyord'));
  const [quote, setQuote] = useState<QuoteResponse | null>(null);

  const quoteMutation = useMutation<QuoteResponse, HttpClientError, { val: string; mode: 'inr' | 'usdt' }>({
    mutationFn: ({ val, mode }) =>
      apiFetch<QuoteResponse>('/v1/quotes', {
        method: 'POST',
        body: JSON.stringify({
          bid_id: bidId,
          ...(mode === 'inr' ? { targetInr: val.trim() } : { quantity: val.trim() }),
        }),
      }),
    onSuccess: (next) => {
      setQuote(next);
      setIdemKey(newIdempotencyKey('buyord'));
    },
  });

  const orderMutation = useMutation({
    mutationFn: (quoteId: string) =>
      apiFetch<{ id: string }>('/v1/orders', {
        method: 'POST',
        idempotencyKey: idemKey,
        body: JSON.stringify({ quote_id: quoteId, consent_version: '2026-12-v1' }),
      }),
    onSuccess: (created) => router.push(`/orders/${created.id}`),
  });

  useEffect(() => {
    if (bidId) quoteMutation.mutate({ val: initialVal, mode: initialMode });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bidId]);

  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 500);
    return () => clearInterval(t);
  }, []);

  const secondsLeft = quote ? Math.max(0, Math.ceil((new Date(quote.expires_at).getTime() - nowMs) / 1000)) : 0;
  const expired = quote ? secondsLeft <= 0 : false;
  const errObj = (quoteMutation.error ?? orderMutation.error) as HttpClientError | null;

  return (
    <MemberShell meData={meData} meError={meError} onRetryMe={reloadMe}>
      <div className="mx-auto max-w-lg space-y-5">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-xl font-bold text-white">Buy USDT</h1>
            <p className="text-xs text-[#848E9C]">Review your INR payment and place order. Seller’s crypto is locked in escrow.</p>
          </div>
          <Link href="/buy" className="rounded-lg border border-[#1E2329] bg-[#0B0E11] px-3 py-2 text-xs font-medium text-white hover:bg-[#14181D]">
            ← Back
          </Link>
        </div>

        <div className="rounded-2xl border border-[#1E2329] bg-[#0B0E11] p-5 space-y-4">
          <div className="flex items-end gap-2">
            <div className="flex-1">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase text-[#848E9C]">
                <label htmlFor="buy-input">{inputMode === 'inr' ? 'I want to pay (INR)' : 'I want to buy (USDT)'}</label>
                <div className="inline-flex gap-1">
                  <button type="button" onClick={() => setInputMode('inr')} className={`rounded px-1.5 py-0.5 ${inputMode === 'inr' ? 'bg-[#0ECB81]/20 text-[#0ECB81]' : ''}`}>INR</button>
                  <button type="button" onClick={() => setInputMode('usdt')} className={`rounded px-1.5 py-0.5 ${inputMode === 'usdt' ? 'bg-[#0ECB81]/20 text-[#0ECB81]' : ''}`}>USDT</button>
                </div>
              </div>
              <input
                id="buy-input"
                type="text"
                value={amountVal}
                onChange={(e) => setAmountVal(e.target.value)}
                className="mt-1 min-h-[44px] w-full rounded-lg border border-[#1E2329] bg-[#14181D] px-3 font-mono text-base text-white"
              />
            </div>
            <button
              type="button"
              onClick={() => quoteMutation.mutate({ val: amountVal, mode: inputMode })}
              disabled={quoteMutation.isPending}
              className="inline-flex min-h-[44px] items-center gap-1 rounded-lg border border-[#1E2329] bg-[#14181D] px-3 text-xs font-semibold text-white"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Quote
            </button>
          </div>

          {errObj && (
            <div className="space-y-2 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-300">
              <div className="flex items-center gap-1.5 font-semibold"><AlertTriangle className="h-4 w-4" />{errObj.message}</div>
              {errObj.code === 'PAYMENT_METHOD_REQUIRED' && (
                <Link href="/account#bank-methods" className="inline-block rounded bg-[#0ECB81] px-3 py-1 font-bold text-black">
                  Add Payment Method
                </Link>
              )}
              {errObj.code === 'KYC_REQUIRED' && (
                <Link href="/account" className="inline-block rounded bg-[#0ECB81] px-3 py-1 font-bold text-black">
                  Complete KYC
                </Link>
              )}
            </div>
          )}

          {quote && (
            <div className="space-y-4 border-t border-[#1E2329] pt-4">
              <div className="flex items-center justify-between text-xs">
                <span className="text-[#848E9C]">
                  Seller: <strong className="text-white">{quote.counterparty_alias ?? quote.counterparty_name}</strong>
                </span>
                <span className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-mono font-bold ${expired ? 'bg-rose-500/15 text-rose-400' : 'bg-[#0ECB81]/15 text-[#0ECB81]'}`}>
                  <Clock className="h-3 w-3" />
                  {expired ? 'EXPIRED' : `${secondsLeft}s`}
                </span>
              </div>

              <div className="space-y-2 text-sm">
                <div className="flex justify-between">
                  <span className="text-[#848E9C]">Fixed Price</span>
                  <span className="font-mono font-semibold text-white">₹{Number(quote.rate).toFixed(2)} / USDT</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-[#848E9C]">Payment Option</span>
                  <span className="font-semibold text-[#0ECB81]">{quote.payment_method_type}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-[#848E9C]">Payment Window</span>
                  <span className="font-mono text-white">{quote.payment_window_minutes} min</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-[#848E9C]">Order Amount</span>
                  <span className="font-mono text-white">{quote.quantity} USDT</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-[#848E9C]">Buyer Fee (0.50%)</span>
                  <span className="font-mono text-amber-300">-{quote.buyer_fee_usdt ?? '0.00'} USDT</span>
                </div>
                <div className="flex justify-between rounded-xl border border-[#0ECB81]/30 bg-[#0ECB81]/10 p-3.5 text-base font-bold">
                  <span className="text-white">You Pay</span>
                  <span className="font-mono text-[#0ECB81]">₹{quote.expected_inr}</span>
                </div>
                <div className="flex justify-between rounded-xl border border-[#1E2329] bg-[#14181D] p-3.5 text-base font-bold">
                  <span className="text-white">You Receive (Net)</span>
                  <span className="font-mono text-white">{quote.net_receive_usdt ?? quote.quantity} USDT</span>
                </div>
                <div className="text-[11px] text-[#848E9C]">
                  Minimum 1.00 USDT · No maximum limit. 0.50% fee is deducted from purchased USDT upon release.
                </div>
              </div>

              <div className="flex items-center gap-2 text-[11px] text-[#848E9C]">
                <Lock className="h-3.5 w-3.5 shrink-0 text-[#0ECB81]" />
                <span>USDT remains strictly locked in escrow until seller verifies your bank payment.</span>
              </div>

              {expired ? (
                <button
                  type="button"
                  onClick={() => quoteMutation.mutate({ val: amountVal, mode: inputMode })}
                  className="min-h-[46px] w-full rounded-lg bg-[#0ECB81] text-sm font-bold text-black"
                >
                  Refresh Expired Quote
                </button>
              ) : (
                <button
                  type="button"
                  disabled={orderMutation.isPending || staleOrOffline}
                  onClick={() => orderMutation.mutate(quote.quote_id)}
                  className="flex min-h-[48px] w-full items-center justify-center gap-2 rounded-lg bg-[#0ECB81] text-sm font-bold text-black hover:bg-[#16D98F] disabled:opacity-50"
                >
                  <ShieldCheck className="h-5 w-5" />
                  {orderMutation.isPending ? 'Opening Order...' : `Confirm Buy · Pay ₹${quote.expected_inr}`}
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </MemberShell>
  );
}

export default function SellReviewPage() {
  return (
    <Suspense fallback={<div className="p-8 text-center text-sm text-[#848E9C]">Loading order review...</div>}>
      <ReviewBuyContent />
    </Suspense>
  );
}
