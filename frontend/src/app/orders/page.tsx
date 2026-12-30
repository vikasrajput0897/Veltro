'use client';

import React, { Suspense } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight, Download, Plus, Search } from 'lucide-react';
import { MemberShell, useMemberProfile } from '@/components/MemberShell';
import { PaginationBar, type PaginationMeta } from '@/components/PaginationBar';
import { apiDownload, apiFetch } from '@/lib/api-client';

interface OrderSummary {
  id: string;
  order_id: string;
  role: string;
  counterparty_name: string;
  counterparty_ref: string;
  state: string;
  version: number;
  quantity: string;
  rate: string;
  expected_inr: string;
  created_at: string;
}

function stateBadgeStyle(state: string): string {
  if (state === 'COMPLETED') return 'border-emerald-500/25 bg-emerald-500/10 text-emerald-300';
  if (state === 'DISPUTED' || state === 'FAILED') return 'border-rose-500/25 bg-rose-500/10 text-rose-300';
  if (state === 'CANCELLED' || state === 'EXPIRED') return 'border-brand-border bg-brand-elevated text-slate-400';
  return 'border-amber-500/25 bg-amber-500/10 text-amber-300';
}

function OrdersListContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { data: meData, error: meError, reload: reloadMe } = useMemberProfile({
    redirectToLoginOn401: true,
  });

  const tab = (searchParams.get('tab') ?? 'active') as 'active' | 'disputed' | 'history';
  const roleFilter = searchParams.get('role') ?? '';
  const statusFilter = searchParams.get('status') ?? '';
  const orderIdFilter = searchParams.get('order_id') ?? '';
  const fromFilter = searchParams.get('from') ?? '';
  const toFilter = searchParams.get('to') ?? '';
  const page = Math.max(1, Number(searchParams.get('page') ?? 1) || 1);

  function updateFilters(patch: Record<string, string>, resetPage = true) {
    const next = new URLSearchParams(searchParams.toString());
    for (const [k, v] of Object.entries(patch)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    if (resetPage && !('page' in patch)) {
      next.delete('page');
    }
    router.replace(`/orders?${next.toString()}`);
  }

  const ordersQuery = useQuery({
    queryKey: ['orders', tab, roleFilter, statusFilter, orderIdFilter, fromFilter, toFilter, page],
    queryFn: () => {
      const qs = new URLSearchParams({ tab, page: String(page), limit: '15' });
      if (roleFilter) qs.set('role', roleFilter);
      if (statusFilter) qs.set('status', statusFilter);
      if (orderIdFilter) qs.set('order_id', orderIdFilter);
      if (fromFilter) qs.set('from', fromFilter);
      if (toFilter) qs.set('to', toFilter);
      return apiFetch<{ orders: OrderSummary[]; pagination?: PaginationMeta }>(`/v1/orders?${qs.toString()}`);
    },
    placeholderData: (prev) => prev,
  });

  const currentQuery = searchParams.toString();
  const returnTo = currentQuery ? `/orders?${currentQuery}` : '/orders';

  return (
    <MemberShell meData={meData} meError={meError} onRetryMe={reloadMe}>
      <div className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-slate-50">Orders</h1>
            <p className="mt-0.5 text-sm text-brand-muted">
              Track active escrow trades, disputes, and settled history. Filters persist on back navigation.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => {
                const qs = new URLSearchParams({ tab });
                if (roleFilter) qs.set('role', roleFilter);
                if (statusFilter) qs.set('status', statusFilter);
                if (fromFilter) qs.set('from', fromFilter);
                if (toFilter) qs.set('to', toFilter);
                void apiDownload(`/v1/orders/export?${qs.toString()}`, 'veltro-orders.csv');
              }}
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-brand-border bg-brand-surface px-4 text-sm font-medium text-slate-200 transition hover:bg-brand-elevated"
            >
              <Download className="h-4 w-4 text-emerald-400" />
              Export CSV
            </button>
            <Link
              href="/buy"
              className="inline-flex min-h-[44px] items-center rounded-xl bg-emerald-500 px-4 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400"
            >
              Buy USDT
            </Link>
            <Link
              href="/sell"
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-brand-border bg-brand-surface px-4 text-sm font-medium text-slate-200 transition hover:bg-brand-elevated"
            >
              <Plus className="h-4 w-4" />
              Create Sell Bid
            </Link>
          </div>
        </div>

        <div className="grid grid-cols-3 gap-1.5 rounded-2xl border border-brand-border bg-brand-surface p-1.5">
          {(['active', 'disputed', 'history'] as const).map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => updateFilters({ tab: t })}
              className={`min-h-[44px] rounded-xl text-sm font-medium capitalize transition ${
                tab === t
                  ? 'bg-brand-elevated text-emerald-300 ring-1 ring-emerald-500/30'
                  : 'text-brand-muted hover:text-slate-200'
              }`}
            >
              {t}
            </button>
          ))}
        </div>

        <div className="grid gap-3 rounded-2xl border border-brand-border bg-brand-surface p-4 sm:grid-cols-2 lg:grid-cols-6">
          <div className="lg:col-span-2">
            <label htmlFor="flt-id" className="block text-xs font-medium uppercase tracking-wider text-brand-muted">
              Order ID
            </label>
            <div className="relative mt-1">
              <Search className="pointer-events-none absolute left-3 top-3.5 h-4 w-4 text-slate-500" />
              <input
                id="flt-id"
                type="text"
                placeholder="ORD-..."
                value={orderIdFilter}
                onChange={(e) => updateFilters({ order_id: e.target.value })}
                className="min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated pl-9 pr-3 text-sm text-slate-100 placeholder-slate-500 focus:border-emerald-500"
              />
            </div>
          </div>
          <div>
            <label htmlFor="flt-role" className="block text-xs font-medium uppercase tracking-wider text-brand-muted">
              Role
            </label>
            <select
              id="flt-role"
              value={roleFilter}
              onChange={(e) => updateFilters({ role: e.target.value })}
              className="mt-1 min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-2.5 text-sm text-slate-100"
            >
              <option value="">All Roles</option>
              <option value="seller">Seller</option>
              <option value="buyer">Buyer</option>
            </select>
          </div>
          <div>
            <label htmlFor="flt-status" className="block text-xs font-medium uppercase tracking-wider text-brand-muted">
              Status
            </label>
            <select
              id="flt-status"
              value={statusFilter}
              onChange={(e) => updateFilters({ status: e.target.value })}
              className="mt-1 min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-2.5 text-sm text-slate-100"
            >
              <option value="">All in Tab</option>
              <option value="LOCK_PENDING">LOCK_PENDING</option>
              <option value="LOCK_FAILED">LOCK_FAILED</option>
              <option value="AWAITING_PAYMENT">AWAITING_PAYMENT</option>
              <option value="PAYMENT_REVIEW">PAYMENT_REVIEW</option>
              <option value="PAID_CLAIMED">PAID_CLAIMED</option>
              <option value="RELEASE_PENDING">RELEASE_PENDING</option>
              <option value="UNLOCK_PENDING">UNLOCK_PENDING</option>
              <option value="DISPUTED">DISPUTED</option>
              <option value="COMPLETED">COMPLETED</option>
              <option value="CANCELLED">CANCELLED</option>
            </select>
          </div>
          <div>
            <label htmlFor="flt-from" className="block text-xs font-medium uppercase tracking-wider text-brand-muted">
              From Date
            </label>
            <input
              id="flt-from"
              type="date"
              value={fromFilter}
              onChange={(e) => updateFilters({ from: e.target.value })}
              className="mt-1 min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-2.5 text-sm text-slate-100"
            />
          </div>
          <div>
            <label htmlFor="flt-to" className="block text-xs font-medium uppercase tracking-wider text-brand-muted">
              To Date
            </label>
            <input
              id="flt-to"
              type="date"
              value={toFilter}
              onChange={(e) => updateFilters({ to: e.target.value })}
              className="mt-1 min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-2.5 text-sm text-slate-100"
            />
          </div>
        </div>

        {ordersQuery.isLoading ? (
          <div className="h-40 animate-pulse rounded-2xl bg-brand-surface" />
        ) : ordersQuery.error ? (
          <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-sm font-medium text-rose-300">
            {ordersQuery.error.message}
          </div>
        ) : !ordersQuery.data || ordersQuery.data.orders.length === 0 ? (
          <div className="rounded-2xl border border-brand-border bg-brand-surface p-8 text-center text-brand-muted">
            No orders found in this view.
          </div>
        ) : (
          <div className="space-y-3">
            {ordersQuery.data.orders.map((o) => (
              <Link
                key={o.id}
                href={`/orders/${o.id}?returnTo=${encodeURIComponent(returnTo)}`}
                className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-brand-border bg-brand-surface p-4 transition hover:border-[#2A3548] hover:bg-brand-elevated/70"
              >
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-sm font-semibold text-slate-100">{o.order_id}</span>
                    <span className={`rounded-full border px-2.5 py-0.5 text-xs font-semibold ${stateBadgeStyle(o.state)}`}>
                      {o.state}
                    </span>
                    <span className="rounded-full border border-brand-border bg-brand-elevated px-2.5 py-0.5 text-xs font-medium text-slate-300">
                      {o.role}
                    </span>
                  </div>
                  <div className="text-sm text-brand-muted">
                    Counterparty: <strong className="text-slate-200">{o.counterparty_name}</strong> ({o.counterparty_ref}) ·{' '}
                    {new Date(o.created_at).toLocaleString('en-IN')}
                  </div>
                </div>
                <div className="flex items-center gap-4">
                  <div className="text-right">
                    <div className="font-mono text-base font-semibold text-slate-100 tabular-nums">
                      {o.quantity} USDT
                    </div>
                    <div className="font-mono text-sm font-medium text-emerald-400 tabular-nums">
                      ₹{o.expected_inr} @ ₹{Number(o.rate).toFixed(2)}
                    </div>
                  </div>
                  <ArrowRight className="h-5 w-5 text-slate-500" />
                </div>
              </Link>
            ))}
            <div className="overflow-hidden rounded-2xl border border-brand-border bg-brand-surface">
              <PaginationBar
                pagination={ordersQuery.data?.pagination}
                onPageChange={(nextPage) => updateFilters({ page: String(nextPage) }, false)}
                isFetching={ordersQuery.isFetching}
                itemLabel="orders"
              />
            </div>
          </div>
        )}
      </div>
    </MemberShell>
  );
}

export default function OrdersPage() {
  return (
    <Suspense fallback={<div className="p-8 text-center text-brand-muted">Loading orders...</div>}>
      <OrdersListContent />
    </Suspense>
  );
}
