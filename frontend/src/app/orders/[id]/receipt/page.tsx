'use client';

import React from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { Printer } from 'lucide-react';
import { MemberShell, useMemberProfile } from '@/components/MemberShell';
import { apiFetch } from '@/lib/api-client';

interface ReceiptData {
  receipt_number: string;
  order_id: string;
  rate: string;
  quantity: string;
  seller_fee: string;
  buyer_fee?: string;
  net_received_usdt?: string;
  total_reserved: string;
  withholding_deductions_inr: string;
  expected_inr: string;
  payment_method_type: string;
  seller_account_mask: string | null;
  buyer_account_mask: string | null;
  hold_partner_ref: string | null;
  release_partner_ref: string | null;
  final_status: string;
  created_utc: string | null;
  created_ist: string | null;
  settled_utc: string | null;
  settled_ist: string | null;
}

export default function ReceiptPage() {
  const params = useParams<{ id: string }>();
  const { data: meData, error: meError, reload: reloadMe } = useMemberProfile({
    redirectToLoginOn401: true,
  });

  const receiptQuery = useQuery({
    queryKey: ['receipt', params.id],
    queryFn: () =>
      apiFetch<{ receipt: ReceiptData }>(`/v1/orders/${encodeURIComponent(params.id)}/receipt`),
  });

  const receipt = receiptQuery.data?.receipt ?? null;

  return (
    <MemberShell meData={meData} meError={meError} onRetryMe={reloadMe}>
      <div className="mx-auto max-w-2xl space-y-4">
        <div className="no-print flex items-center justify-between gap-3">
          <Link
            href={`/orders/${params.id}`}
            className="inline-flex min-h-[44px] items-center rounded-xl border border-brand-border bg-brand-surface px-4 text-sm font-medium text-slate-200 hover:bg-brand-elevated"
          >
            ← Back to Order
          </Link>
          <button
            type="button"
            onClick={() => window.print()}
            className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-emerald-500 px-4 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400"
          >
            <Printer className="h-4 w-4" />
            Print / Save PDF
          </button>
        </div>

        {receiptQuery.error ? (
          <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-rose-300">
            {receiptQuery.error instanceof Error ? receiptQuery.error.message : 'Unable to load receipt'}
          </div>
        ) : !receipt ? (
          <div className="h-64 animate-pulse rounded-2xl bg-brand-surface" />
        ) : (
          <div className="space-y-5 rounded-2xl border border-brand-border bg-brand-surface p-6 print:border-slate-300 print:bg-white print:text-slate-900">
            <div className="flex flex-wrap items-start justify-between gap-4 border-b border-brand-border pb-4 print:border-slate-200">
              <div>
                <div className="text-xs font-semibold uppercase tracking-wider text-emerald-400 print:text-emerald-700">
                  Veltro Settlement Receipt
                </div>
                <h1 className="mt-1 font-mono text-xl font-semibold text-slate-50 print:text-slate-900">
                  {receipt.receipt_number}
                </h1>
              </div>
              <span className="rounded-full border border-emerald-500/25 bg-emerald-500/10 px-3 py-1 text-xs font-semibold text-emerald-300 print:border-slate-300 print:bg-slate-100 print:text-slate-900">
                {receipt.final_status}
              </span>
            </div>

            <dl className="grid gap-4 text-sm sm:grid-cols-2">
              <div>
                <dt className="text-xs uppercase tracking-wider text-brand-muted">Order ID</dt>
                <dd className="mt-0.5 font-mono font-semibold text-slate-100 print:text-slate-900">{receipt.order_id}</dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-brand-muted">Payment Method</dt>
                <dd className="mt-0.5 font-semibold text-slate-100 print:text-slate-900">{receipt.payment_method_type}</dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-brand-muted">Created (UTC)</dt>
                <dd className="mt-0.5 font-mono text-xs text-slate-200 tabular-nums print:text-slate-800">{receipt.created_utc}</dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-brand-muted">Created (IST)</dt>
                <dd className="mt-0.5 font-mono text-xs text-slate-200 tabular-nums print:text-slate-800">{receipt.created_ist}</dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-brand-muted">Settled / Updated (UTC)</dt>
                <dd className="mt-0.5 font-mono text-xs text-slate-200 tabular-nums print:text-slate-800">{receipt.settled_utc}</dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-brand-muted">Settled / Updated (IST)</dt>
                <dd className="mt-0.5 font-mono text-xs text-slate-200 tabular-nums print:text-slate-800">{receipt.settled_ist}</dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-brand-muted">Quantity</dt>
                <dd className="mt-0.5 font-mono font-semibold text-slate-100 tabular-nums print:text-slate-900">{receipt.quantity} USDT</dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-brand-muted">Rate</dt>
                <dd className="mt-0.5 font-mono font-semibold text-slate-100 tabular-nums print:text-slate-900">
                  ₹{Number(receipt.rate).toFixed(2)} / USDT
                </dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-brand-muted">Seller Fee</dt>
                <dd className="mt-0.5 font-mono text-slate-200 tabular-nums print:text-slate-800">{receipt.seller_fee} USDT</dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-brand-muted">Buyer Fee (0.50%)</dt>
                <dd className="mt-0.5 font-mono text-slate-200 tabular-nums print:text-slate-800">{receipt.buyer_fee ?? '0.00'} USDT</dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-brand-muted">Net USDT Received</dt>
                <dd className="mt-0.5 font-mono font-semibold text-emerald-300 tabular-nums print:text-slate-900">{receipt.net_received_usdt ?? receipt.quantity} USDT</dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-brand-muted">Total Locked</dt>
                <dd className="mt-0.5 font-mono text-slate-200 tabular-nums print:text-slate-800">{receipt.total_reserved} USDT</dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-brand-muted">Seller Account (Masked)</dt>
                <dd className="mt-0.5 font-mono text-xs text-slate-200 print:text-slate-800">{receipt.seller_account_mask ?? '—'}</dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-brand-muted">Buyer Account (Masked)</dt>
                <dd className="mt-0.5 font-mono text-xs text-slate-200 print:text-slate-800">{receipt.buyer_account_mask ?? '—'}</dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-brand-muted">Withholding Deductions</dt>
                <dd className="mt-0.5 font-mono text-slate-200 tabular-nums print:text-slate-800">₹{receipt.withholding_deductions_inr}</dd>
              </div>
              <div className="flex items-center justify-between rounded-xl border border-emerald-500/25 bg-emerald-500/10 p-3.5 sm:col-span-2 print:border-emerald-400 print:bg-emerald-50">
                <dt className="font-semibold text-slate-100 print:text-slate-900">Expected Net INR</dt>
                <dd className="font-mono text-lg font-semibold text-emerald-300 tabular-nums print:text-emerald-800">
                  ₹{receipt.expected_inr}
                </dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-brand-muted">Custody Hold Ref</dt>
                <dd className="mt-0.5 font-mono text-xs text-slate-300 print:text-slate-700">{receipt.hold_partner_ref ?? '—'}</dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-brand-muted">Custody Release Ref</dt>
                <dd className="mt-0.5 font-mono text-xs text-slate-300 print:text-slate-700">{receipt.release_partner_ref ?? '—'}</dd>
              </div>
            </dl>
            <div className="no-print border-t border-brand-border pt-4 text-right">
              <Link href={`/orders/${params.id}`} className="inline-flex min-h-[44px] items-center rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 text-xs font-semibold text-amber-200 hover:bg-amber-500/20">
                Report an issue
              </Link>
            </div>
          </div>
        )}
      </div>
    </MemberShell>
  );
}
