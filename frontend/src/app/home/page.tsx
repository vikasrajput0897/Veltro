'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import {
  Eye,
  EyeOff,
  ArrowRight,
  ShieldCheck,
  Clock,
  AlertCircle,
  Wallet,
  Lock,
  Landmark,
  CheckCircle2,
  QrCode,
  FileCheck2,
} from 'lucide-react';
import {
  formatKycStatusLabel,
  kycBadgeClass,
  MemberShell,
  useBalanceVisibility,
  useMemberProfile,
} from '@/components/MemberShell';
import { useOnlineStatus } from '@/lib/api-client';

function formatCountdown(deadlineIso: string | null, nowMs: number): string | null {
  if (!deadlineIso) return null;
  const diffSec = Math.floor((new Date(deadlineIso).getTime() - nowMs) / 1000);
  if (diffSec <= 0) return 'Deadline elapsed';
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  return `${mins}m ${String(secs).padStart(2, '0')}s`;
}

export default function HomePage() {
  const { data, loading, error, reload } = useMemberProfile({ redirectToLoginOn401: true });
  const online = useOnlineStatus();
  const { hideBalances, toggleHideBalances } = useBalanceVisibility();
  const [nowMs, setNowMs] = useState(Date.now());
  const financialDisabled = !online || Boolean(error);

  useEffect(() => {
    const hasDeadline = data?.active_orders?.some((o) => Boolean(o.deadline) && o.state === 'AWAITING_PAYMENT');
    if (!hasDeadline) return;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [data]);

  return (
    <MemberShell meData={data} meError={error} onRetryMe={reload}>
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-slate-50">
              {data ? `Welcome back, ${data.user.display_name}` : 'Dashboard'}
            </h1>
            <p className="mt-0.5 text-sm text-brand-muted">
              TRC-20 custody balances, active INR orders, and verification rails.
            </p>
          </div>
          {data && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex min-h-[44px] items-center rounded-xl border border-brand-border bg-brand-surface px-3.5 font-mono text-xs font-medium text-slate-300">
                {data.user.public_ref}
              </span>
              <Link
                href="/account"
                className={`inline-flex min-h-[44px] items-center gap-2 rounded-xl border px-3.5 text-sm font-medium transition ${kycBadgeClass(data.user.kyc_status)}`}
              >
                <ShieldCheck className="h-4 w-4" />
                Verification: {formatKycStatusLabel(data.user.kyc_status)}
              </Link>
            </div>
          )}
        </div>

        {/* Action-Required Priority Section (Always above wallet & promos) */}
        {data && data.active_orders.length > 0 && (
          <section aria-label="Orders requiring action" className="space-y-3">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-amber-400">
              Action Required · Open Orders ({data.active_orders.length})
            </h2>
            <div className="grid gap-3">
              {data.active_orders.map((ord) => {
                const countdown =
                  ord.state === 'AWAITING_PAYMENT' && ord.deadline
                    ? formatCountdown(ord.deadline, nowMs)
                    : null;
                const actionPrompt =
                  ord.state === 'PAYMENT_REPORTED' && ord.role === 'SELLER'
                    ? 'Inspect bank statement & authorize release'
                    : ord.state === 'AWAITING_PAYMENT' && ord.role === 'BUYER'
                      ? 'Remit INR & submit UTR reference'
                      : ord.state === 'DISPUTED'
                        ? 'Dispute under staff review'
                        : `Order ${ord.state.replace(/_/g, ' ').toLowerCase()}`;

                return (
                  <Link
                    key={ord.id}
                    href={`/orders/${ord.id}`}
                    className="flex min-h-[76px] flex-wrap items-center justify-between gap-4 rounded-2xl border border-brand-border border-l-2 border-l-amber-400 bg-brand-surface p-4 transition hover:border-[#2A3548] hover:bg-brand-elevated"
                  >
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-sm font-semibold text-slate-100">
                          {ord.order_id}
                        </span>
                        <span className="rounded-full border border-brand-border bg-brand-elevated px-2.5 py-0.5 text-xs font-medium text-slate-200">
                          {ord.state}
                        </span>
                        <span className="rounded-full border border-brand-border bg-brand-canvas px-2.5 py-0.5 text-xs font-medium text-brand-muted">
                          {ord.role}
                        </span>
                      </div>
                      <div className="text-sm text-brand-muted">
                        <span className="font-medium text-slate-200">{actionPrompt}</span> ·{' '}
                        <strong className="font-mono tabular-nums text-slate-100">
                          {ord.quantity} USDT
                        </strong>
                        {countdown && (
                          <span className="ml-2 inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-0.5 font-mono text-xs font-semibold tabular-nums text-amber-300">
                            <Clock className="h-3.5 w-3.5" />
                            {countdown}
                          </span>
                        )}
                      </div>
                    </div>
                    <span className="inline-flex min-h-[44px] w-full items-center justify-center gap-1.5 rounded-xl bg-emerald-500 px-4 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400 sm:w-auto">
                      Open Order
                      <ArrowRight className="h-4 w-4" />
                    </span>
                  </Link>
                );
              })}
            </div>
          </section>
        )}

        {/* Wallet Summary Card */}
        <section className="rounded-2xl border border-brand-border bg-brand-surface p-5 sm:p-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
              <Lock className="h-4 w-4 text-emerald-400" />
              USDT Custody Balances · TRON TRC-20
            </div>
            <button
              type="button"
              onClick={toggleHideBalances}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-brand-border bg-brand-elevated px-3.5 text-xs font-medium text-slate-200 transition hover:bg-[#1F2735]"
            >
              {hideBalances ? <Eye className="h-4 w-4" /> : <EyeOff className="h-4 w-4" />}
              {hideBalances ? 'Show Balances' : 'Hide Balances'}
            </button>
          </div>

          {loading ? (
            <div className="mt-5 h-24 animate-pulse rounded-xl bg-brand-elevated" />
          ) : error || !data ? (
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-sm font-medium text-rose-300">
              <span>Balance unavailable — retry sync. Zero is never substituted for failed fetches.</span>
              <button
                type="button"
                onClick={reload}
                className="min-h-[44px] rounded-xl bg-rose-500 px-4 text-xs font-semibold text-slate-950"
              >
                Retry
              </button>
            </div>
          ) : (
            <div className="mt-5 grid gap-4 sm:grid-cols-3">
              <Link
                href="/wallet?tab=statement&bucket=AVAILABLE"
                className="group min-h-[96px] rounded-xl border border-emerald-500/20 bg-emerald-500/[0.06] p-4 transition hover:border-emerald-500/40 hover:bg-emerald-500/10"
              >
                <div className="flex items-center justify-between text-xs font-semibold uppercase tracking-wider text-emerald-300">
                  <span>Available USDT</span>
                  <span className="rounded border border-emerald-500/25 bg-brand-surface px-1.5 py-0.5 text-[10px]">Ready</span>
                </div>
                <div className="mt-2 font-mono text-2xl font-semibold tabular-nums text-slate-50">
                  {hideBalances ? '••••••' : `${data.balances.available} USDT`}
                </div>
                <div className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-emerald-400 group-hover:text-emerald-300">
                  Open Available ledger <ArrowRight className="h-3.5 w-3.5" />
                </div>
              </Link>

              <Link
                href="/wallet?tab=statement&bucket=RESERVED"
                className="group min-h-[96px] rounded-xl border border-amber-500/20 bg-amber-500/[0.06] p-4 transition hover:border-amber-500/40 hover:bg-amber-500/10"
              >
                <div className="flex items-center justify-between text-xs font-semibold uppercase tracking-wider text-amber-300">
                  <span>Locked / Reserved</span>
                  <span className="rounded border border-amber-500/25 bg-brand-surface px-1.5 py-0.5 text-[10px]">Escrow</span>
                </div>
                <div className="mt-2 font-mono text-2xl font-semibold tabular-nums text-slate-50">
                  {hideBalances ? '••••••' : `${data.balances.reserved} USDT`}
                </div>
                <div className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-amber-300 group-hover:text-amber-200">
                  Open Reserved ledger <ArrowRight className="h-3.5 w-3.5" />
                </div>
              </Link>

              <Link
                href="/wallet?tab=statement&bucket=PENDING_DEPOSIT"
                className="group min-h-[96px] rounded-xl border border-brand-border bg-brand-elevated/60 p-4 transition hover:border-[#2A3548] hover:bg-brand-elevated"
              >
                <div className="flex items-center justify-between text-xs font-semibold uppercase tracking-wider text-brand-muted">
                  <span>Pending Deposits</span>
                  <span className="rounded border border-brand-border bg-brand-surface px-1.5 py-0.5 text-[10px]">Confirming</span>
                </div>
                <div className="mt-2 font-mono text-2xl font-semibold tabular-nums text-slate-50">
                  {hideBalances ? '••••••' : `${data.balances.pending_deposits} USDT`}
                </div>
                <div className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-slate-300 group-hover:text-slate-100">
                  Open Pending ledger <ArrowRight className="h-3.5 w-3.5" />
                </div>
              </Link>
            </div>
          )}

          <div className="mt-6 flex flex-wrap items-center justify-between gap-4 border-t border-brand-border pt-5">
            <div className="flex flex-wrap gap-3">
              <Link
                href="/buy"
                aria-disabled={financialDisabled}
                className={`inline-flex min-h-[48px] items-center gap-2 rounded-xl bg-emerald-500 px-6 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400 ${
                  financialDisabled ? 'pointer-events-none opacity-50' : ''
                }`}
              >
                Buy USDT
                <ArrowRight className="h-4 w-4" />
              </Link>
              <Link
                href="/sell"
                aria-disabled={financialDisabled}
                className={`inline-flex min-h-[48px] items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-6 text-sm font-semibold text-emerald-300 transition hover:bg-emerald-500/20 ${
                  financialDisabled ? 'pointer-events-none opacity-50' : ''
                }`}
              >
                Sell USDT
                <ArrowRight className="h-4 w-4" />
              </Link>
              <Link
                href="/wallet"
                className="inline-flex min-h-[48px] items-center gap-2 rounded-xl border border-brand-border bg-brand-elevated px-5 text-sm font-medium text-slate-200 transition hover:bg-[#1F2735]"
              >
                <Wallet className="h-4 w-4 text-emerald-400" />
                Deposit / Withdraw
              </Link>
            </div>
            <div className="flex flex-wrap gap-4 text-xs font-medium text-brand-muted">
              <span className="inline-flex items-center gap-1.5">
                <QrCode className="h-4 w-4 text-emerald-400" />
                {data ? `${data.payment_methods.filter((m) => m.status === 'ACTIVE').length} verified bank rail(s)` : 'Bank RPD Ready'}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <FileCheck2 className="h-4 w-4 text-emerald-400" />
                {data?.user.totp_enabled ? '2FA TOTP Active' : 'Setup 2FA'}
              </span>
            </div>
          </div>
        </section>

        {data && data.required_actions.length > 0 && (
          <section className="rounded-2xl border border-amber-500/25 bg-amber-500/[0.08] p-5">
            <div className="flex items-start gap-3">
              <AlertCircle className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
              <div className="flex-1">
                <h2 className="font-semibold text-amber-200">Verification Required Before Trading</h2>
                <p className="mt-1 text-sm text-amber-200/80">
                  Pending actions: {data.required_actions.map((a) => a.replace(/_/g, ' ')).join(', ')}.
                </p>
                <Link
                  href="/account"
                  className="mt-3 inline-flex min-h-[44px] items-center rounded-xl bg-amber-500 px-4 text-sm font-semibold text-slate-950 transition hover:bg-amber-400"
                >
                  Open Account Verification
                </Link>
              </div>
            </div>
          </section>
        )}

        {/* Settlement Steps */}
        <section className="space-y-3">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-brand-muted">
            How Escrow Settlement Works
          </h2>
          <div className="grid gap-4 md:grid-cols-3">
            <div className="rounded-2xl border border-brand-border bg-brand-surface p-5">
              <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-emerald-500/25 bg-emerald-500/10 font-mono text-sm font-semibold text-emerald-300">
                1
              </div>
              <h3 className="mt-3 font-semibold text-slate-100">Lock a 30s Quote</h3>
              <p className="mt-1 text-sm text-brand-muted">
                Buyers pick a seller ad under <span className="font-medium text-slate-200">Buy USDT</span> or sellers match a buyer bid under <span className="font-medium text-slate-200">Sell USDT</span>.
              </p>
            </div>
            <div className="rounded-2xl border border-brand-border bg-brand-surface p-5">
              <div className="flex items-center gap-2">
                <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-emerald-500/25 bg-emerald-500/10 font-mono text-sm font-semibold text-emerald-300">
                  2
                </div>
                <Landmark className="h-4 w-4 text-slate-500" />
              </div>
              <h3 className="mt-3 font-semibold text-slate-100">Buyer Remits Direct INR</h3>
              <p className="mt-1 text-sm text-brand-muted">
                While USDT stays locked in custody, buyer transfers INR via UPI, IMPS, or NEFT straight to seller&apos;s bank and submits UTR.
              </p>
            </div>
            <div className="rounded-2xl border border-brand-border bg-brand-surface p-5">
              <div className="flex items-center gap-2">
                <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-emerald-500/25 bg-emerald-500/10 font-mono text-sm font-semibold text-emerald-300">
                  3
                </div>
                <CheckCircle2 className="h-4 w-4 text-emerald-400" />
              </div>
              <h3 className="mt-3 font-semibold text-slate-100">Verify Bank &amp; Release</h3>
              <p className="mt-1 text-sm text-brand-muted">
                Confirm settled INR credit and matched payer name inside your banking app, then
                release via fresh 2FA.
              </p>
            </div>
          </div>
        </section>
      </div>
    </MemberShell>
  );
}
