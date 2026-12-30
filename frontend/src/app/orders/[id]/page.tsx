'use client';

import React, { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams, useSearchParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Download,
  FileText,
  Send,
  ShieldAlert,
  ShieldCheck,
  Upload,
  X,
} from 'lucide-react';
import { MemberShell, useMemberProfile } from '@/components/MemberShell';
import { ChallengeModal } from '@/components/ChallengeModal';
import { apiDownload, apiFetch, newIdempotencyKey, useOnlineStatus } from '@/lib/api-client';

interface OrderDetail {
  id: string;
  order_id: string;
  role: 'SELLER' | 'BUYER' | 'STAFF';
  rate: string;
  quantity: string;
  fee: string;
  reserved: string;
  gross_inr: string;
  withholding_inr: string;
  expected_inr: string;
  state: string;
  version: number;
  deadline: string | null;
  hold_partner_ref: string | null;
  release_partner_ref: string | null;
  cancel_reason: string | null;
  allowed_actions: string[];
  snapshot: {
    payment_method_type: string | null;
    seller_receiving_mask: string | null;
    buyer_paying_mask: string | null;
    buyer_verified_name: string | null;
  };
  bank_instructions: {
    method_type: string;
    beneficiary_name: string;
    account_details: string;
  } | null;
  payment_claim: {
    bank_ref?: string | null;
    bank_ref_mask: string;
    reported_at: string;
    reported_utc?: string | null;
    reported_ist?: string | null;
  } | null;
  buyer: { public_ref: string; verified_name: string };
  seller: { public_ref: string; verified_name: string };
  payment_proofs: Array<{
    id: string;
    filename: string;
    mime_type: string;
    size_bytes: number;
    scan_state: string;
    created_at: string;
    created_utc?: string;
    created_ist?: string;
  }>;
  messages: Array<{ id: string; sender_role: string; is_mine: boolean; body: string; created_at: string }>;
  disputes: Array<{
    id: string;
    case_ref: string;
    reason: string;
    status: string;
    narrative: string;
    reference: string | null;
    resolution_summary: string | null;
    appeal_instructions: string | null;
    evidence: Array<{ id: string; filename: string; mime_type?: string; size_bytes?: number; scan_state: string }>;
  }>;
}

const TIMELINE_STEPS = [
  { key: 'RESERVING', label: 'Reserving Custody', desc: 'Atomic USDT lock & partner hold' },
  { key: 'AWAITING_PAYMENT', label: 'Awaiting INR Transfer', desc: 'Buyer remits INR to verified seller bank' },
  { key: 'PAYMENT_REPORTED', label: 'Payment Reported', desc: 'UTR logged; seller verifies bank statement' },
  { key: 'RELEASING', label: 'Releasing USDT', desc: 'Custody settlement transfer in progress' },
  { key: 'COMPLETED', label: 'Completed', desc: 'Escrow settled & receipt finalized' },
];

function scanBadgeClass(scanState: string): string {
  if (scanState === 'CLEAN') return 'border-emerald-500/25 bg-emerald-500/10 text-emerald-300';
  if (scanState === 'QUARANTINED') return 'border-rose-500/25 bg-rose-500/10 text-rose-300';
  return 'border-amber-500/25 bg-amber-500/10 text-amber-300';
}

