'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Lock, Pause, Play, Plus, Trash2, Wallet } from 'lucide-react';
import { MemberShell, useMemberProfile } from '@/components/MemberShell';
import { PaginationBar, type PaginationMeta } from '@/components/PaginationBar';
import { apiFetch, useOnlineStatus } from '@/lib/api-client';

interface MySellBid {
  id: string;
  bid_id: string;
  rate: string;
  total_usdt: string;
  remaining_usdt: string;
  reserved_usdt?: string;
  consumed_usdt?: string;
  locked_principal_usdt?: string;
  fee_paid_usdt?: string;
  min_inr: string;
  max_inr: string;
  payment_method_type: string;
  payment_method_mask: string;
  payment_window_minutes: number;
  status: string;
  version: number;
  terms?: string | null;
}

const FEE_RATE = 0.005; // 0.50% deducted on bid creation

function formatUsdtPreview(val: number): string {
  const fixed4 = val.toFixed(4);
  return fixed4.endsWith('00') ? val.toFixed(2) : fixed4.replace(/0+$/, '');
}

export default function SellHubPage() {
  const queryClient = useQueryClient();
  const { data: meData, error: meError, reload: reloadMe } = useMemberProfile({
    redirectToLoginOn401: true,
  });
  const online = useOnlineStatus();
  const staleOrOffline = !online || Boolean(meError);

  const [rate, setRate] = useState('90.50');
  const [totalUsdt, setTotalUsdt] = useState('10');
  const [methodId, setMethodId] = useState('');
  const [windowMin, setWindowMin] = useState('15');
  const [terms, setTerms] = useState('');
  const [bidsPage, setBidsPage] = useState(1);
  const [notice, setNotice] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!methodId && meData?.payment_methods?.length) {
      const active = meData.payment_methods.find((m) => m.status === 'ACTIVE');
      if (active) setMethodId(active.id);
    }
  }, [meData, methodId]);

  const myBidsQuery = useQuery({
    queryKey: ['my-sell-bids', bidsPage],
    queryFn: () =>
      apiFetch<{ bids: MySellBid[]; pagination?: PaginationMeta }>(
        `/v1/bids?asset=USDT&fiat=INR&mine=true&page=${bidsPage}&limit=8`
      ),
    enabled: Boolean(meData),
    placeholderData: (prev) => prev,
  });

  const createBidMutation = useMutation({
    mutationFn: () =>
      apiFetch<{ bid_id: string; locked_principal_usdt: string; fee_deducted_usdt: string }>('/v1/bids', {
        method: 'POST',
        body: JSON.stringify({
          side: 'SELL',
          rate: rate.trim(),
          total_usdt: totalUsdt.trim(),
          payment_method_id: methodId,
          payment_window_minutes: Number(windowMin),
          terms: terms.trim() || undefined,
        }),
      }),
    onSuccess: (res) => {
      setErrMsg(null);
      setNotice(
        `Sell bid ${res.bid_id} is live! Locked ${res.locked_principal_usdt} USDT in escrow and deducted ${res.fee_deducted_usdt} USDT (0.50% fee).`
      );
      setTerms('');
      void queryClient.invalidateQueries({ queryKey: ['my-sell-bids'] });
      void queryClient.invalidateQueries({ queryKey: ['market', 'sell-ads'] });
      reloadMe();
    },
    onError: (e) => {
      setNotice(null);
      setErrMsg(e instanceof Error ? e.message : 'Unable to create sell bid');
    },
  });

  const removeBidMutation = useMutation({
    mutationFn: (id: string) =>
      apiFetch<{ bid_id: string; unlocked_usdt: string; open_orders_locked_usdt: string }>(`/v1/bids/${id}`, {
        method: 'DELETE',
      }),
    onSuccess: (res) => {
      setErrMsg(null);
      setNotice(
        `Removed ${res.bid_id}. Unlocked ${res.unlocked_usdt} USDT back to your available wallet.${
          Number(res.open_orders_locked_usdt) > 0
            ? ` (${res.open_orders_locked_usdt} USDT remains locked for open orders.)`
            : ''
        }`
      );
      void queryClient.invalidateQueries({ queryKey: ['my-sell-bids'] });
      void queryClient.invalidateQueries({ queryKey: ['market', 'sell-ads'] });
      reloadMe();
    },
    onError: (e) => setErrMsg(e instanceof Error ? e.message : 'Failed to remove bid'),
  });

  const toggleStatusMutation = useMutation({
    mutationFn: (payload: { id: string; version: number; status: 'ACTIVE' | 'PAUSED' }) =>
      apiFetch(`/v1/bids/${payload.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ expected_version: payload.version, status: payload.status }),
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['my-sell-bids'] });
      void queryClient.invalidateQueries({ queryKey: ['market', 'sell-ads'] });
    },
    onError: (e) => setErrMsg(e instanceof Error ? e.message : 'Failed to update bid'),
  });

  const qtyNum = Math.max(0, Number(totalUsdt || '0'));
  const belowMin = qtyNum < 1;
  const feePreview = qtyNum * FEE_RATE;
  const totalDebitPreview = qtyNum + feePreview;
  const availNum = Number(meData?.balances.available ?? '0');
  const insufficient = Boolean(meData && totalDebitPreview > availNum);
  const activeMethods = meData?.payment_methods.filter((m) => m.status === 'ACTIVE') ?? [];

  return (
    <MemberShell meData={meData} meError={meError} onRetryMe={reloadMe}>
      <div className="space-y-6">
        {/* Top Switcher + Balance Strip */}
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="inline-flex rounded-xl border border-[#1E2329] bg-[#0B0E11] p-1">
            <Link href="/buy" className="inline-flex min-h-[40px] items-center rounded-lg px-5 text-sm font-semibold text-[#848E9C] hover:text-white">
              Buy USDT
            </Link>
            <Link href="/sell" className="inline-flex min-h-[40px] items-center rounded-lg bg-[#0ECB81] px-5 text-sm font-bold text-black">
              Sell USDT
            </Link>
          </div>

          {meData && (
            <div className="flex flex-wrap gap-2 text-xs">
              <div className="inline-flex items-center gap-1.5 rounded-lg border border-[#1E2329] bg-[#0B0E11] px-3 py-2">
                <Wallet className="h-3.5 w-3.5 text-[#0ECB81]" />
                <span className="text-[#848E9C]">Available:</span>
                <strong className="font-mono text-white tabular-nums">{meData.balances.available} USDT</strong>
              </div>
              <div className="inline-flex items-center gap-1.5 rounded-lg border border-[#1E2329] bg-[#0B0E11] px-3 py-2">
                <Lock className="h-3.5 w-3.5 text-amber-400" />
                <span className="text-[#848E9C]">Locked:</span>
                <strong className="font-mono text-amber-300 tabular-nums">{meData.balances.reserved} USDT</strong>
              </div>
            </div>
          )}
        </div>

        {notice && (
          <div className="rounded-xl border border-[#0ECB81]/30 bg-[#0ECB81]/10 px-4 py-3 text-sm font-medium text-[#0ECB81]">
            {notice}
          </div>
        )}
        {errMsg && (
          <div role="alert" className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm font-medium text-rose-300">
            {errMsg}
          </div>
        )}

        <div className="grid gap-6 lg:grid-cols-12">
          {/* LEFT: Create Sell USDT Bid Form */}
          <section className="space-y-5 rounded-2xl border border-[#1E2329] bg-[#0B0E11] p-5 sm:p-6 lg:col-span-5">
            <div>
              <h1 className="flex items-center gap-2 text-lg font-bold text-white">
                <Plus className="h-5 w-5 text-[#0ECB81]" />
                Create USDT Sell Bid
              </h1>
              <p className="mt-1 text-xs text-[#848E9C]">
                Only <strong className="text-white">Sell USDT</strong> bids are supported. Your crypto locks in escrow immediately and a <strong className="text-[#0ECB81]">0.50% fee</strong> is deducted on creation.
              </p>
            </div>

            {activeMethods.length === 0 && (
              <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200">
                Add an active UPI or Bank account in{' '}
                <Link href="/account#bank-methods" className="font-bold underline">
                  Account
                </Link>{' '}
                before posting a sell bid.
              </div>
            )}

            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!methodId) {
                  setErrMsg('Select an active receiving payment method.');
                  return;
                }
                createBidMutation.mutate();
              }}
              className="space-y-4"
            >
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="sell-rate" className="block text-[11px] font-semibold uppercase tracking-wider text-[#848E9C]">
                    Price (₹ / USDT)
                  </label>
                  <input
                    id="sell-rate"
                    type="text"
                    value={rate}
                    onChange={(e) => setRate(e.target.value)}
                    required
                    className="mt-1 min-h-[44px] w-full rounded-lg border border-[#1E2329] bg-[#14181D] px-3 font-mono text-white"
                  />
                </div>
                <div>
                  <label htmlFor="sell-qty" className="block text-[11px] font-semibold uppercase tracking-wider text-[#848E9C]">
                    Quantity (USDT)
                  </label>
                  <input
                    id="sell-qty"
                    type="text"
                    value={totalUsdt}
                    onChange={(e) => setTotalUsdt(e.target.value)}
                    required
                    className="mt-1 min-h-[44px] w-full rounded-lg border border-[#1E2329] bg-[#14181D] px-3 font-mono text-white"
                  />
                </div>
              </div>

              <div className="flex items-center justify-between rounded-lg border border-[#1E2329] bg-[#14181D] px-3 py-2 text-xs text-[#848E9C]">
                <span>Minimum sell bid: <strong className="text-white">1.00 USDT</strong></span>
                <span className="font-semibold text-[#0ECB81]">No max limit</span>
              </div>

              <div className="grid grid-cols-3 gap-3">
                <div className="col-span-2">
                  <label htmlFor="sell-pm" className="block text-[11px] font-semibold uppercase tracking-wider text-[#848E9C]">
                    Receiving Payment Rail
                  </label>
                  <select
                    id="sell-pm"
                    value={methodId}
                    onChange={(e) => setMethodId(e.target.value)}
                    required
                    className="mt-1 min-h-[44px] w-full rounded-lg border border-[#1E2329] bg-[#14181D] px-3 text-xs text-white"
                  >
                    <option value="">Select method</option>
                    {activeMethods.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.method_type} · {m.display_mask}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="sell-win" className="block text-[11px] font-semibold uppercase tracking-wider text-[#848E9C]">
                    Window
                  </label>
                  <select
                    id="sell-win"
                    value={windowMin}
                    onChange={(e) => setWindowMin(e.target.value)}
                    className="mt-1 min-h-[44px] w-full rounded-lg border border-[#1E2329] bg-[#14181D] px-2 text-xs text-white"
                  >
                    <option value="15">15 min</option>
                    <option value="20">20 min</option>
                    <option value="30">30 min</option>
                  </select>
                </div>
              </div>

              <input
                type="text"
                value={terms}
                onChange={(e) => setTerms(e.target.value)}
                placeholder="Optional note (e.g. Fast IMPS/UPI release)"
                className="min-h-[42px] w-full rounded-lg border border-[#1E2329] bg-[#14181D] px-3 text-xs text-white placeholder-[#5E6673]"
              />

              {/* Live Lock + 0.50% Fee Breakdown */}
              <div className="space-y-1.5 rounded-xl border border-[#0ECB81]/25 bg-[#0ECB81]/[0.06] p-3.5 text-xs">
                <div className="flex justify-between text-[#848E9C]">
                  <span>Locked in Escrow (until sold or removed)</span>
                  <span className="font-mono font-semibold text-white">{formatUsdtPreview(qtyNum)} USDT</span>
                </div>
                <div className="flex justify-between text-[#848E9C]">
                  <span>Bid Creation Fee (0.50%)</span>
                  <span className="font-mono font-semibold text-amber-300">{formatUsdtPreview(feePreview)} USDT</span>
                </div>
                <div className="flex justify-between border-t border-[#1E2329] pt-2 text-sm font-bold text-white">
                  <span>Total Deducted Now</span>
                  <span className="font-mono text-[#0ECB81]">{formatUsdtPreview(totalDebitPreview)} USDT</span>
                </div>
                <div className="text-[11px] text-[#848E9C]">
                  0.50% creation fee is deducted upfront and non-refundable. Buyers also pay 0.50% on purchase. Removing an unfilled bid unlocks remaining principal immediately.
                </div>
              </div>

              <button
                type="submit"
                disabled={createBidMutation.isPending || staleOrOffline || belowMin || insufficient || activeMethods.length === 0}
                className="min-h-[46px] w-full rounded-lg bg-[#0ECB81] text-sm font-bold text-black transition hover:bg-[#16D98F] disabled:opacity-50"
              >
                {createBidMutation.isPending
                  ? 'Locking & Publishing...'
                  : belowMin
                    ? 'Minimum sell bid is 1.00 USDT'
                    : insufficient
                      ? `Insufficient USDT (need ${formatUsdtPreview(totalDebitPreview)})`
                      : `Lock ${formatUsdtPreview(qtyNum)} USDT & Post Bid`}
              </button>
            </form>
          </section>

          {/* RIGHT: My Sell Bids (Unlock on Remove!) */}
          <section className="space-y-4 rounded-2xl border border-[#1E2329] bg-[#0B0E11] p-5 sm:p-6 lg:col-span-7">
            <div className="flex items-center justify-between">
              <h2 className="text-lg font-bold text-white">My Sell Bids</h2>
              <Link href="/orders?role=seller" className="text-xs font-semibold text-[#0ECB81] hover:underline">
                View Seller Orders →
              </Link>
            </div>

            {myBidsQuery.isLoading ? (
              <div className="h-32 animate-pulse rounded-xl bg-[#14181D]" />
            ) : !myBidsQuery.data || myBidsQuery.data.bids.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[#1E2329] p-8 text-center text-xs text-[#848E9C]">
                You have no sell bids yet. Create one on the left to list USDT for INR buyers.
              </div>
            ) : (
              <div className="space-y-3">
                {myBidsQuery.data.bids.map((b) => {
                  const isLive = b.status === 'ACTIVE' || b.status === 'PAUSED' || b.status === 'EXHAUSTED';
                  return (
                    <div
                      key={b.id}
                      className="space-y-3 rounded-xl border border-[#1E2329] bg-[#14181D] p-4"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div>
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono text-sm font-bold text-white">{b.bid_id}</span>
                            <span
                              className={`rounded px-2 py-0.5 text-[10px] font-bold uppercase ${
                                b.status === 'ACTIVE'
                                  ? 'bg-[#0ECB81]/15 text-[#0ECB81]'
                                  : b.status === 'PAUSED'
                                    ? 'bg-amber-500/15 text-amber-300'
                                    : 'bg-[#1E2329] text-[#848E9C]'
                              }`}
                            >
                              {b.status === 'ARCHIVED' || b.status === 'CLOSED' ? 'REMOVED' : b.status}
                            </span>
                            <span className="rounded border border-[#0ECB81]/25 px-1.5 py-0.5 text-[10px] font-semibold text-[#0ECB81]">
                              {b.payment_method_type}
                            </span>
                          </div>
                          <div className="mt-1 font-mono text-lg font-bold text-white">
                            ₹{Number(b.rate).toFixed(2)} <span className="text-xs font-normal text-[#848E9C]">/ USDT</span>
                          </div>
                        </div>

                        {isLive && (
                          <div className="flex flex-wrap gap-2">
                            {b.status !== 'EXHAUSTED' && (
                              <button
                                type="button"
                                onClick={() =>
                                  toggleStatusMutation.mutate({
                                    id: b.id,
                                    version: b.version,
                                    status: b.status === 'ACTIVE' ? 'PAUSED' : 'ACTIVE',
                                  })
                                }
                                className="inline-flex min-h-[36px] items-center gap-1 rounded-lg border border-[#1E2329] bg-[#0B0E11] px-3 text-xs font-medium text-white hover:border-[#0ECB81]/40"
                              >
                                {b.status === 'ACTIVE' ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
                                {b.status === 'ACTIVE' ? 'Pause' : 'Resume'}
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={removeBidMutation.isPending}
                              onClick={() => removeBidMutation.mutate(b.id)}
                              className="inline-flex min-h-[36px] items-center gap-1 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 text-xs font-semibold text-rose-300 hover:bg-rose-500/20"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                              Remove &amp; Unlock
                            </button>
                          </div>
                        )}
                      </div>

                      <div className="grid grid-cols-2 gap-2 border-t border-[#1E2329] pt-2.5 text-[11px] sm:grid-cols-4">
                        <div>
                          <div className="text-[#5E6673]">Remaining</div>
                          <div className="font-mono font-semibold text-white">{b.remaining_usdt} / {b.total_usdt}</div>
                        </div>
                        <div>
                          <div className="text-[#5E6673]">Locked Now</div>
                          <div className="font-mono font-semibold text-amber-300">{b.locked_principal_usdt ?? b.remaining_usdt} USDT</div>
                        </div>
                        <div>
                          <div className="text-[#5E6673]">0.5% Fee Paid</div>
                          <div className="font-mono text-[#EAECEF]">{b.fee_paid_usdt ?? '0.00'} USDT</div>
                        </div>
                        <div>
                          <div className="text-[#5E6673]">Limits</div>
                          <div className="font-mono text-[#0ECB81]">Min 1 · No max</div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
            <PaginationBar
              pagination={myBidsQuery.data?.pagination}
              onPageChange={setBidsPage}
              isFetching={myBidsQuery.isFetching}
              itemLabel="bids"
            />
          </section>
        </div>
      </div>
    </MemberShell>
  );
}
