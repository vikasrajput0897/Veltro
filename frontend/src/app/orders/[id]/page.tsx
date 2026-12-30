'use client';

import React, { Suspense, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams, useSearchParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  Copy,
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

interface OrderEventItem {
  id: string;
  sequence: number;
  actor_role: string;
  event_type: string;
  body: string | null;
  is_mine?: boolean;
  contains_external_link?: boolean;
  created_at: string;
}

interface OrderDetail {
  id: string;
  order_id: string;
  role: 'SELLER' | 'BUYER' | 'STAFF';
  rate: string;
  net_effective_rate?: string;
  quantity: string;
  fee: string;
  reserved: string;
  gross_inr: string;
  withholding_inr: string;
  expected_inr: string;
  state: string;
  custody_state?: string;
  version: number;
  last_sequence?: number;
  deadline: string | null;
  hold_partner_ref: string | null;
  release_partner_ref: string | null;
  cancel_reason: string | null;
  payment_review_reason?: string | null;
  allowed_actions: string[];
  snapshot: {
    payment_method_type: string | null;
    seller_receiving_mask: string | null;
    buyer_paying_mask: string | null;
    buyer_verified_name: string | null;
    seller_verified_name?: string | null;
  };
  bank_instructions: {
    method_type: string;
    beneficiary_name: string;
    account_details: string;
    display_mask?: string;
  } | null;
  payment_claim: {
    bank_ref?: string | null;
    bank_ref_mask: string;
    payer_method_id?: string | null;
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
  }>;
  messages: Array<{ id: string; sender_role: string; is_mine: boolean; body: string; contains_external_link?: boolean; created_at: string }>;
  events?: OrderEventItem[];
  disputes: Array<{
    id: string;
    case_ref: string;
    reason: string;
    status: string;
    narrative: string;
    reference: string | null;
    resolution_summary: string | null;
    appeal_instructions: string | null;
    next_update_ist?: string | null;
    evidence: Array<{ id: string; filename: string; mime_type?: string; size_bytes?: number; scan_state: string }>;
  }>;
}

const TIMELINE_STEPS = [
  { key: 'LOCK_PENDING', label: 'Lock' },
  { key: 'AWAITING_PAYMENT', label: 'Pay' },
  { key: 'PAID_CLAIMED', label: 'Check' },
  { key: 'RELEASE_PENDING', label: 'Release' },
  { key: 'COMPLETED', label: 'Receipt' },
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

  const [mobileTab, setMobileTab] = useState<'details' | 'chat'>('details');
  const [unreadCount, setUnreadCount] = useState(0);
  const [syncedEvents, setSyncedEvents] = useState<OrderEventItem[]>([]);
  const lastSeqRef = useRef(0);
  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const prevChatCountRef = useRef(0);

  const [bankRef, setBankRef] = useState('');
  const [payerMethodId, setPayerMethodId] = useState('');
  const [sentDeclaration, setSentDeclaration] = useState(false);
  const [copiedValue, setCopiedValue] = useState<string | null>(null);
  const [proofFile, setProofFile] = useState<File | null>(null);
  const [uploadingProof, setUploadingProof] = useState(false);
  const [cancelReason, setCancelReason] = useState('Changed mind before transferring funds');
  const [releaseModalOpen, setReleaseModalOpen] = useState(false);
  const [releaseBoundVersion, setReleaseBoundVersion] = useState<number | null>(null);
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

  const order = orderQuery.data ?? null;

  // Initialize payer method selection for buyer
  useEffect(() => {
    if (!order || !meData || payerMethodId) return;
    const match = meData.payment_methods.find(
      (m) => m.status === 'ACTIVE' && m.method_type === order.snapshot.payment_method_type
    );
    if (match) setPayerMethodId(match.id);
  }, [order, meData, payerMethodId]);

  // PRD Page 14: Invalidate release modal/challenge if order state/version changes!
  useEffect(() => {
    if (
      (releaseModalOpen || releaseChallengeOpen) &&
      order &&
      releaseBoundVersion !== null &&
      order.version !== releaseBoundVersion
    ) {
      setReleaseModalOpen(false);
      setReleaseChallengeOpen(false);
      setActionErr('Order state changed while authorizing. Review the updated order before trying again.');
    }
  }, [order, releaseModalOpen, releaseChallengeOpen, releaseBoundVersion]);

  // Reconnect & unread state restoration using OrderEvent sequence (PRD Page 10 & 14)
  useEffect(() => {
    if (!order) return;
    const storageKey = `vl_last_read_seq_${order.id}`;
    const storedRead = Number(window.localStorage.getItem(storageKey) ?? '0') || 0;
    const baseEvents = order.events ?? [];
    if (baseEvents.length > 0) {
      setSyncedEvents(baseEvents);
      const maxSeq = baseEvents[baseEvents.length - 1].sequence;
      lastSeqRef.current = Math.max(lastSeqRef.current, maxSeq);
      if (mobileTab === 'chat' || window.innerWidth >= 1024) {
        window.localStorage.setItem(storageKey, String(maxSeq));
        setUnreadCount(0);
      } else {
        setUnreadCount(baseEvents.filter((ev) => ev.sequence > storedRead && !ev.is_mine).length);
      }
    }
  }, [order, mobileTab]);

  useEffect(() => {
    if (!order) return;
    const timer = setInterval(async () => {
      try {
        const delta = await apiFetch<{ events: OrderEventItem[]; last_sequence: number }>(
          `/v1/orders/${encodeURIComponent(order.id)}/events?after_seq=${lastSeqRef.current}`
        );
        if (delta.events.length > 0) {
          setSyncedEvents((prev) => {
            const seen = new Set(prev.map((p) => p.sequence));
            const merged = [...prev];
            for (const ev of delta.events) {
              if (!seen.has(ev.sequence)) merged.push(ev);
            }
            return merged.sort((a, b) => a.sequence - b.sequence);
          });
          lastSeqRef.current = delta.last_sequence;
          const storageKey = `vl_last_read_seq_${order.id}`;
          if (mobileTab === 'chat' || window.innerWidth >= 1024) {
            window.localStorage.setItem(storageKey, String(delta.last_sequence));
            setUnreadCount(0);
          } else {
            setUnreadCount((c) => c + delta.events.filter((ev) => !ev.is_mine).length);
          }
        }
      } catch {
        // transient poll error ignored
      }
    }, 2000);
    return () => clearInterval(timer);
  }, [order, mobileTab]);

  useEffect(() => {
    if (order?.state !== 'AWAITING_PAYMENT') return;
    const t = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, [order?.state]);

  async function copyWithEcho(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedValue(value);
      setTimeout(() => setCopiedValue(null), 3000);
    } catch {
      setCopiedValue(value);
    }
  }

  const paidMutation = useMutation({
    mutationFn: async () => {
      const paidRes = await apiFetch(`/v1/orders/${order!.id}/paid`, {
        method: 'POST',
        idempotencyKey: newIdempotencyKey('paid'),
        body: JSON.stringify({
          bank_ref: bankRef.trim(),
          payer_method_id: payerMethodId || undefined,
          sent_declaration: sentDeclaration,
          expected_version: order!.version,
        }),
      });
      if (proofFile) {
        const form = new FormData();
        form.append('file', proofFile);
        await apiFetch(`/v1/orders/${order!.id}/payment-proof`, { method: 'POST', body: form }).catch(() => null);
      }
      return paidRes;
    },
    onSuccess: () => {
      setBankRef('');
      setProofFile(null);
      setSentDeclaration(false);
      setActionErr(null);
      void queryClient.invalidateQueries({ queryKey: ['order', orderId] });
      reloadMe();
    },
    onError: (e) => setActionErr(e instanceof Error ? e.message : 'Failed to record payment claim'),
  });

  const cancelMutation = useMutation({
    mutationFn: () =>
      apiFetch(`/v1/orders/${order!.id}/cancel`, {
        method: 'POST',
        idempotencyKey: newIdempotencyKey('can'),
        body: JSON.stringify({ reason: cancelReason, expected_version: order!.version }),
      }),
    onSuccess: () => {
      setActionErr(null);
      void queryClient.invalidateQueries({ queryKey: ['order', orderId] });
      reloadMe();
    },
    onError: (e) => setActionErr(e instanceof Error ? e.message : 'Cancellation request failed'),
  });

  const releaseMutation = useMutation({
    mutationFn: (challengeId: string) =>
      apiFetch(`/v1/orders/${order!.id}/release`, {
        method: 'POST',
        idempotencyKey: releaseIdemKey,
        body: JSON.stringify({
          challenge_id: challengeId,
          expected_version: order!.version,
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
      apiFetch<{
        id: string;
        sequence: number;
        sender_role: string;
        is_mine: boolean;
        body: string;
        contains_external_link?: boolean;
        created_at: string;
      }>(`/v1/orders/${order!.id}/messages`, {
        method: 'POST',
        body: JSON.stringify({ body }),
      }),
    onSuccess: (created) => {
      setChatText('');
      setActionErr(null);
      const nextEv: OrderEventItem = {
        id: created.id,
        sequence: created.sequence,
        actor_role: created.sender_role,
        event_type: 'CHAT_MESSAGE',
        body: created.body,
        is_mine: true,
        contains_external_link: created.contains_external_link,
        created_at: created.created_at,
      };
      setSyncedEvents((prev) => {
        if (prev.some((p) => p.sequence === nextEv.sequence)) return prev;
        return [...prev, nextEv].sort((a, b) => a.sequence - b.sequence);
      });
      lastSeqRef.current = Math.max(lastSeqRef.current, created.sequence);
      void queryClient.invalidateQueries({ queryKey: ['order', orderId] });
    },
    onError: (e) => setActionErr(e instanceof Error ? e.message : 'Message failed'),
  });

  const disputeMutation = useMutation({
    mutationFn: async () => {
      const created = await apiFetch<{ id: string }>(`/v1/orders/${order!.id}/disputes`, {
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
        await apiFetch(`/v1/disputes/${created.id}/evidence`, { method: 'POST', body: form });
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
      setActionErr('Payment proof exceeds 10 MB.');
      return;
    }
    setUploadingProof(true);
    const form = new FormData();
    form.append('file', file);
    try {
      await apiFetch(`/v1/orders/${targetOrderId}/payment-proof`, { method: 'POST', body: form });
      void queryClient.invalidateQueries({ queryKey: ['order', orderId] });
    } catch (e) {
      setActionErr(e instanceof Error ? e.message : 'Upload failed');
    } finally {
      setUploadingProof(false);
    }
  }

  async function handleEvidenceUpload(caseId: string, file: File) {
    setActionErr(null);
    if (file.size > 10 * 1024 * 1024) {
      setActionErr('Evidence file exceeds 10 MB.');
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

  const countdownSec =
    order?.state === 'AWAITING_PAYMENT' && order.deadline
      ? Math.max(0, Math.floor((new Date(order.deadline).getTime() - nowMs) / 1000))
      : null;
  const stepIdx = order ? TIMELINE_STEPS.findIndex((s) => s.key === order.state) : -1;
  const activeBuyerMethods =
    meData?.payment_methods.filter(
      (m) => m.status === 'ACTIVE' && (!order || m.method_type === order.snapshot.payment_method_type)
    ) ?? [];

  const chatCount = syncedEvents.length > 0 ? syncedEvents.length : (order?.messages?.length ?? 0);
  useEffect(() => {
    const el = chatScrollRef.current;
    if (!el) return;
    if (chatCount !== prevChatCountRef.current || mobileTab === 'chat' || order?.id) {
      const raf = window.requestAnimationFrame(() => {
        if (chatScrollRef.current) {
          chatScrollRef.current.scrollTop = chatScrollRef.current.scrollHeight;
        }
      });
      prevChatCountRef.current = chatCount;
      return () => window.cancelAnimationFrame(raf);
    }
  }, [order?.id, chatCount, mobileTab]);

  const chatStream: OrderEventItem[] =
    syncedEvents.length > 0
      ? syncedEvents
      : (order?.messages ?? []).map((m, i) => ({
          id: m.id,
          sequence: i + 1,
          actor_role: m.sender_role,
          event_type: m.sender_role === 'SYSTEM' ? 'SYSTEM' : 'CHAT_MESSAGE',
          body: m.body,
          is_mine: m.is_mine,
          contains_external_link: m.contains_external_link,
          created_at: m.created_at,
        }));

  return (
    <MemberShell meData={meData} meError={meError} onRetryMe={reloadMe}>
      <div className="space-y-3">
        {orderQuery.isLoading ? (
          <div className="h-64 animate-pulse rounded-2xl bg-brand-surface" />
        ) : orderQuery.error || !order ? (
          <div className="space-y-3">
            <Link
              href={backHref}
              className="inline-flex min-h-[38px] items-center rounded-lg border border-brand-border bg-brand-surface px-3.5 text-xs font-medium text-slate-200 hover:bg-brand-elevated"
            >
              ← Orders
            </Link>
            <div className="rounded-2xl border border-rose-500/30 bg-rose-500/10 p-5 text-rose-300">
              {orderQuery.error?.message ?? 'Order not found'}
            </div>
          </div>
        ) : (
          <>
            {/* Compact Pinned Header (keeps trade details + entire live chat visible without page scrolling) */}
            <section className="rounded-2xl border border-brand-border bg-brand-surface px-4 py-3">
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex flex-wrap items-center gap-2.5">
                  <Link
                    href={backHref}
                    className="inline-flex min-h-[34px] items-center rounded-lg border border-brand-border bg-brand-elevated px-2.5 text-xs font-medium text-slate-200 hover:border-[#2B3139]"
                  >
                    ← Orders
                  </Link>
                  <h1 className="font-mono text-base font-bold text-white">{order.order_id}</h1>
                  <span
                    className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold ${
                      order.state === 'COMPLETED'
                        ? 'border-emerald-500/25 bg-emerald-500/10 text-emerald-300'
                        : ['DISPUTED', 'LOCK_FAILED', 'PAYMENT_REVIEW'].includes(order.state)
                          ? 'border-rose-500/25 bg-rose-500/10 text-rose-300'
                          : 'border-amber-500/25 bg-amber-500/10 text-amber-300'
                    }`}
                  >
                    {order.state}
                  </span>
                  <span className="font-mono text-sm font-bold text-[#0ECB81] tabular-nums">
                    ₹{order.expected_inr}
                  </span>
                  <span className="hidden font-mono text-[11px] text-brand-muted sm:inline">
                    ({order.quantity} USDT @ ₹{Number(order.rate).toFixed(2)} · {order.role} · Fee {order.fee})
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {countdownSec !== null && (
                    <div className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 font-mono text-xs font-semibold tabular-nums text-amber-300">
                      <Clock className="h-3.5 w-3.5" />
                      {Math.floor(countdownSec / 60)}m {String(countdownSec % 60).padStart(2, '0')}s
                    </div>
                  )}
                  {order.allowed_actions.includes('OPEN_DISPUTE') && (
                    <button
                      type="button"
                      disabled={staleOrOffline}
                      onClick={() => setDisputeDrawerOpen(true)}
                      className="inline-flex min-h-[34px] items-center gap-1 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 text-xs font-medium text-amber-200 hover:bg-amber-500/20 disabled:opacity-50"
                    >
                      <ShieldAlert className="h-3.5 w-3.5 text-amber-400" />
                      Dispute
                    </button>
                  )}
                  <Link
                    href={`/orders/${order.id}/receipt`}
                    className="inline-flex min-h-[34px] items-center gap-1 rounded-lg border border-brand-border bg-brand-elevated px-2.5 text-xs font-medium text-slate-200 hover:border-[#2B3139]"
                  >
                    <FileText className="h-3.5 w-3.5 text-[#0ECB81]" />
                    Receipt
                  </Link>
                </div>
              </div>

              {/* Compact Desktop Step Strip */}
              <ol className="mt-2.5 hidden sm:grid sm:grid-cols-5 sm:gap-1.5 border-t border-brand-border pt-2">
                {TIMELINE_STEPS.map((st, idx) => {
                  const reached = stepIdx >= idx;
                  const current = order.state === st.key;
                  return (
                    <li
                      key={st.key}
                      className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-semibold ${
                        current
                          ? 'border-[#0ECB81]/40 bg-[#0ECB81]/15 text-[#0ECB81]'
                          : reached
                            ? 'border-[#0ECB81]/20 bg-[#0ECB81]/[0.06] text-slate-200'
                            : 'border-brand-border bg-brand-elevated/40 text-slate-500'
                      }`}
                    >
                      <span className="font-mono">{reached ? '✓' : idx + 1}</span>
                      <span>{st.label}</span>
                    </li>
                  );
                })}
              </ol>
            </section>

            {/* Mobile Tab Switcher: Details vs Chat (PRD Page 10) */}
            <div className="grid grid-cols-2 gap-1.5 rounded-xl border border-brand-border bg-brand-surface p-1 lg:hidden">
              <button
                type="button"
                onClick={() => setMobileTab('details')}
                className={`min-h-[44px] rounded-lg text-sm font-semibold transition ${
                  mobileTab === 'details' ? 'bg-brand-elevated text-emerald-300' : 'text-brand-muted'
                }`}
              >
                Trade Details
              </button>
              <button
                type="button"
                onClick={() => {
                  setMobileTab('chat');
                  setUnreadCount(0);
                  if (lastSeqRef.current > 0) {
                    window.localStorage.setItem(`vl_last_read_seq_${order.id}`, String(lastSeqRef.current));
                  }
                }}
                className={`inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg text-sm font-semibold transition ${
                  mobileTab === 'chat' ? 'bg-brand-elevated text-emerald-300' : 'text-brand-muted'
                }`}
              >
                <span>Chat &amp; Events</span>
                {unreadCount > 0 && (
                  <span className="rounded-full bg-amber-500 px-2 py-0.5 text-[11px] font-bold text-slate-950">
                    {unreadCount}
                  </span>
                )}
              </button>
            </div>

            {actionErr && (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-sm font-medium text-rose-300"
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

            {/* Main Desktop Grid: Trade Panel (7) + Chat Column (5) */}
            <div className="grid gap-4 lg:grid-cols-12 lg:items-start">
              {/* TRADE PANEL */}
              <div className={`space-y-5 lg:col-span-7 ${mobileTab === 'chat' ? 'hidden lg:block' : ''}`}>
                <section className="space-y-4 rounded-2xl border border-brand-border bg-brand-surface p-5">
                  <h2 className="text-lg font-semibold text-slate-100">Next Action</h2>

                  {order.state === 'LOCK_PENDING' && (
                    <div className="rounded-xl border border-amber-500/25 bg-amber-500/10 p-4 text-sm text-amber-200">
                      <strong>Securing your USDT:</strong> Waiting for custody partner confirmation of {order.reserved} USDT. Payment instructions remain hidden until the hold succeeds.
                    </div>
                  )}

                  {order.state === 'LOCK_FAILED' && (
                    <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-sm text-rose-200">
                      <strong>Hold failed:</strong> Custody partner could not confirm the hold. Reservation reversed to available balance with no fee.
                    </div>
                  )}

                  {order.role === 'BUYER' && order.state === 'AWAITING_PAYMENT' && (
                    <div className="space-y-4">
                      {order.bank_instructions && (
                        <div className="space-y-2 rounded-xl border border-emerald-500/25 bg-emerald-500/10 p-4 text-sm">
                          <div className="text-xs font-semibold uppercase tracking-wider text-emerald-300">
                            Send exactly ₹{order.expected_inr} via {order.bank_instructions.method_type}
                          </div>
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-slate-200">
                              Pay to: <strong className="text-slate-50">{order.bank_instructions.beneficiary_name}</strong>
                            </span>
                            <button
                              type="button"
                              onClick={() => void copyWithEcho(order.expected_inr)}
                              className="inline-flex min-h-[36px] items-center gap-1 rounded-lg border border-emerald-500/30 bg-brand-surface px-2.5 text-xs font-medium text-emerald-300"
                            >
                              {copiedValue === order.expected_inr ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                              Copy ₹{order.expected_inr}
                            </button>
                          </div>
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="break-all font-mono text-sm font-semibold text-slate-50">
                              {order.bank_instructions.account_details}
                            </span>
                            <button
                              type="button"
                              onClick={() => void copyWithEcho(order.bank_instructions!.account_details)}
                              className="inline-flex min-h-[36px] items-center gap-1 rounded-lg border border-emerald-500/30 bg-brand-surface px-2.5 text-xs font-medium text-emerald-300"
                            >
                              {copiedValue === order.bank_instructions.account_details ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                              Copy account
                            </button>
                          </div>
                          {copiedValue && (
                            <div className="rounded-lg border border-emerald-500/30 bg-brand-surface px-3 py-1.5 font-mono text-xs text-emerald-200">
                              Copied: {copiedValue}
                            </div>
                          )}
                          <p className="text-[11px] text-amber-200">
                            Ignore different account details sent through chat. Send only from your approved account.
                          </p>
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
                          <label htmlFor="payer-method" className="block text-xs font-medium uppercase tracking-wider text-brand-muted">
                            Send from (Approved Payer Account)
                          </label>
                          <select
                            id="payer-method"
                            value={payerMethodId}
                            onChange={(e) => setPayerMethodId(e.target.value)}
                            required
                            className="mt-1.5 min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-3 text-sm text-slate-100"
                          >
                            {activeBuyerMethods.map((m) => (
                              <option key={m.id} value={m.id}>
                                {m.method_type} · {m.display_mask} ({m.verified_owner_name})
                              </option>
                            ))}
                          </select>
                        </div>

                        <div>
                          <label htmlFor="utr-ref" className="block text-xs font-medium uppercase tracking-wider text-brand-muted">
                            Bank Transfer Reference / UTR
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

                        <label className="flex min-h-[44px] cursor-pointer items-center justify-center gap-2 rounded-xl border border-dashed border-[#2A3548] bg-brand-elevated px-4 py-2 text-xs sm:text-sm font-medium text-slate-200 hover:bg-[#1F2735]">
                          <Upload className="h-4 w-4 text-emerald-400" />
                          <span className="truncate">{proofFile ? proofFile.name : 'Attach redacted receipt (optional)'}</span>
                          <input
                            type="file"
                            accept=".pdf,.jpg,.jpeg,.png"
                            className="sr-only"
                            onChange={(e) => setProofFile(e.target.files?.[0] ?? null)}
                          />
                        </label>

                        <label className="flex min-h-[44px] items-start gap-2.5 text-sm text-slate-200">
                          <input
                            type="checkbox"
                            checked={sentDeclaration}
                            onChange={(e) => setSentDeclaration(e.target.checked)}
                            required
                            className="mt-1 h-4 w-4 rounded border-brand-border bg-brand-elevated accent-emerald-500"
                          />
                          <span>I confirm I have sent exactly ₹{order.expected_inr} from my approved bank account above.</span>
                        </label>

                        <div className="flex flex-wrap gap-2">
                          <button
                            type="submit"
                            disabled={paidMutation.isPending || staleOrOffline || !sentDeclaration}
                            className="min-h-[44px] flex-1 rounded-xl bg-emerald-500 px-5 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400 disabled:opacity-50"
                          >
                            I have sent ₹{order.expected_inr}
                          </button>
                          <button
                            type="button"
                            onClick={() => cancelMutation.mutate()}
                            disabled={cancelMutation.isPending || staleOrOffline}
                            className="min-h-[44px] rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 text-sm font-medium text-rose-300"
                          >
                            Request Cancel
                          </button>
                        </div>
                        <input
                          type="text"
                          value={cancelReason}
                          onChange={(e) => setCancelReason(e.target.value)}
                          placeholder="Reason if requesting cancellation"
                          className="min-h-[40px] w-full rounded-xl border border-brand-border bg-brand-canvas px-3 text-xs text-slate-300"
                        />
                      </form>
                    </div>
                  )}

                  {order.role === 'SELLER' && order.state === 'AWAITING_PAYMENT' && (
                    <div className="rounded-xl border border-brand-border bg-brand-elevated p-4 text-sm text-slate-200">
                      Your <strong className="font-mono text-slate-50">{order.reserved} USDT</strong> is held in custody. Waiting for{' '}
                      <strong className="text-slate-50">{order.snapshot.buyer_verified_name}</strong> to transfer ₹{order.expected_inr}. Sellers cannot cancel unilaterally.
                    </div>
                  )}

                  {order.state === 'PAYMENT_REVIEW' && (
                    <div className="space-y-3 rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 text-sm text-amber-100">
                      <div className="font-semibold text-amber-300">Payment Review — Instructions Hidden</div>
                      <p className="text-xs">
                        {order.payment_review_reason ?? 'Payment timer ended or cancellation was requested.'} Your USDT remains on hold. No automatic unlock occurs without documented no-payment checks and approval.
                      </p>
                      {order.role === 'BUYER' && (
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            paidMutation.mutate();
                          }}
                          className="flex flex-wrap gap-2 border-t border-amber-500/20 pt-3"
                        >
                          <input
                            type="text"
                            placeholder="Already sent INR? Submit UTR"
                            value={bankRef}
                            onChange={(e) => setBankRef(e.target.value)}
                            required
                            minLength={4}
                            className="min-h-[44px] flex-1 rounded-xl border border-brand-border bg-brand-surface px-3 font-mono text-xs text-slate-100"
                          />
                          <button
                            type="submit"
                            disabled={paidMutation.isPending || staleOrOffline}
                            className="min-h-[44px] rounded-xl bg-amber-500 px-4 text-xs font-semibold text-slate-950"
                          >
                            Report Transfer
                          </button>
                        </form>
                      )}
                    </div>
                  )}

                  {order.role === 'BUYER' && order.state === 'PAID_CLAIMED' && (
                    <div className="space-y-3 rounded-xl border border-emerald-500/25 bg-emerald-500/10 p-4 text-sm text-slate-100">
                      <div className="font-semibold text-emerald-300">
                        Buyer marked paid — Waiting for {order.seller.verified_name} to check payment
                      </div>
                      <div className="text-xs">
                        Reference: <code className="font-mono font-semibold text-slate-50">{order.payment_claim?.bank_ref ?? order.payment_claim?.bank_ref_mask}</code>
                      </div>
                      <div className="text-xs text-brand-muted">
                        Recorded claim only. USDT stays held until seller independently confirms posted bank credit.
                      </div>
                      <label className="inline-flex min-h-[44px] cursor-pointer items-center gap-2 rounded-xl border border-brand-border bg-brand-surface px-3 text-xs font-semibold text-slate-100">
                        <Upload className="h-4 w-4 text-emerald-400" />
                        <span>{uploadingProof ? 'Uploading...' : 'Upload Payment Proof'}</span>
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
                  )}

                  {order.role === 'SELLER' && order.state === 'PAID_CLAIMED' && (
                    <div className="space-y-4">
                      <div className="space-y-1.5 rounded-xl border border-amber-500/25 bg-amber-500/10 p-4 text-sm text-amber-100">
                        <div className="font-semibold text-amber-300">
                          Buyer marked paid — Open your bank app and check the credit.
                        </div>
                        <div>Expected credit: <strong className="font-mono text-slate-50">₹{order.expected_inr}</strong></div>
                        <div>Expected sender: <strong className="text-slate-50">{order.snapshot.buyer_verified_name}</strong></div>
                        <div>Receiving account: <strong className="font-mono text-slate-50">{order.snapshot.seller_receiving_mask}</strong></div>
                        <div>
                          Bank reference:{' '}
                          <code className="rounded border border-brand-border bg-brand-surface px-2 py-0.5 font-mono font-semibold text-slate-100">
                            {order.payment_claim?.bank_ref ?? order.payment_claim?.bank_ref_mask}
                          </code>
                        </div>
                        <p className="pt-1 text-xs italic text-amber-200">
                          An uploaded receipt or chat message cannot substitute for your own bank record.
                        </p>
                      </div>

                      <div className="flex flex-wrap gap-3">
                        <button
                          type="button"
                          disabled={releaseMutation.isPending || staleOrOffline}
                          onClick={() => {
                            setChkAmount(false);
                            setChkPayer(false);
                            setReleaseBoundVersion(order.version);
                            setReleaseModalOpen(true);
                          }}
                          className="flex min-h-[48px] flex-1 items-center justify-center gap-2 rounded-xl bg-emerald-500 px-5 text-sm font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
                        >
                          <ShieldCheck className="h-5 w-5" />
                          Review bank credit
                        </button>
                        <button
                          type="button"
                          disabled={staleOrOffline}
                          onClick={() => setDisputeDrawerOpen(true)}
                          className="min-h-[48px] rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 text-sm font-medium text-rose-300 hover:bg-rose-500/20"
                        >
                          Payment missing or wrong
                        </button>
                      </div>
                    </div>
                  )}

                  {order.state === 'RELEASE_PENDING' && (
                    <div className="rounded-xl border border-amber-500/25 bg-amber-500/10 p-4 text-sm text-amber-200">
                      <strong>Seller confirmed receipt:</strong> Release is processing with custody partner. Second release is disabled until final confirmation.
                    </div>
                  )}

                  {order.state === 'UNLOCK_PENDING' && (
                    <div className="rounded-xl border border-amber-500/25 bg-amber-500/10 p-4 text-sm text-amber-200">
                      <strong>Unlock pending:</strong> Approved unlock sent to custody partner. Order closes as CANCELLED once confirmed.
                    </div>
                  )}

                  {order.state === 'COMPLETED' && (
                    <div className="space-y-2.5 rounded-xl border border-emerald-500/25 bg-emerald-500/10 p-4 text-sm text-slate-100">
                      <div className="flex items-center gap-2 font-semibold text-emerald-300">
                        <CheckCircle2 className="h-5 w-5" />
                        COMPLETED ({order.release_partner_ref})
                      </div>
                      <Link
                        href={`/orders/${order.id}/receipt`}
                        className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-emerald-500 px-4 text-xs font-semibold text-slate-950"
                      >
                        <FileText className="h-4 w-4" />
                        Download receipt
                      </Link>
                    </div>
                  )}

                  {order.state === 'CANCELLED' && (
                    <div className="space-y-3 rounded-xl border border-brand-border bg-brand-elevated p-4 text-sm text-slate-200">
                      <div className="font-semibold">CANCELLED: {order.cancel_reason ?? 'Hold unlocked with no trading fee.'}</div>
                      {order.role === 'BUYER' && (
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            paidMutation.mutate();
                          }}
                          className="flex flex-wrap gap-2 border-t border-brand-border pt-3"
                        >
                          <input
                            type="text"
                            placeholder="Late bank transfer reference"
                            value={bankRef}
                            onChange={(e) => setBankRef(e.target.value)}
                            required
                            minLength={4}
                            className="min-h-[44px] flex-1 rounded-xl border border-brand-border bg-brand-surface px-3 font-mono text-xs text-slate-100"
                          />
                          <button type="submit" className="min-h-[44px] rounded-xl bg-amber-500 px-3 text-xs font-semibold text-slate-950">
                            Report Late Transfer
                          </button>
                        </form>
                      )}
                    </div>
                  )}

                  {order.state === 'DISPUTED' && (
                    <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-sm text-rose-200">
                      <strong>DISPUTED:</strong> Your USDT remains on hold pending dual-controlled staff review.
                      {order.disputes[0] && (
                        <div className="mt-1 text-xs">
                          Case <strong>{order.disputes[0].case_ref}</strong> is open.
                          {order.disputes[0].next_update_ist && ` Next update by ${order.disputes[0].next_update_ist}.`}
                        </div>
                      )}
                    </div>
                  )}

                  {order.payment_proofs.length > 0 && (
                    <div className="space-y-2 border-t border-brand-border pt-4">
                      <div className="text-xs font-semibold uppercase tracking-wider text-brand-muted">
                        Payment Proofs ({order.payment_proofs.length})
                      </div>
                      <ul className="space-y-2 text-xs">
                        {order.payment_proofs.map((proof) => (
                          <li key={proof.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-brand-border bg-brand-elevated/60 px-3 py-2">
                            <button
                              type="button"
                              disabled={proof.scan_state === 'QUARANTINED'}
                              onClick={() => void apiDownload(`/v1/orders/${order.id}/payment-proof/${proof.id}`, proof.filename)}
                              className="inline-flex min-h-[36px] items-center gap-1.5 font-medium text-emerald-400 underline disabled:text-slate-500"
                            >
                              <Download className="h-3.5 w-3.5" />
                              {proof.filename}
                            </button>
                            <span className={`rounded-full border px-2 py-0.5 font-mono font-semibold ${scanBadgeClass(proof.scan_state)}`}>
                              {proof.scan_state}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </section>

                {order.disputes.length > 0 && (
                  <section className="space-y-3 rounded-2xl border border-amber-500/30 bg-brand-surface p-5">
                    <h2 className="text-base font-semibold text-slate-100">Active &amp; Linked Cases</h2>
                    {order.disputes.map((d) => (
                      <div key={d.id} className="space-y-2.5 rounded-xl border border-brand-border bg-brand-elevated/50 p-4 text-xs">
                        <div className="flex flex-wrap justify-between gap-2">
                          <span className="font-mono font-semibold text-slate-100">{d.case_ref} · {d.reason}</span>
                          <span className="rounded-full border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 font-semibold text-amber-300">{d.status}</span>
                        </div>
                        <p className="text-sm text-slate-200">{d.narrative}</p>
                        {d.next_update_ist && (
                          <div className="text-amber-200">Next update by {d.next_update_ist}</div>
                        )}
                        {d.resolution_summary && (
                          <div className="rounded-lg border border-emerald-500/25 bg-emerald-500/10 p-2.5 text-slate-100">
                            <strong className="text-emerald-300">Outcome:</strong> {d.resolution_summary}
                          </div>
                        )}
                        <label className="inline-flex min-h-[44px] cursor-pointer items-center gap-2 rounded-xl border border-brand-border bg-brand-surface px-3 font-medium text-slate-200">
                          <Upload className="h-4 w-4 text-emerald-400" />
                          <span>Upload Redacted Evidence (PDF/JPG/PNG ≤10MB)</span>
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
                      </div>
                    ))}
                  </section>
                )}
              </div>

              {/* CHAT & SYSTEM EVENTS COLUMN (always fits inside viewport — zero page scrolling needed!) */}
              <section
                className={`flex h-[65vh] min-h-[360px] flex-col overflow-hidden rounded-2xl border border-brand-border bg-brand-surface p-4 lg:sticky lg:top-20 lg:col-span-5 lg:h-[calc(100vh-13rem)] lg:max-h-[560px] lg:min-h-[340px] ${
                  mobileTab === 'details' ? 'hidden lg:flex' : 'flex'
                }`}
              >
                <div className="mb-3 flex shrink-0 items-center gap-2 rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                  <span>Keep chat here. Ignore outside links, other accounts, or PIN requests.</span>
                </div>

                <div
                  ref={chatScrollRef}
                  className="min-h-0 flex-1 space-y-2 overflow-y-auto pr-1"
                >
                  {chatStream.map((ev) => {
                    const isSystem = ev.actor_role === 'SYSTEM' || ev.event_type !== 'CHAT_MESSAGE';
                    return (
                      <div
                        key={ev.id}
                        className={`rounded-xl p-3 text-xs sm:text-sm ${
                          isSystem
                            ? 'border border-indigo-500/25 bg-indigo-500/[0.08] text-slate-200'
                            : ev.is_mine
                              ? 'ml-6 border border-emerald-500/25 bg-emerald-500/15 text-slate-100'
                              : 'mr-6 border border-brand-border bg-brand-elevated text-slate-200'
                        }`}
                      >
                        <div className="flex justify-between gap-2 text-[11px] text-brand-muted">
                          <span className="font-semibold">
                            {isSystem ? `SYSTEM · ${ev.event_type}` : ev.actor_role} #{ev.sequence}
                          </span>
                          <span>{new Date(ev.created_at).toLocaleTimeString('en-IN')}</span>
                        </div>
                        <div className="mt-1 whitespace-pre-wrap">{ev.body}</div>
                        {ev.contains_external_link && (
                          <div className="mt-2 rounded border border-rose-500/30 bg-rose-500/10 px-2 py-1 text-[11px] font-semibold text-rose-300">
                            Warning: Outside link detected. Do not share credentials or move this trade off-platform.
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const trimmed = chatText.trim();
                    if (trimmed && !chatMutation.isPending && !staleOrOffline) {
                      chatMutation.mutate(trimmed);
                    }
                  }}
                  className="mt-3 flex shrink-0 gap-2 border-t border-brand-border pt-3"
                >
                  <input
                    type="text"
                    placeholder="Order-scoped message... (Press Enter to send)"
                    value={chatText}
                    onChange={(e) => setChatText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        const trimmed = chatText.trim();
                        if (trimmed && !chatMutation.isPending && !staleOrOffline) {
                          chatMutation.mutate(trimmed);
                        }
                      }
                    }}
                    className="min-h-[44px] flex-1 rounded-xl border border-brand-border bg-brand-elevated px-3 text-sm text-slate-100 placeholder-slate-500"
                  />
                  <button
                    type="submit"
                    aria-label="Send message"
                    disabled={chatMutation.isPending || staleOrOffline || !chatText.trim()}
                    className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl bg-emerald-500 px-4 text-slate-950 disabled:opacity-50"
                  >
                    <Send className="h-4 w-4" />
                  </button>
                </form>
              </section>
            </div>
          </>
        )}
      </div>

      {/* Release Confirmation Modal (PRD Page 7 & 14) */}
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
                  Release {order.quantity} USDT to {order.buyer.verified_name}?
                </h2>
                <p className="mt-1 text-xs text-amber-200">
                  Fee: {order.fee} USDT · Total held: {order.reserved} USDT. A completed release cannot be cancelled in the app.
                </p>
              </div>
              <button type="button" onClick={() => setReleaseModalOpen(false)} aria-label="Close" className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl text-brand-muted">
                <X className="h-5 w-5" />
              </button>
            </div>
            <label className="flex min-h-[44px] items-start gap-2.5 text-sm text-slate-200">
              <input type="checkbox" checked={chkAmount} onChange={(e) => setChkAmount(e.target.checked)} className="mt-1 h-5 w-5 accent-emerald-500" />
              <span>Full ₹{order.expected_inr} credit is posted in my bank account.</span>
            </label>
            <label className="flex min-h-[44px] items-start gap-2.5 text-sm text-slate-200">
              <input type="checkbox" checked={chkPayer} onChange={(e) => setChkPayer(e.target.checked)} className="mt-1 h-5 w-5 accent-emerald-500" />
              <span>Payer name matches {order.snapshot.buyer_verified_name}.</span>
            </label>
            <div className="flex gap-3">
              <button type="button" onClick={() => setReleaseModalOpen(false)} className="min-h-[44px] flex-1 rounded-xl border border-brand-border bg-brand-elevated text-sm font-medium text-slate-200">
                Cancel
              </button>
              <button
                type="button"
                disabled={!chkAmount || !chkPayer || staleOrOffline}
                onClick={() => {
                  setReleaseModalOpen(false);
                  setReleaseChallengeOpen(true);
                }}
                className="min-h-[44px] flex-1 rounded-xl bg-emerald-500 text-sm font-semibold text-slate-950 disabled:opacity-50"
              >
                Continue to 2FA
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Dispute Drawer */}
      {disputeDrawerOpen && (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/75 backdrop-blur-sm" role="dialog" aria-modal="true">
          <div className="flex h-full w-full max-w-md flex-col border-l border-brand-border bg-brand-surface shadow-elevated">
            <div className="flex items-center justify-between border-b border-brand-border px-5 py-4">
              <h2 className="text-lg font-semibold text-slate-100">Open Payment Case</h2>
              <button type="button" onClick={() => setDisputeDrawerOpen(false)} aria-label="Close" className="min-h-[44px] min-w-[44px] flex items-center justify-center text-brand-muted">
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
                <label htmlFor="dsp-reason" className="block text-xs font-medium uppercase tracking-wider text-brand-muted">Reason</label>
                <select id="dsp-reason" value={disputeCategory} onChange={(e) => setDisputeCategory(e.target.value)} className="mt-1.5 min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-3 text-sm text-slate-100">
                  <option value="MISSING_CREDIT">Missing credit</option>
                  <option value="WRONG_AMOUNT">Wrong / short amount</option>
                  <option value="NAME_MISMATCH">Payer name mismatch</option>
                  <option value="PAID_UNRELEASED">Paid, but unreleased</option>
                  <option value="LATE_TRANSFER">Late transfer</option>
                  <option value="SUSPECTED_FRAUD">Suspected fraud</option>
                  <option value="OTHER">Other</option>
                </select>
              </div>
              <input
                type="text"
                placeholder="Transfer reference / UTR (optional)"
                value={disputeReference}
                onChange={(e) => setDisputeReference(e.target.value)}
                className="min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-3 font-mono text-sm text-slate-100"
              />
              <textarea
                rows={4}
                required
                minLength={10}
                placeholder="Describe the issue clearly. Never enter banking passwords or PINs."
                value={disputeNarrative}
                onChange={(e) => setDisputeNarrative(e.target.value)}
                className="w-full rounded-xl border border-brand-border bg-brand-elevated p-3 text-sm text-slate-100"
              />
              <label className="flex min-h-[44px] cursor-pointer items-center justify-center gap-2 rounded-xl border border-dashed border-[#2A3548] bg-brand-elevated px-4 py-2 text-xs text-slate-200">
                <Upload className="h-4 w-4 text-emerald-400" />
                <span>{queuedFile ? queuedFile.name : 'Attach redacted PDF/JPG/PNG ≤ 10 MB'}</span>
                <input type="file" accept=".pdf,.jpg,.jpeg,.png" className="sr-only" onChange={(e) => setQueuedFile(e.target.files?.[0] ?? null)} />
              </label>
              <button type="submit" disabled={disputeMutation.isPending} className="min-h-[44px] w-full rounded-xl bg-rose-500 text-sm font-semibold text-slate-950 disabled:opacity-50">
                {disputeMutation.isPending ? 'Opening case...' : 'Submit Case'}
              </button>
            </form>
          </div>
        </div>
      )}

      <ChallengeModal
        open={releaseChallengeOpen}
        purpose="RELEASE_ORDER"
        orderId={order?.id}
        title={`Authorize release of ${order?.quantity ?? ''} USDT`}
        description={`Bound to order ${order?.order_id ?? ''} · recipient ${order?.buyer.verified_name ?? ''} · fee ${order?.fee ?? ''} USDT.`}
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
    <Suspense fallback={<div className="p-8 text-center text-brand-muted">Loading order room...</div>}>
      <OrderDetailContent />
    </Suspense>
  );
}