function OrderDetailContent() {
  const params = useParams<{ id: string }>();
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();
  const orderId = params.id;
  const returnTo = searchParams.get('returnTo');
  const backHref = returnTo && returnTo.startsWith('/orders') ? returnTo : '/orders';

  const { data: meData, error: meError, reload: reloadMe } = useMemberProfile({
    redirectToLoginOn401: true,
  });
  const online = useOnlineStatus();
  const staleOrOffline = !online || Boolean(meError);

  const [bankRef, setBankRef] = useState('');
  const [proofFile, setProofFile] = useState<File | null>(null);
  const [uploadingProof, setUploadingProof] = useState(false);
  const [cancelReason, setCancelReason] = useState('Buyer changed mind before payment');
  const [releaseModalOpen, setReleaseModalOpen] = useState(false);
  const [chkAmount, setChkAmount] = useState(false);
  const [chkPayer, setChkPayer] = useState(false);
  const [releaseChallengeOpen, setReleaseChallengeOpen] = useState(false);
  const [releaseIdemKey, setReleaseIdemKey] = useState(() => newIdempotencyKey('rel'));
  const [chatText, setChatText] = useState('');

  const [disputeDrawerOpen, setDisputeDrawerOpen] = useState(false);
  const [disputeCategory, setDisputeCategory] = useState('MISSING_CREDIT');
  const [disputeReference, setDisputeReference] = useState('');
  const [disputeNarrative, setDisputeNarrative] = useState('');
  const [queuedFile, setQueuedFile] = useState<File | null>(null);

  const [actionErr, setActionErr] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(Date.now());

  const orderQuery = useQuery({
    queryKey: ['order', orderId],
    queryFn: () => apiFetch<OrderDetail>(`/v1/orders/${encodeURIComponent(orderId)}`),
    refetchInterval: 4000,
  });

  useEffect(() => {
    if (orderQuery.data?.state !== 'AWAITING_PAYMENT') return;
    const t = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, [orderQuery.data?.state]);

  const paidMutation = useMutation({
    mutationFn: async () => {
      const paidRes = await apiFetch(`/v1/orders/${orderQuery.data!.id}/paid`, {
        method: 'POST',
        idempotencyKey: newIdempotencyKey('paid'),
        body: JSON.stringify({ bank_ref: bankRef.trim(), expected_version: orderQuery.data!.version }),
      });
      let proofUploadError: string | null = null;
      if (proofFile) {
        try {
          const form = new FormData();
          form.append('file', proofFile);
          await apiFetch(`/v1/orders/${orderQuery.data!.id}/payment-proof`, {
            method: 'POST',
            body: form,
          });
        } catch (err) {
          proofUploadError =
            err instanceof Error
              ? `Payment marked as paid, but proof upload failed (${err.message}). Re-upload below.`
              : 'Payment marked as paid, but proof upload failed. Re-upload below.';
        }
      }
      return { paidRes, proofUploadError };
    },
    onSuccess: ({ proofUploadError }) => {
      setBankRef('');
      setProofFile(null);
      setActionErr(proofUploadError);
      void queryClient.invalidateQueries({ queryKey: ['order', orderId] });
      reloadMe();
    },
    onError: (e) => setActionErr(e instanceof Error ? e.message : 'Failed to report payment'),
  });

  const cancelMutation = useMutation({
    mutationFn: () =>
      apiFetch(`/v1/orders/${orderQuery.data!.id}/cancel`, {
        method: 'POST',
        idempotencyKey: newIdempotencyKey('can'),
        body: JSON.stringify({ reason: cancelReason, expected_version: orderQuery.data!.version }),
      }),
    onSuccess: () => {
      setActionErr(null);
      void queryClient.invalidateQueries({ queryKey: ['order', orderId] });
      reloadMe();
    },
    onError: (e) => setActionErr(e instanceof Error ? e.message : 'Cancel failed'),
  });

  const releaseMutation = useMutation({
    mutationFn: (challengeId: string) =>
      apiFetch(`/v1/orders/${orderQuery.data!.id}/release`, {
        method: 'POST',
        idempotencyKey: releaseIdemKey,
        body: JSON.stringify({
          challenge_id: challengeId,
          expected_version: orderQuery.data!.version,
          confirmed_settled_amount: chkAmount,
          confirmed_payer_match: chkPayer,
          simulate_behavior: 'NORMAL',
        }),
      }),
    onSuccess: () => {
      setReleaseIdemKey(newIdempotencyKey('rel'));
      setReleaseModalOpen(false);
      setActionErr(null);
      void queryClient.invalidateQueries({ queryKey: ['order', orderId] });
      reloadMe();
    },
    onError: (e) => setActionErr(e instanceof Error ? e.message : 'Release failed'),
  });

  const chatMutation = useMutation({
    mutationFn: (body: string) =>
      apiFetch(`/v1/orders/${orderQuery.data!.id}/messages`, {
        method: 'POST',
        body: JSON.stringify({ body }),
      }),
    onSuccess: () => {
      setChatText('');
      setActionErr(null);
      void queryClient.invalidateQueries({ queryKey: ['order', orderId] });
    },
    onError: (e) => setActionErr(e instanceof Error ? e.message : 'Message failed'),
  });

  const disputeMutation = useMutation({
    mutationFn: async () => {
      const created = await apiFetch<{ id: string }>(`/v1/orders/${orderQuery.data!.id}/disputes`, {
        method: 'POST',
        idempotencyKey: newIdempotencyKey('dsp'),
        body: JSON.stringify({
          category: disputeCategory,
          narrative: disputeNarrative,
          reference: disputeReference.trim() || undefined,
        }),
      });
      if (queuedFile) {
        const form = new FormData();
        form.append('file', queuedFile);
        await apiFetch(`/v1/disputes/${created.id}/evidence`, {
          method: 'POST',
          body: form,
        });
      }
      return created;
    },
    onSuccess: () => {
      setDisputeDrawerOpen(false);
      setDisputeNarrative('');
      setDisputeReference('');
      setQueuedFile(null);
      setActionErr(null);
      void queryClient.invalidateQueries({ queryKey: ['order', orderId] });
      reloadMe();
    },
    onError: (e) => setActionErr(e instanceof Error ? e.message : 'Dispute submission failed'),
  });

  async function handlePaymentProofUpload(targetOrderId: string, file: File) {
    setActionErr(null);
    if (file.size > 10 * 1024 * 1024) {
      setActionErr('Payment proof file exceeds maximum 10 MB limit.');
      return;
    }
    setUploadingProof(true);
    const form = new FormData();
    form.append('file', file);
    try {
      await apiFetch(`/v1/orders/${targetOrderId}/payment-proof`, { method: 'POST', body: form });
      void queryClient.invalidateQueries({ queryKey: ['order', orderId] });
    } catch (e) {
      setActionErr(e instanceof Error ? e.message : 'Payment proof upload failed');
    } finally {
      setUploadingProof(false);
    }
  }

  async function handleEvidenceUpload(caseId: string, file: File) {
    setActionErr(null);
    if (file.size > 10 * 1024 * 1024) {
      setActionErr('Evidence file exceeds maximum 10 MB limit.');
      return;
    }
    const form = new FormData();
    form.append('file', file);
    try {
      await apiFetch(`/v1/disputes/${caseId}/evidence`, { method: 'POST', body: form });
      void queryClient.invalidateQueries({ queryKey: ['order', orderId] });
    } catch (e) {
      setActionErr(e instanceof Error ? e.message : 'Upload failed');
    }
  }

  const order = orderQuery.data ?? null;
  const countdownSec =
    order?.state === 'AWAITING_PAYMENT' && order.deadline
      ? Math.max(0, Math.floor((new Date(order.deadline).getTime() - nowMs) / 1000))
      : null;
  const stepIdx = order ? TIMELINE_STEPS.findIndex((s) => s.key === order.state) : -1;

  return (
    <MemberShell meData={meData} meError={meError} onRetryMe={reloadMe}>
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Link
            href={backHref}
            className="inline-flex min-h-[44px] items-center rounded-xl border border-brand-border bg-brand-surface px-4 text-sm font-medium text-slate-200 hover:bg-brand-elevated"
          >
            ← Back to Orders
          </Link>
          {order && (
            <div className="flex flex-wrap items-center gap-2">
              {order.allowed_actions.includes('OPEN_DISPUTE') && (
                <button
                  type="button"
                  disabled={staleOrOffline}
                  onClick={() => setDisputeDrawerOpen(true)}
                  className="inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 text-sm font-medium text-amber-200 transition hover:bg-amber-500/20 disabled:opacity-50"
                >
                  <ShieldAlert className="h-4 w-4 text-amber-400" />
                  Appeal / Open Dispute
                </button>
              )}
              <Link
                href={`/orders/${order.id}/receipt`}
                className="inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-brand-border bg-brand-surface px-4 text-sm font-medium text-slate-200 hover:bg-brand-elevated"
              >
                <FileText className="h-4 w-4 text-emerald-400" />
                Receipt (UTC &amp; IST)
              </Link>
            </div>
          )}
        </div>

        {orderQuery.isLoading ? (
          <div className="h-64 animate-pulse rounded-2xl bg-brand-surface" />
        ) : orderQuery.error || !order ? (
          <div className="rounded-2xl border border-rose-500/30 bg-rose-500/10 p-5 text-rose-300">
            {orderQuery.error?.message ?? 'Order not found'}
          </div>
        ) : (
          <>
            {/* Order Header & Locked Quote Terms */}
            <section className="space-y-5 rounded-2xl border border-brand-border bg-brand-surface p-5 sm:p-6">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h1 className="font-mono text-xl font-semibold text-slate-50">{order.order_id}</h1>
                    <span
                      className={`rounded-full border px-3 py-1 text-xs font-semibold ${
                        order.state === 'COMPLETED'
                          ? 'border-emerald-500/25 bg-emerald-500/10 text-emerald-300'
                          : order.state === 'DISPUTED' || order.state === 'FAILED'
                            ? 'border-rose-500/25 bg-rose-500/10 text-rose-300'
                            : 'border-amber-500/25 bg-amber-500/10 text-amber-300'
                      }`}
                    >
                      {order.state}
                    </span>
                    <span className="rounded-full border border-brand-border bg-brand-elevated px-2.5 py-1 text-xs font-medium text-slate-300">
                      Role: {order.role} · v{order.version}
                    </span>
                  </div>
                  <p className="mt-1.5 text-sm text-brand-muted">
                    Seller: <strong className="text-slate-200">{order.seller.verified_name}</strong> ({order.seller.public_ref}) ·{' '}
                    Buyer: <strong className="text-slate-200">{order.buyer.verified_name}</strong> ({order.buyer.public_ref})
                  </p>
                </div>

                {countdownSec !== null && (
                  <div className="inline-flex items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-2 font-mono text-sm font-semibold tabular-nums text-amber-300">
                    <Clock className="h-4 w-4" />
                    Deadline: {Math.floor(countdownSec / 60)}m {String(countdownSec % 60).padStart(2, '0')}s
                  </div>
                )}
              </div>

              <div className="grid gap-3 rounded-xl border border-brand-border bg-brand-elevated/60 p-4 sm:grid-cols-4">
                <div>
                  <div className="text-xs font-medium text-brand-muted">Quantity</div>
                  <div className="font-mono text-base font-semibold tabular-nums text-slate-100">
                    {order.quantity} USDT
                  </div>
                </div>
                <div>
                  <div className="text-xs font-medium text-brand-muted">Seller Fee</div>
                  <div className="font-mono text-base font-semibold tabular-nums text-slate-100">
                    {order.fee} USDT
                  </div>
                </div>
                <div>
                  <div className="text-xs font-medium text-brand-muted">Fixed Rate</div>
                  <div className="font-mono text-base font-semibold tabular-nums text-slate-100">
                    ₹{Number(order.rate).toFixed(2)}
                  </div>
                </div>
                <div>
                  <div className="text-xs font-medium text-brand-muted">Expected INR</div>
                  <div className="font-mono text-base font-semibold text-emerald-300 tabular-nums">
                    ₹{order.expected_inr}
                  </div>
                </div>
              </div>
            </section>

            {actionErr && (
              <div
                role="alert"
                className="flex items-center justify-between gap-3 rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-sm font-medium text-rose-300"
              >
                <span>{actionErr}</span>
                <button
                  type="button"
                  onClick={() => void orderQuery.refetch()}
                  className="min-h-[44px] rounded-xl bg-rose-500 px-3 text-xs font-semibold text-slate-950"
                >
                  Refresh
                </button>
              </div>
            )}

            <div className="grid gap-6 lg:grid-cols-12">
              {/* Vertical Status Timeline */}
              <section className="rounded-2xl border border-brand-border bg-brand-surface p-5 lg:col-span-5">
                <h2 className="text-xs font-semibold uppercase tracking-wider text-brand-muted">
                  Order State Timeline
                </h2>
                <ol className="mt-4 space-y-4">
                  {TIMELINE_STEPS.map((st, idx) => {
                    const reached = stepIdx >= idx;
                    const current = order.state === st.key;
                    return (
                      <li key={st.key} className="relative flex items-start gap-3">
                        <span
                          className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border text-xs font-semibold ${
                            current
                              ? 'border-emerald-400 bg-emerald-500 text-slate-950'
                              : reached
                                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                                : 'border-brand-border bg-brand-elevated text-slate-500'
                          }`}
                        >
                          {reached ? '✓' : idx + 1}
                        </span>
                        <div>
                          <div
                            className={`text-sm font-semibold ${
                              current
                                ? 'text-emerald-300'
                                : reached
                                  ? 'text-slate-100'
                                  : 'text-slate-500'
                            }`}
                          >
                            {st.label}
                          </div>
                          <div className="text-xs text-brand-muted">{st.desc}</div>
                        </div>
                      </li>
                    );
                  })}
                  {['CANCELLED', 'EXPIRED', 'DISPUTED', 'FAILED'].includes(order.state) && (
                    <li className="flex items-start gap-3 rounded-xl border border-rose-500/25 bg-rose-500/10 p-3">
                      <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-rose-400" />
                      <div>
                        <div className="text-sm font-semibold text-rose-300">{order.state}</div>
                        <div className="text-xs text-rose-200/80">
                          {order.cancel_reason ?? 'Order requires review or reached terminal exception state.'}
                        </div>
                      </div>
                    </li>
                  )}
                </ol>
              </section>

              {/* Primary Action Panel */}
              <section className="space-y-4 rounded-2xl border border-brand-border bg-brand-surface p-5 sm:p-6 lg:col-span-7">
                <h2 className="text-lg font-semibold text-slate-100">Next Action</h2>

                {order.state === 'RESERVING' && (
                  <div className="rounded-xl border border-amber-500/25 bg-amber-500/10 p-4 text-sm text-amber-200">
                    <strong>RESERVING:</strong> Reserving {order.reserved} USDT with custody partner before exposing bank instructions...
                  </div>
                )}

                {order.role === 'BUYER' && order.state === 'AWAITING_PAYMENT' && (
                  <div className="space-y-4">
                    {order.bank_instructions && (
                      <div className="space-y-1.5 rounded-xl border border-emerald-500/25 bg-emerald-500/10 p-4">
                        <div className="text-xs font-semibold uppercase tracking-wider text-emerald-300">
                          Transfer Exactly ₹{order.expected_inr} via {order.bank_instructions.method_type}
                        </div>
                        <div className="text-sm text-slate-200">
                          Beneficiary: <strong className="text-slate-50">{order.bank_instructions.beneficiary_name}</strong>
                        </div>
                        <div className="font-mono text-base font-semibold text-slate-50">
                          {order.bank_instructions.account_details}
                        </div>
                      </div>
                    )}

                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        paidMutation.mutate();
                      }}
                      className="space-y-3"
                    >
                      <div>
                        <label htmlFor="utr-ref" className="block text-xs font-medium uppercase tracking-wider text-brand-muted">
                          Bank Transfer Reference / UTR Number
                        </label>
                        <input
                          id="utr-ref"
                          type="text"
                          placeholder="UTR435298104412"
                          value={bankRef}
                          onChange={(e) => setBankRef(e.target.value)}
                          required
                          minLength={4}
                          className="mt-1.5 min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-3 font-mono text-slate-100 placeholder-slate-500"
                        />
                      </div>
                      <div>
                        <span className="block text-xs font-medium uppercase tracking-wider text-brand-muted">
                          Payment Proof Screenshot / Receipt (PDF, JPEG, PNG ≤ 10 MB)
                        </span>
                        <label className="mt-1.5 flex min-h-[44px] cursor-pointer items-center justify-center gap-2 rounded-xl border border-dashed border-[#2A3548] bg-brand-elevated px-4 py-2.5 text-sm font-medium text-slate-200 transition hover:bg-[#1F2735]">
                          <Upload className="h-4 w-4 text-emerald-400" />
                          <span className="truncate">{proofFile ? proofFile.name : 'Attach UPI / IMPS / Bank receipt (recommended)'}</span>
                          <input
                            type="file"
                            accept=".pdf,.jpg,.jpeg,.png"
                            className="sr-only"
                            onChange={(e) => {
                              const f = e.target.files?.[0] ?? null;
                              if (f && f.size > 10 * 1024 * 1024) {
                                setActionErr('Payment proof file must be 10 MB or smaller.');
                                return;
                              }
                              setProofFile(f);
                            }}
                          />
                        </label>
                      </div>
                      <div>
                        <label htmlFor="cancel-rsn" className="block text-xs font-medium uppercase tracking-wider text-brand-muted">
                          Cancellation reason (if cancelling before payment)
                        </label>
                        <input
                          id="cancel-rsn"
                          type="text"
                          value={cancelReason}
                          onChange={(e) => setCancelReason(e.target.value)}
                          className="mt-1.5 min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-3 text-sm text-slate-100"
                        />
                      </div>
                      <div className="flex flex-wrap gap-3">
                        <button
                          type="submit"
                          disabled={paidMutation.isPending || staleOrOffline}
                          className="min-h-[44px] flex-1 rounded-xl bg-emerald-500 px-5 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400 disabled:opacity-50"
                        >
                          I Have Paid ₹{order.expected_inr}
                        </button>
                        <button
                          type="button"
                          onClick={() => cancelMutation.mutate()}
                          disabled={cancelMutation.isPending || staleOrOffline}
                          className="min-h-[44px] rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 text-sm font-medium text-rose-300 transition hover:bg-rose-500/20 disabled:opacity-50"
                        >
                          Cancel Order
                        </button>
                      </div>
                    </form>
                  </div>
                )}

                {order.role === 'SELLER' && order.state === 'AWAITING_PAYMENT' && (
                  <div className="rounded-xl border border-brand-border bg-brand-elevated p-4 text-sm text-slate-200">
                    Your <strong className="font-mono text-slate-50">{order.reserved} USDT</strong> is locked in custody. Waiting for verified buyer{' '}
                    <strong className="text-slate-50">{order.buyer.verified_name}</strong> to transfer ₹{order.expected_inr}.
                  </div>
                )}

                {order.role === 'BUYER' && order.state === 'PAYMENT_REPORTED' && (
                  <div className="space-y-3 rounded-xl border border-emerald-500/25 bg-emerald-500/10 p-4 text-sm text-slate-100">
                    <div className="space-y-1">
                      <div className="font-semibold text-emerald-300">Payment Claim Submitted</div>
                      <div>
                        Reference: <code className="font-mono font-semibold text-slate-50">{order.payment_claim?.bank_ref ?? order.payment_claim?.bank_ref_mask}</code>
                      </div>
                      <div className="text-xs text-brand-muted">
                        Submitted: {order.payment_claim?.reported_utc} · {order.payment_claim?.reported_ist}
                      </div>
                      <div className="text-xs text-brand-muted">
                        Automatic expiry stopped while seller verifies settled bank credit.
                      </div>
                    </div>

                    <div className="border-t border-emerald-500/20 pt-3">
                      <label className="inline-flex min-h-[44px] cursor-pointer items-center gap-2 rounded-xl border border-brand-border bg-brand-surface px-3.5 text-xs font-semibold text-slate-100 transition hover:bg-brand-elevated">
                        <Upload className="h-4 w-4 text-emerald-400" />
                        <span>{uploadingProof ? 'Uploading Proof...' : 'Upload Additional Payment Proof (PDF/JPEG/PNG ≤10MB)'}</span>
                        <input
                          type="file"
                          accept=".pdf,.jpg,.jpeg,.png"
                          className="sr-only"
                          disabled={uploadingProof || staleOrOffline}
                          onChange={(e) => {
                            const f = e.target.files?.[0];
                            if (f) void handlePaymentProofUpload(order.id, f);
                          }}
                        />
                      </label>
                    </div>
                  </div>
                )}

                {order.role === 'SELLER' && order.state === 'PAYMENT_REPORTED' && (
                  <div className="space-y-4">
                    <div className="space-y-1.5 rounded-xl border border-amber-500/25 bg-amber-500/10 p-4 text-sm text-amber-100">
                      <div className="font-semibold text-amber-300">Buyer Payment Reported</div>
                      <div>
                        Expected INR: <strong className="font-mono tabular-nums text-slate-50">₹{order.expected_inr}</strong> · Verified Buyer:{' '}
                        <strong className="text-slate-50">{order.snapshot.buyer_verified_name}</strong>
                      </div>
                      <div>
                        Transfer Reference / UTR:{' '}
                        <code className="rounded border border-brand-border bg-brand-surface px-2 py-0.5 font-mono font-semibold text-slate-100">
                          {order.payment_claim?.bank_ref ?? order.payment_claim?.bank_ref_mask}
                        </code>
                      </div>
                      <div className="text-xs text-amber-200/80">
                        Timestamp: {order.payment_claim?.reported_utc ?? ''} ({order.payment_claim?.reported_ist ?? ''})
                      </div>
                      <p className="pt-1 text-xs font-medium italic text-amber-200">
                        Evidence only—verify credit directly in your bank account.
                      </p>
                    </div>

                    <button
                      type="button"
                      disabled={releaseMutation.isPending || staleOrOffline}
                      onClick={() => {
                        setChkAmount(false);
                        setChkPayer(false);
                        setReleaseModalOpen(true);
                      }}
                      className="flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-5 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400 disabled:opacity-50"
                    >
                      <ShieldCheck className="h-5 w-5" />
                      Verify Credit &amp; Authorize Release
                    </button>
                  </div>
                )}

                {order.state === 'RELEASING' && (
                  <div className="rounded-xl border border-amber-500/25 bg-amber-500/10 p-4 text-sm text-amber-200">
                    <strong>RELEASING:</strong> Release instruction recorded; awaiting final custody transfer confirmation...
                  </div>
                )}

                {order.state === 'COMPLETED' && (
                  <div className="space-y-2.5 rounded-xl border border-emerald-500/25 bg-emerald-500/10 p-4 text-sm text-slate-100">
                    <div className="flex items-center gap-2 font-semibold text-emerald-300">
                      <CheckCircle2 className="h-5 w-5" />
                      COMPLETED — Escrow Settled ({order.release_partner_ref})
                    </div>
                    <Link
                      href={`/orders/${order.id}/receipt`}
                      className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-emerald-500 px-4 text-xs font-semibold text-slate-950 transition hover:bg-emerald-400"
                    >
                      <FileText className="h-4 w-4" />
                      View Printable Receipt (UTC &amp; IST)
                    </Link>
                  </div>
                )}

                {(order.state === 'CANCELLED' || order.state === 'EXPIRED') && (
                  <div className="space-y-3 rounded-xl border border-brand-border bg-brand-elevated p-4 text-sm text-slate-200">
                    <div className="font-semibold">
                      {order.state}: {order.cancel_reason ?? 'No active reservation remains.'}
                    </div>
                    {order.role === 'BUYER' && (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          paidMutation.mutate();
                        }}
                        className="space-y-2 border-t border-brand-border pt-3"
                      >
                        <div className="text-xs font-medium text-brand-muted">
                          Already sent INR? Submit UTR to open an urgent recovery case:
                        </div>
                        <div className="flex flex-wrap gap-2">
                          <input
                            type="text"
                            placeholder="Late UTR / Bank Ref"
                            value={bankRef}
                            onChange={(e) => setBankRef(e.target.value)}
                            required
                            minLength={4}
                            className="min-h-[44px] flex-1 rounded-xl border border-brand-border bg-brand-surface px-3 font-mono text-sm text-slate-100 placeholder-slate-500"
                          />
                          <button
                            type="submit"
                            disabled={paidMutation.isPending || staleOrOffline}
                            className="min-h-[44px] rounded-xl bg-amber-500 px-4 text-xs font-semibold text-slate-950"
                          >
                            Report Late Payment
                          </button>
                        </div>
                      </form>
                    )}
                  </div>
                )}

                {order.state === 'DISPUTED' && (
                  <div className="space-y-3 rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-sm text-rose-300">
                    <div>
                      <strong>DISPUTED:</strong> Unresolved USDT remains frozen in custody pending dual-controlled review.
                    </div>
                    {order.role === 'BUYER' && (
                      <label className="inline-flex min-h-[44px] cursor-pointer items-center gap-2 rounded-xl border border-brand-border bg-brand-surface px-3.5 text-xs font-semibold text-slate-100 transition hover:bg-brand-elevated">
                        <Upload className="h-4 w-4 text-emerald-400" />
                        <span>{uploadingProof ? 'Uploading Proof...' : 'Upload Payment Proof'}</span>
                        <input
                          type="file"
                          accept=".pdf,.jpg,.jpeg,.png"
                          className="sr-only"
                          disabled={uploadingProof || staleOrOffline}
                          onChange={(e) => {
                            const f = e.target.files?.[0];
                            if (f) void handlePaymentProofUpload(order.id, f);
                          }}
                        />
                      </label>
                    )}
                  </div>
                )}

                {order.payment_proofs.length > 0 && (
                  <div className="space-y-2 border-t border-brand-border pt-4">
                    <div className="text-xs font-semibold uppercase tracking-wider text-brand-muted">
                      Shared Payment Proof ({order.payment_proofs.length})
                    </div>
                    <ul className="space-y-2 text-sm">
                      {order.payment_proofs.map((proof) => (
                        <li
                          key={proof.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-brand-border bg-brand-elevated/60 px-3 py-2"
                        >
                          <button
                            type="button"
                            disabled={proof.scan_state === 'QUARANTINED'}
                            onClick={() =>
                              void apiDownload(
                                `/v1/orders/${order.id}/payment-proof/${proof.id}`,
                                proof.filename
                              )
                            }
                            className="inline-flex min-h-[36px] items-center gap-1.5 font-medium text-emerald-400 underline disabled:text-slate-500 disabled:no-underline"
                          >
                            <Download className="h-3.5 w-3.5" />
                            <span>{proof.filename}</span>
                          </button>
                          <div className="flex items-center gap-2 text-xs text-brand-muted">
                            <span className="font-mono tabular-nums">{(proof.size_bytes / 1024).toFixed(1)} KB</span>
                            <span className={`rounded-full border px-2.5 py-0.5 font-mono font-semibold ${scanBadgeClass(proof.scan_state)}`}>
                              {proof.scan_state}
                            </span>
                          </div>
                        </li>
                      ))}
                    </ul>
                    <p className="text-[11px] italic text-brand-muted">
                      Encrypted &amp; scanned payment receipts are evidence only—verify settled INR directly in your bank account.
                    </p>
                  </div>
                )}
              </section>
            </div>

            {order.disputes.length > 0 && (
              <section className="space-y-4 rounded-2xl border border-amber-500/30 bg-brand-surface p-6">
                <h2 className="text-lg font-semibold text-slate-100">Dispute Cases &amp; Evidence</h2>
                {order.disputes.map((d) => (
                  <div key={d.id} className="space-y-3 rounded-xl border border-brand-border bg-brand-elevated/50 p-4">
                    <div className="flex flex-wrap justify-between gap-2">
                      <span className="font-mono text-sm font-semibold text-slate-100">
                        {d.case_ref} · {d.reason}
                      </span>
                      <span className="rounded-full border border-amber-500/25 bg-amber-500/10 px-2.5 py-0.5 text-xs font-semibold text-amber-300">
                        {d.status}
                      </span>
                    </div>
                    {d.reference && (
                      <div className="text-xs text-brand-muted">
                        Reference: <code className="font-mono font-semibold text-slate-200">{d.reference}</code>
                      </div>
                    )}
                    <p className="text-sm text-slate-200">{d.narrative}</p>
                    {d.resolution_summary && (
                      <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/10 p-3 text-sm text-slate-100">
                        <strong className="text-emerald-300">Outcome:</strong> {d.resolution_summary}
                        {d.appeal_instructions && (
                          <div className="mt-1 text-xs text-brand-muted">{d.appeal_instructions}</div>
                        )}
                      </div>
                    )}
                    <label className="inline-flex min-h-[44px] cursor-pointer items-center gap-2 rounded-xl border border-brand-border bg-brand-surface px-3.5 text-sm font-medium text-slate-200 transition hover:bg-brand-elevated">
                      <Upload className="h-4 w-4 text-emerald-400" />
                      <span>Upload Redacted Evidence (PDF/JPEG/PNG ≤10MB)</span>
                      <input
                        type="file"
                        accept=".pdf,.jpg,.jpeg,.png"
                        className="sr-only"
                        onChange={(e) => {
                          const f = e.target.files?.[0];
                          if (f) void handleEvidenceUpload(d.id, f);
                        }}
                      />
                    </label>
                    {d.evidence.length > 0 && (
                      <ul className="space-y-2 text-sm">
                        {d.evidence.map((ev) => (
                          <li
                            key={ev.id}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-brand-border bg-brand-surface px-3 py-2"
                          >
                            <button
                              type="button"
                              disabled={ev.scan_state === 'QUARANTINED'}
                              onClick={() => void apiDownload(`/v1/evidence/${ev.id}`, ev.filename)}
                              className="inline-flex min-h-[36px] items-center gap-1.5 font-medium text-emerald-400 underline disabled:text-slate-500 disabled:no-underline"
                            >
                              <Download className="h-3.5 w-3.5" />
                              {ev.filename}
                            </button>
                            <span className={`rounded-full border px-2.5 py-0.5 font-mono text-xs font-semibold ${scanBadgeClass(ev.scan_state)}`}>
                              {ev.scan_state}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                ))}
              </section>
            )}

            {/* Scoped Order Chat */}
            <section className="space-y-4 rounded-2xl border border-brand-border bg-brand-surface p-6">
              <div className="flex items-start gap-2.5 rounded-xl border border-amber-500/25 bg-amber-500/10 p-3.5 text-xs font-medium text-amber-200">
                <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
                <span>
                  Never change payment destinations outside this order. Never share bank passwords, MPIN, or UPI PINs.
                </span>
              </div>
              <div className="max-h-72 space-y-2.5 overflow-y-auto">
                {order.messages.map((m) => (
                  <div
                    key={m.id}
                    className={`rounded-xl p-3 text-sm ${
                      m.sender_role === 'SYSTEM'
                        ? 'border border-brand-border bg-brand-elevated/60 text-slate-300'
                        : m.is_mine
                          ? 'ml-8 border border-emerald-500/25 bg-emerald-500/15 text-slate-100'
                          : 'mr-8 border border-brand-border bg-brand-elevated text-slate-200'
                    }`}
                  >
                    <div className="flex justify-between text-[11px] text-brand-muted">
                      <span>{m.sender_role}</span>
                      <span>{new Date(m.created_at).toLocaleTimeString('en-IN')}</span>
                    </div>
                    <div className="mt-1">{m.body}</div>
                  </div>
                ))}
              </div>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (chatText.trim()) chatMutation.mutate(chatText.trim());
                }}
                className="flex gap-2"
              >
                <input
                  type="text"
                  placeholder="Write an order-scoped message..."
                  value={chatText}
                  onChange={(e) => setChatText(e.target.value)}
                  className="min-h-[44px] flex-1 rounded-xl border border-brand-border bg-brand-elevated px-3 text-sm text-slate-100 placeholder-slate-500 focus:border-emerald-500"
                />
                <button
                  type="submit"
                  aria-label="Send message"
                  disabled={chatMutation.isPending || staleOrOffline}
                  className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl bg-emerald-500 px-4 text-slate-950 transition hover:bg-emerald-400 disabled:opacity-50"
                >
                  <Send className="h-4 w-4" />
                </button>
              </form>
            </section>
          </>
        )}
      </div>

      {/* Seller Release Confirmation Modal */}
      {releaseModalOpen && order && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-labelledby="release-confirm-title"
        >
          <div className="w-full max-w-md space-y-4 rounded-2xl border border-brand-border bg-brand-surface p-6 shadow-elevated">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 id="release-confirm-title" className="text-lg font-semibold text-slate-100">
                  Confirm Bank Settlement
                </h2>
                <p className="mt-1 text-xs text-brand-muted">
                  Releasing <strong className="font-mono text-slate-200">{order.quantity} USDT</strong> is irreversible.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setReleaseModalOpen(false)}
                aria-label="Close release modal"
                className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl text-brand-muted hover:bg-brand-elevated hover:text-slate-100"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="rounded-xl border border-amber-500/25 bg-amber-500/10 p-3 text-xs text-amber-200">
              Expected INR: <strong className="font-mono text-slate-50">₹{order.expected_inr}</strong> · Verified Buyer:{' '}
              <strong className="text-slate-50">{order.snapshot.buyer_verified_name}</strong>
            </div>

            <label className="flex min-h-[44px] items-start gap-2.5 text-sm text-slate-200">
              <input
                type="checkbox"
                checked={chkAmount}
                onChange={(e) => setChkAmount(e.target.checked)}
                className="mt-1 h-5 w-5 rounded border-brand-border bg-brand-elevated accent-emerald-500"
              />
              <span>1. Exact INR ₹{order.expected_inr} has settled in my bank account.</span>
            </label>
            <label className="flex min-h-[44px] items-start gap-2.5 text-sm text-slate-200">
              <input
                type="checkbox"
                checked={chkPayer}
                onChange={(e) => setChkPayer(e.target.checked)}
                className="mt-1 h-5 w-5 rounded border-brand-border bg-brand-elevated accent-emerald-500"
              />
              <span>2. Verified payer name matches {order.snapshot.buyer_verified_name}.</span>
            </label>

            <div className="flex gap-3 pt-1">
              <button
                type="button"
                onClick={() => setReleaseModalOpen(false)}
                className="min-h-[44px] flex-1 rounded-xl border border-brand-border bg-brand-elevated text-sm font-medium text-slate-200 hover:bg-[#1F2735]"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={!chkAmount || !chkPayer || staleOrOffline}
                onClick={() => {
                  setReleaseModalOpen(false);
                  setReleaseChallengeOpen(true);
                }}
                className="min-h-[44px] flex-1 rounded-xl bg-emerald-500 text-sm font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
              >
                Proceed to 2FA
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Open Dispute Slide-Over Drawer */}
      {disputeDrawerOpen && (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-black/75 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-labelledby="dispute-drawer-title"
        >
          <div className="flex h-full w-full max-w-md flex-col border-l border-brand-border bg-brand-surface shadow-elevated">
            <div className="flex items-center justify-between border-b border-brand-border px-5 py-4">
              <div className="flex items-center gap-2 text-slate-100">
                <ShieldAlert className="h-5 w-5 text-rose-400" />
                <h2 id="dispute-drawer-title" className="text-lg font-semibold">
                  Open Dispute / Appeal
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setDisputeDrawerOpen(false)}
                aria-label="Close dispute drawer"
                className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl text-brand-muted hover:bg-brand-elevated hover:text-slate-100"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                disputeMutation.mutate();
              }}
              className="flex-1 space-y-4 overflow-y-auto p-5"
            >
              <div>
                <label htmlFor="dsp-reason" className="block text-xs font-medium uppercase tracking-wider text-brand-muted">
                  Reason
                </label>
                <select
                  id="dsp-reason"
                  value={disputeCategory}
                  onChange={(e) => setDisputeCategory(e.target.value)}
                  className="mt-1.5 min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-3 text-sm text-slate-100"
                >
                  <option value="MISSING_CREDIT">Missing credit</option>
                  <option value="WRONG_AMOUNT">Wrong amount</option>
                  <option value="NAME_MISMATCH">Name mismatch</option>
                  <option value="LATE_TRANSFER">Late transfer</option>
                  <option value="SUSPECTED_FRAUD">Suspected fraud</option>
                  <option value="OTHER">Other</option>
                </select>
              </div>

              <div>
                <label htmlFor="dsp-ref" className="block text-xs font-medium uppercase tracking-wider text-brand-muted">
                  Bank / UTR Reference (optional)
                </label>
                <input
                  id="dsp-ref"
                  type="text"
                  placeholder="UTR / IMPS Reference"
                  value={disputeReference}
                  onChange={(e) => setDisputeReference(e.target.value)}
                  className="mt-1.5 min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-3 font-mono text-sm text-slate-100 placeholder-slate-500"
                />
              </div>

              <div>
                <label htmlFor="dsp-narrative" className="block text-xs font-medium uppercase tracking-wider text-brand-muted">
                  Narrative
                </label>
                <textarea
                  id="dsp-narrative"
                  rows={4}
                  placeholder="Describe the issue clearly. Never include bank passwords or PINs."
                  value={disputeNarrative}
                  onChange={(e) => setDisputeNarrative(e.target.value)}
                  required
                  minLength={10}
                  className="mt-1.5 w-full rounded-xl border border-brand-border bg-brand-elevated p-3 text-sm text-slate-100 placeholder-slate-500"
                />
              </div>

              <div>
                <span className="block text-xs font-medium uppercase tracking-wider text-brand-muted">
                  Private Redacted Evidence (PDF, JPEG, PNG ≤ 10 MB)
                </span>
                <label className="mt-1.5 flex min-h-[44px] cursor-pointer items-center justify-center gap-2 rounded-xl border border-dashed border-[#2A3548] bg-brand-elevated px-4 py-3 text-sm font-medium text-slate-200 hover:bg-[#1F2735]">
                  <Upload className="h-4 w-4 text-emerald-400" />
                  <span>{queuedFile ? queuedFile.name : 'Select redacted statement or receipt'}</span>
                  <input
                    type="file"
                    accept=".pdf,.jpg,.jpeg,.png"
                    className="sr-only"
                    onChange={(e) => {
                      const f = e.target.files?.[0] ?? null;
                      if (f && f.size > 10 * 1024 * 1024) {
                        setActionErr('Evidence file must be 10 MB or smaller.');
                        return;
                      }
                      setQueuedFile(f);
                    }}
                  />
                </label>
                <p className="mt-1 text-xs text-brand-muted">
                  Uploads are scanned and AES-256-GCM encrypted in PostgreSQL before reviewer access.
                </p>
              </div>

              <div className="flex gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setDisputeDrawerOpen(false)}
                  className="min-h-[44px] flex-1 rounded-xl border border-brand-border bg-brand-elevated text-sm font-medium text-slate-200"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={disputeMutation.isPending || staleOrOffline}
                  className="min-h-[44px] flex-1 rounded-xl bg-rose-500 px-4 text-sm font-semibold text-slate-950 transition hover:bg-rose-400 disabled:opacity-50"
                >
                  {disputeMutation.isPending ? 'Submitting...' : 'Submit Case'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <ChallengeModal
        open={releaseChallengeOpen}
        purpose="RELEASE_ORDER"
        orderId={order?.id}
        title="Confirm Order Release"
        description={`Verify with TOTP or Passkey to permanently release ${order?.quantity ?? ''} USDT.`}
        onClose={() => setReleaseChallengeOpen(false)}
        onVerified={(cid) => {
          setReleaseChallengeOpen(false);
          releaseMutation.mutate(cid);
        }}
      />
    </MemberShell>
  );
}

export default function OrderDetailPage() {
  return (
    <Suspense fallback={<div className="p-8 text-center text-brand-muted">Loading order details...</div>}>
      <OrderDetailContent />
    </Suspense>
  );
}
