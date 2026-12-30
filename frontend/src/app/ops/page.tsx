'use client';

import React, { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Download,
  FileWarning,
  LogOut,
  RefreshCw,
  Scale,
  Shield,
  ShieldAlert,
  Sliders,
  Users,
  X,
} from 'lucide-react';
import { apiDownload, apiFetch, HttpClientError, setStoredToken } from '@/lib/api-client';
import { AppFooter } from '@/components/AppFooter';

type OpsTab = 'overview' | 'support' | 'cases' | 'risk' | 'treasury' | 'admin' | 'reports';

interface CaseItem {
  id: string;
  case_ref: string;
  reason: string;
  status: string;
  priority: number;
  risk_score: number;
  is_linked_incident: boolean;
  narrative: string;
  reference: string | null;
  amount_inr: string;
  created_at: string;
  created_utc: string | null;
  created_ist: string | null;
  response_deadline: string;
  next_update_at?: string | null;
  proposal_invalidated_at?: string | null;
  invalidation_reason?: string | null;
  escalated_at: string | null;
  proposed_outcome: string | null;
  proposed_notes: string | null;
  reviewer: { id: string; ref: string; name: string } | null;
  approver: { id: string; ref: string; name: string } | null;
  resolution_summary: string | null;
  appeal_instructions: string | null;
  payment_state: { status: string; bank_ref_mask: string | null; reported_at: string | null };
  custody_state: {
    hold_partner_ref: string | null;
    release_partner_ref: string | null;
    frozen_by_dispute: boolean;
    reserved_usdt: string;
  };
  order: {
    id: string;
    order_id: string;
    state: string;
    version: number;
    quantity: string;
    custody_ref: string | null;
    buyer_ref: string;
    seller_ref: string;
  };
  timeline: Array<{ id: string; sender_role: string; body: string; created_at: string }>;
  payment_proofs: Array<{
    id: string;
    originalFilename: string;
    mimeType: string;
    sizeBytes: number;
    scanState: string;
    restricted?: boolean;
  }>;
  evidence: Array<{
    id: string;
    originalFilename: string;
    mimeType: string;
    sizeBytes: number;
    scanState: string;
    restricted?: boolean;
  }>;
}

interface SupportOrderItem {
  id: string;
  order_id: string;
  state: string;
  version: number;
  buyer_ref: string;
  buyer_kyc: string;
  seller_ref: string;
  seller_kyc: string;
  quantity: string;
  expected_inr: string;
  payment_method_type: string | null;
  seller_bank_mask: string | null;
  buyer_bank_mask: string | null;
  payment_ref_mask: string | null;
  payment_reported_at: string | null;
  deadline: string | null;
  disputes: Array<{ id: string; caseRef: string; status: string; reason: string }>;
  events: Array<{ id: string; sender_role: string; body: string; created_at: string }>;
  created_at: string;
}

function slaText(deadlineIso: string, nowMs: number): { text: string; overdue: boolean } {
  const diff = Math.floor((new Date(deadlineIso).getTime() - nowMs) / 1000);
  if (diff <= 0) return { text: 'SLA OVERDUE', overdue: true };
  const m = Math.floor(diff / 60);
  const s = diff % 60;
  return { text: `${m}m ${String(s).padStart(2, '0')}s`, overdue: false };
}

export default function OpsConsolePage() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<OpsTab>('overview');
  const [notice, setNotice] = useState<string | null>(null);
  const [actionErr, setActionErr] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(Date.now());

  // Support state
  const [searchQ, setSearchQ] = useState('');
  const [orderFilter, setOrderFilter] = useState('');
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null);
  const [createCaseOrderId, setCreateCaseOrderId] = useState<string | null>(null);
  const [createCaseCategory, setCreateCaseCategory] = useState('OTHER');
  const [createCaseReason, setCreateCaseReason] = useState('');

  // Cases split-pane state
  const [caseSort, setCaseSort] = useState<'age' | 'amount' | 'risk'>('age');
  const [selectedCaseId, setSelectedCaseId] = useState<string | null>(null);
  const [proposalNotes, setProposalNotes] = useState('Verified payment claim & custody state');
  const [approvalSummary, setApprovalSummary] = useState('Independent second-reviewer verification completed');

  // Risk state
  const [holdUserRef, setHoldUserRef] = useState('');
  const [holdScope, setHoldScope] = useState<'TRADING' | 'WITHDRAWAL' | 'ALL'>('TRADING');
  const [holdReason, setHoldReason] = useState('VELOCITY_REVIEW');
  const [holdNotes, setHoldNotes] = useState('Risk console hold applied');

  // Treasury journal state
  const [adjUserRef, setAdjUserRef] = useState('');
  const [adjAmount, setAdjAmount] = useState('');
  const [adjReason, setAdjReason] = useState('');

  // Admin state
  const [feeBps, setFeeBps] = useState('50');
  const [withholdBps, setWithholdBps] = useState('0');
  const [wdFeeUsdt, setWdFeeUsdt] = useState('1.00');
  const [minDepUsdt, setMinDepUsdt] = useState('5.00');
  const [reqConf, setReqConf] = useState('19');
  const [enabledMethods, setEnabledMethods] = useState<string[]>(['UPI', 'IMPS', 'NEFT']);
  const [pauseTrading, setPauseTrading] = useState(false);
  const [pauseWithdrawals, setPauseWithdrawals] = useState(false);
  const [noPayNotes, setNoPayNotes] = useState('Verified bank rail statement: no credit received after window.');
  const [effectiveAtInput, setEffectiveAtInput] = useState('');
  const [configReason, setConfigReason] = useState('Scheduled operational fee & limits review');

  // Reports modal/filter state
  const [reportModalOpen, setReportModalOpen] = useState(false);
  const [reportDataset, setReportDataset] = useState<'orders' | 'fees' | 'withholding' | 'disputes' | 'reconciliation'>('orders');
  const [reportFrom, setReportFrom] = useState('');
  const [reportTo, setReportTo] = useState('');
  const [reportStatus, setReportStatus] = useState('');
  const [reportPreview, setReportPreview] = useState<{
    dataset: string;
    preview_count: number;
    download_url: string;
    expires_at: string;
  } | null>(null);

  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const staffMeQuery = useQuery({
    queryKey: ['ops', 'me'],
    queryFn: () =>
      apiFetch<{
        staff: { id: string; staff_ref: string; email: string; display_name: string; role: string };
      }>('/v1/ops/auth/me'),
    retry: false,
  });

  useEffect(() => {
    if ((staffMeQuery.error as HttpClientError | null)?.status === 401) {
      router.replace('/ops/login');
    }
  }, [staffMeQuery.error, router]);

  const staff = staffMeQuery.data?.staff;

  const overviewQuery = useQuery({
    queryKey: ['ops', 'overview'],
    queryFn: () =>
      apiFetch<{
        cards: { active_orders: number; overdue_payments: number; disputed_value_inr: string; withdrawal_backlog: number; unmatched_balances: number };
        pilot_metrics: {
          completion_ratio_pct: number;
          disputes_per_100_orders: number;
          disputes_per_100_holds?: number;
          median_reported_to_release_sec: number;
          aged_holds_gt_1h: number;
          quotes_created?: number;
          confirmed_holds?: number;
          completed_trades?: number;
          oldest_open_case_minutes?: number;
          ledger_diff_usdt?: string;
        };
        system_health: {
          data_freshness: string;
          postgres: string;
          custody_partner: string;
          outbox_backlog: number;
          onboarding_paused?: boolean;
          trading_paused: boolean;
          deposits_paused?: boolean;
          releases_paused?: boolean;
          withdrawals_paused: boolean;
          sandbox_mode: boolean;
          live_trading_enabled: boolean;
        };
        providers: Record<string, Record<string, unknown>>;
      }>('/v1/ops/overview'),
    enabled: Boolean(staff),
    refetchInterval: 15_000,
  });

  const ordersQuery = useQuery({
    queryKey: ['ops', 'orders', searchQ, orderFilter],
    queryFn: () => {
      const qs = new URLSearchParams();
      if (searchQ) qs.set('q', searchQ);
      if (orderFilter) qs.set('filter', orderFilter);
      return apiFetch<{ orders: SupportOrderItem[] }>(`/v1/ops/orders?${qs.toString()}`);
    },
    enabled: Boolean(staff) && tab === 'support',
  });

  const casesQuery = useQuery({
    queryKey: ['ops', 'cases', caseSort],
    queryFn: () => apiFetch<{ cases: CaseItem[] }>(`/v1/ops/cases?sort=${caseSort}`),
    enabled: Boolean(staff) && tab === 'cases',
  });

  const riskQuery = useQuery({
    queryKey: ['ops', 'risk'],
    queryFn: () =>
      apiFetch<{
        method_reviews: Array<{
          id: string;
          owner_ref: string;
          owner_name: string;
          beneficiary_name: string;
          method_type: string;
          display_mask: string;
          name_match_score: number;
          status: string;
        }>;
        buyer_profiles: Array<{
          id: string;
          user_id: string;
          user_ref: string;
          display_name: string;
          approval_status: string;
          daily_exposure_inr: string;
        }>;
        active_holds: Array<{
          id: string;
          user_ref: string;
          scope: string;
          reason_code: string;
          notes: string;
          review_date: string;
        }>;
      }>('/v1/ops/risk'),
    enabled: Boolean(staff) && tab === 'risk',
    retry: false,
  });

  const treasuryQuery = useQuery({
    queryKey: ['ops', 'treasury'],
    queryFn: () =>
      apiFetch<{
        reconciliation: Record<string, unknown>;
        withdrawal_backlog: Array<{
          id: string;
          public_ref: string;
          user_ref: string;
          network: string;
          requested_amount: string;
          fee: string;
          net_received: string;
          status: string;
          partner_ref: string | null;
          tx_hash: string | null;
          created_at: string;
        }>;
        exceptions: Array<{ id: string; kind: string; reference: string; amount: string; status: string; notes: string | null }>;
        snapshots?: Array<{ id: string; kind: string; custody_total: string; internal_total: string; difference: string; paused_movements: boolean; created_at: string }>;
      }>('/v1/ops/treasury'),
    enabled: Boolean(staff) && tab === 'treasury',
    retry: false,
  });

  const adminQuery = useQuery({
    queryKey: ['ops', 'admin'],
    queryFn: () =>
      apiFetch<{
        active_config: {
          id: string;
          version: number;
          seller_fee_bps: number;
          withholding_bps: number;
          withdrawal_fee_usdt: string;
          min_deposit_usdt: string;
          required_confirmations: number;
          enabled_network: string;
          enabled_payment_methods: string[];
          onboarding_paused?: boolean;
          trading_paused: boolean;
          deposits_paused?: boolean;
          releases_paused?: boolean;
          withdrawals_paused: boolean;
          sandbox_mode: boolean;
          live_trading_enabled: boolean;
          tax_config_approved: boolean;
          effective_at: string;
          all_launch_gates_signed: boolean;
          launch_checklist: Array<{ key: string; title: string; ownerName: string; signedOff: boolean; evidenceRef: string }>;
        };
        history: Array<{
          id: string;
          version: number;
          status: string;
          seller_fee_bps: number;
          withholding_bps: number;
          withdrawal_fee_usdt: string;
          enabled_payment_methods: string[];
          onboarding_paused?: boolean;
          trading_paused: boolean;
          deposits_paused?: boolean;
          releases_paused?: boolean;
          withdrawals_paused: boolean;
          effective_at: string;
          proposed_by_id: string | null;
          proposed_by: string;
          approved_by: string | null;
        }>;
      }>('/v1/ops/admin'),
    enabled: Boolean(staff) && tab === 'admin',
    retry: false,
  });

  useEffect(() => {
    if (adminQuery.data?.active_config) {
      const a = adminQuery.data.active_config;
      setFeeBps(String(a.seller_fee_bps));
      setWithholdBps(String(a.withholding_bps));
      setWdFeeUsdt(a.withdrawal_fee_usdt);
      setMinDepUsdt(a.min_deposit_usdt);
      setReqConf(String(a.required_confirmations));
      setEnabledMethods(a.enabled_payment_methods);
      setPauseTrading(a.trading_paused);
      setPauseWithdrawals(a.withdrawals_paused);
    }
  }, [adminQuery.data]);

  async function handleLogout() {
    await apiFetch('/v1/ops/auth/logout', { method: 'POST' }).catch(() => {});
    setStoredToken('ops', null);
    queryClient.clear();
    router.push('/ops/login');
  }

  const cases = casesQuery.data?.cases ?? [];
  const activeCase = cases.find((c) => c.id === selectedCaseId) ?? cases[0] ?? null;
  const supportOrders = ordersQuery.data?.orders ?? [];
  const selectedSupportOrder =
    supportOrders.find((o) => o.id === selectedOrderId) ?? supportOrders[0] ?? null;

  const activeTabError =
    actionErr ??
    (tab === 'risk' && riskQuery.error ? `${(riskQuery.error as HttpClientError).status}: ${riskQuery.error.message}` : null) ??
    (tab === 'treasury' && treasuryQuery.error ? `${(treasuryQuery.error as HttpClientError).status}: ${treasuryQuery.error.message}` : null) ??
    (tab === 'admin' && adminQuery.error ? `${(adminQuery.error as HttpClientError).status}: ${adminQuery.error.message}` : null);

  const navButtons: Array<{ id: OpsTab; label: string; icon: React.ComponentType<{ className?: string }> }> = [
    { id: 'overview', label: 'Overview', icon: Activity },
    { id: 'cases', label: 'Dispute Queue', icon: ShieldAlert },
    { id: 'support', label: 'Support View', icon: Users },
    { id: 'risk', label: 'Risk & Compliance', icon: AlertTriangle },
    { id: 'treasury', label: 'Treasury', icon: Scale },
    { id: 'admin', label: 'Admin & Config', icon: Sliders },
    { id: 'reports', label: 'Reports CSV', icon: Download },
  ];

  const sampleQty = 100;
  const sampleRate = 90;
  const proposedFeeUsdt = (sampleQty * (Number(feeBps || '0') / 10000)).toFixed(2);
  const proposedGrossInr = sampleQty * sampleRate;
  const proposedWithholdInr = (proposedGrossInr * (Number(withholdBps || '0') / 10000)).toFixed(2);
  const proposedNetInr = (proposedGrossInr - Number(proposedWithholdInr)).toFixed(2);

  return (
    <div className="min-h-screen bg-brand-canvas text-brand-ink">
      {/* Persistent Dark Indigo-Slate Operations Left Sidebar (1440px desktop) */}
      <aside className="hidden lg:fixed lg:inset-y-0 lg:left-0 lg:flex lg:w-64 lg:flex-col lg:border-r lg:border-indigo-500/20 lg:bg-brand-ops-navy lg:text-slate-100">
        <div className="flex h-16 items-center gap-3 border-b border-indigo-500/15 px-5">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-indigo-400/30 bg-indigo-500/15 font-mono text-sm font-bold text-indigo-300">
            OP
          </div>
          <div>
            <div className="text-base font-semibold tracking-tight text-slate-50">Veltro Ops</div>
            <div className="text-[11px] font-medium text-indigo-300">Staff Operations Console</div>
          </div>
        </div>

        <nav className="flex-1 space-y-1 px-3 py-5" aria-label="Operations navigation">
          {navButtons.map((b) => {
            const Icon = b.icon;
            const active = tab === b.id;
            return (
              <button
                key={b.id}
                type="button"
                onClick={() => {
                  setActionErr(null);
                  setTab(b.id);
                }}
                className={`relative flex min-h-[44px] w-full items-center gap-3 rounded-xl px-3.5 text-left text-sm font-medium transition ${
                  active
                    ? 'bg-brand-ops-slate text-slate-50 ring-1 ring-indigo-400/30'
                    : 'text-slate-400 hover:bg-brand-ops-slate/60 hover:text-slate-200'
                }`}
              >
                {active && <span className="absolute left-0 top-2.5 bottom-2.5 w-0.5 rounded-r bg-indigo-400" />}
                <Icon className={`h-[18px] w-[18px] ${active ? 'text-indigo-300' : 'text-slate-500'}`} />
                {b.label}
              </button>
            );
          })}
        </nav>

        <div className="space-y-3 border-t border-indigo-500/15 p-4">
          {staff && (
            <div className="rounded-xl border border-indigo-500/20 bg-brand-ops-slate/70 p-3">
              <div className="truncate text-sm font-semibold text-slate-100">{staff.display_name}</div>
              <div className="mt-1 flex items-center justify-between text-xs">
                <span className="font-mono text-slate-400">{staff.staff_ref}</span>
                <span className="rounded border border-indigo-400/30 bg-indigo-500/15 px-2 py-0.5 font-mono font-semibold text-indigo-300">
                  {staff.role}
                </span>
              </div>
            </div>
          )}
          <button
            type="button"
            onClick={handleLogout}
            className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-slate-800 bg-brand-ops-slate/60 text-sm font-medium text-slate-300 transition hover:bg-brand-ops-slate hover:text-slate-100"
          >
            <LogOut className="h-4 w-4" />
            Sign Out
          </button>
        </div>
      </aside>

      <div className="flex min-h-screen flex-col lg:pl-64">
        {/* Mobile Ops Header */}
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-indigo-500/20 bg-brand-ops-navy px-4 py-3 text-slate-100 lg:hidden">
          <div className="flex items-center gap-2.5">
            <Shield className="h-5 w-5 text-indigo-400" />
            <span className="font-semibold">Veltro Ops</span>
            {staff && (
              <span className="rounded border border-indigo-400/30 bg-indigo-500/15 px-2 py-0.5 font-mono text-xs text-indigo-300">
                {staff.role}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={handleLogout}
            className="min-h-[44px] rounded-xl border border-slate-800 bg-brand-ops-slate px-3 text-xs font-medium text-slate-200"
          >
            Sign Out
          </button>
        </header>

        {/* Persistent Data Freshness & Provider Health Bar */}
        <div className="sticky top-0 z-20 border-b border-brand-border bg-[#0A0E17]/95 px-4 py-2.5 backdrop-blur-md lg:px-8">
          <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="flex flex-wrap items-center gap-3">
              <span className="inline-flex items-center gap-1.5 font-medium text-slate-200">
                <span className="h-2 w-2 rounded-full bg-emerald-400" />
                DB: {overviewQuery.data?.system_health.postgres ?? 'CHECKING'}
              </span>
              <span className="font-mono text-brand-muted tabular-nums">
                Freshness:{' '}
                {overviewQuery.data?.system_health.data_freshness
                  ? new Date(overviewQuery.data.system_health.data_freshness).toLocaleTimeString('en-IN')
                  : '—'}
              </span>
              <span className="rounded-full border border-brand-border bg-brand-surface px-2.5 py-0.5 font-mono font-medium text-slate-200">
                Custody: {overviewQuery.data?.system_health.custody_partner ?? 'CHECKING'}
              </span>
              <span className="rounded-full border border-brand-border bg-brand-surface px-2.5 py-0.5 font-mono font-medium text-slate-200 tabular-nums">
                Outbox: {overviewQuery.data?.system_health.outbox_backlog ?? 0}
              </span>
              {overviewQuery.data?.system_health.trading_paused && (
                <span className="rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-0.5 font-semibold text-amber-300">
                  NEW ORDERS PAUSED
                </span>
              )}
              {overviewQuery.data?.system_health.withdrawals_paused && (
                <span className="rounded-full border border-rose-500/30 bg-rose-500/10 px-2.5 py-0.5 font-semibold text-rose-300">
                  WITHDRAWALS PAUSED
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => void queryClient.invalidateQueries({ queryKey: ['ops'] })}
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-brand-border bg-brand-surface px-3 font-medium text-slate-200 transition hover:bg-brand-elevated"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Refresh Health
            </button>
          </div>

          {/* Mobile / Tablet Ops Tab Bar */}
          <div className="mt-2 flex flex-wrap gap-1.5 lg:hidden">
            {navButtons.map((b) => (
              <button
                key={b.id}
                type="button"
                onClick={() => setTab(b.id)}
                className={`min-h-[44px] rounded-xl px-3 text-xs font-medium ${
                  tab === b.id
                    ? 'border border-indigo-400/30 bg-brand-ops-slate text-slate-100'
                    : 'border border-brand-border bg-brand-surface text-brand-muted'
                }`}
              >
                {b.label}
              </button>
            ))}
          </div>
        </div>

        <main className="mx-auto w-full max-w-7xl flex-1 space-y-6 px-4 py-6 lg:px-8">
          {notice && (
            <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/10 p-4 text-sm font-medium text-emerald-200">
              {notice}
            </div>
          )}
          {activeTabError && (
            <div role="alert" className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-sm font-medium text-rose-300">
              {activeTabError}
            </div>
          )}

          {/* OVERVIEW */}
          {tab === 'overview' && overviewQuery.data && (
            <div className="space-y-6">
              <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-5">
                <button
                  type="button"
                  onClick={() => {
                    setOrderFilter('active');
                    setTab('support');
                  }}
                  className="rounded-2xl border border-brand-border border-t-2 border-t-emerald-400 bg-brand-surface p-4 text-left transition hover:border-[#2A3548] hover:bg-brand-elevated"
                >
                  <div className="text-xs font-semibold uppercase tracking-wider text-brand-muted">
                    Active Orders
                  </div>
                  <div className="mt-1.5 font-mono text-2xl font-semibold text-slate-50 tabular-nums">
                    {overviewQuery.data.cards.active_orders}
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setOrderFilter('overdue');
                    setTab('support');
                  }}
                  className="rounded-2xl border border-brand-border border-t-2 border-t-amber-400 bg-brand-surface p-4 text-left transition hover:border-[#2A3548] hover:bg-brand-elevated"
                >
                  <div className="text-xs font-semibold uppercase tracking-wider text-brand-muted">
                    Overdue Payments
                  </div>
                  <div className="mt-1.5 font-mono text-2xl font-semibold text-amber-300 tabular-nums">
                    {overviewQuery.data.cards.overdue_payments}
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => setTab('cases')}
                  className="rounded-2xl border border-brand-border border-t-2 border-t-rose-400 bg-brand-surface p-4 text-left transition hover:border-[#2A3548] hover:bg-brand-elevated"
                >
                  <div className="text-xs font-semibold uppercase tracking-wider text-brand-muted">
                    Disputed Value
                  </div>
                  <div className="mt-1.5 font-mono text-xl font-semibold text-rose-300 tabular-nums">
                    ₹{overviewQuery.data.cards.disputed_value_inr}
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => setTab('treasury')}
                  className="rounded-2xl border border-brand-border border-t-2 border-t-indigo-400 bg-brand-surface p-4 text-left transition hover:border-[#2A3548] hover:bg-brand-elevated"
                >
                  <div className="text-xs font-semibold uppercase tracking-wider text-brand-muted">
                    Withdrawal Backlog
                  </div>
                  <div className="mt-1.5 font-mono text-2xl font-semibold text-slate-50 tabular-nums">
                    {overviewQuery.data.cards.withdrawal_backlog}
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => setTab('treasury')}
                  className="rounded-2xl border border-brand-border border-t-2 border-t-slate-400 bg-brand-surface p-4 text-left transition hover:border-[#2A3548] hover:bg-brand-elevated"
                >
                  <div className="text-xs font-semibold uppercase tracking-wider text-brand-muted">
                    Unmatched Balances
                  </div>
                  <div className="mt-1.5 font-mono text-2xl font-semibold text-slate-50 tabular-nums">
                    {overviewQuery.data.cards.unmatched_balances}
                  </div>
                </button>
              </div>

              <div className="grid gap-4 lg:grid-cols-2">
                <div className="space-y-3 rounded-2xl border border-brand-border bg-brand-surface p-5 text-sm">
                  <h2 className="font-semibold text-slate-100">Provider Integrations</h2>
                  <div className="grid gap-2.5 sm:grid-cols-2">
                    {Object.entries(overviewQuery.data.providers)
                      .filter(([k]) => k !== 'sandbox_mode')
                      .map(([name, info]) => (
                        <div key={name} className="rounded-xl border border-brand-border bg-brand-elevated/60 p-3 text-xs">
                          <div className="font-semibold capitalize text-slate-100">{name.replace(/_/g, ' ')}</div>
                          <div className="mt-0.5 font-mono text-brand-muted">Provider: {String(info.provider ?? 'n/a')}</div>
                          <div className={`mt-1 font-medium ${info.configured ? 'text-emerald-400' : 'text-amber-300'}`}>
                            {info.configured ? 'Configured' : 'Needs Credentials'}
                          </div>
                        </div>
                      ))}
                  </div>
                </div>
                <div className="space-y-2.5 rounded-2xl border border-brand-border bg-brand-surface p-5 text-sm text-slate-300">
                  <h2 className="font-semibold text-slate-100">Pilot &amp; SLA Metrics (A06 — No PII)</h2>
                  <div className="tabular-nums">
                    Funnel: <strong className="text-slate-100">{overviewQuery.data.pilot_metrics.quotes_created ?? 0} quotes → {overviewQuery.data.pilot_metrics.confirmed_holds ?? 0} holds → {overviewQuery.data.pilot_metrics.completed_trades ?? 0} completed</strong>
                  </div>
                  <div className="tabular-nums">
                    Completion Ratio: <strong className="text-slate-100">{overviewQuery.data.pilot_metrics.completion_ratio_pct}%</strong>
                  </div>
                  <div className="tabular-nums">
                    Disputes / 100 Holds: <strong className="text-slate-100">{overviewQuery.data.pilot_metrics.disputes_per_100_holds ?? overviewQuery.data.pilot_metrics.disputes_per_100_orders}</strong>
                  </div>
                  <div className="tabular-nums">
                    Median Claim-to-Release: <strong className="text-slate-100">{overviewQuery.data.pilot_metrics.median_reported_to_release_sec}s</strong>
                  </div>
                  <div className="tabular-nums">
                    Oldest Open Case: <strong className="text-slate-100">{overviewQuery.data.pilot_metrics.oldest_open_case_minutes ?? 0}m</strong> · Ledger Diff:{' '}
                    <strong className="font-mono text-emerald-300">{overviewQuery.data.pilot_metrics.ledger_diff_usdt ?? '0.000000'} USDT</strong>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* DISPUTE CASE QUEUE (Split-Pane) */}
          {tab === 'cases' && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h1 className="text-xl font-semibold text-slate-50">
                  Dispute Case Queue (15-min Ack / 4h Update SLA)
                </h1>
                <div className="flex gap-2">
                  {(['age', 'amount', 'risk'] as const).map((s) => (
                    <button
                      key={s}
                      type="button"
                      onClick={() => setCaseSort(s)}
                      className={`min-h-[44px] rounded-xl px-4 text-sm font-medium capitalize transition ${
                        caseSort === s
                          ? 'border border-indigo-400/30 bg-brand-ops-slate text-slate-100'
                          : 'border border-brand-border bg-brand-surface text-brand-muted hover:text-slate-200'
                      }`}
                    >
                      Sort: {s}
                    </button>
                  ))}
                </div>
              </div>

              {cases.length === 0 ? (
                <div className="rounded-2xl border border-brand-border bg-brand-surface p-8 text-center text-brand-muted">
                  No dispute cases in queue.
                </div>
              ) : (
                <div className="grid gap-5 lg:grid-cols-12">
                  {/* Left Queue List */}
                  <div className="space-y-2.5 lg:col-span-5">
                    {cases.map((c) => {
                      const sla = slaText(c.response_deadline, nowMs);
                      const selected = activeCase?.id === c.id;
                      return (
                        <button
                          key={c.id}
                          type="button"
                          onClick={() => setSelectedCaseId(c.id)}
                          className={`w-full rounded-2xl border p-4 text-left transition ${
                            selected
                              ? 'border-emerald-500/40 bg-emerald-500/[0.08]'
                              : 'border-brand-border bg-brand-surface hover:border-[#2A3548]'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono text-sm font-semibold text-slate-100">
                              {c.case_ref} · {c.order.order_id}
                            </span>
                            <span className="rounded-full border border-amber-500/25 bg-amber-500/10 px-2.5 py-0.5 text-[11px] font-semibold text-amber-300">
                              {c.status}
                            </span>
                          </div>
                          <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-brand-muted">
                            <span className="font-medium text-slate-200">{c.reason}</span> ·{' '}
                            <span className="font-mono font-semibold text-slate-100 tabular-nums">₹{c.amount_inr}</span> ·{' '}
                            <span className="tabular-nums">Risk {c.risk_score}</span>
                          </div>
                          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                            <span className="text-brand-muted">
                              Assignee: <strong className="text-slate-200">{c.reviewer?.name ?? 'Unassigned'}</strong>
                            </span>
                            <span
                              className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-mono font-semibold tabular-nums ${
                                sla.overdue ? 'bg-rose-500/15 text-rose-300' : 'bg-amber-500/15 text-amber-300'
                              }`}
                            >
                              <Clock className="h-3 w-3" />
                              {sla.text}
                            </span>
                          </div>
                          <div className="mt-1.5 flex flex-wrap gap-2 font-mono text-[11px] text-brand-muted">
                            <span>Payment: {c.payment_state.status}</span> ·{' '}
                            <span>Custody: {c.custody_state.frozen_by_dispute ? 'FROZEN' : c.order.state}</span>
                          </div>
                        </button>
                      );
                    })}
                  </div>

                  {/* Right Split-Pane Case Detail */}
                  {activeCase && (
                    <div className="space-y-5 rounded-2xl border border-brand-border bg-brand-surface p-5 lg:col-span-7">
                      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-brand-border pb-4">
                        <div>
                          <div className="font-mono text-lg font-semibold text-slate-100">
                            {activeCase.case_ref} · Order {activeCase.order.order_id} (v{activeCase.order.version})
                          </div>
                          <div className="mt-1 text-xs text-brand-muted">
                            {activeCase.reason} · Seller {activeCase.order.seller_ref} → Buyer {activeCase.order.buyer_ref} ·{' '}
                            <strong className="font-mono text-slate-100">₹{activeCase.amount_inr}</strong> ({activeCase.order.quantity} USDT)
                          </div>
                        </div>
                        <span className="rounded-full border border-amber-500/25 bg-amber-500/10 px-3 py-1 text-xs font-semibold text-amber-300">
                          {activeCase.status}
                        </span>
                      </div>

                      <div className="grid gap-3 rounded-xl border border-brand-border bg-brand-elevated/60 p-3.5 text-xs sm:grid-cols-2">
                        <div className="space-y-0.5 text-slate-300">
                          <div className="font-semibold text-slate-100">Payment State</div>
                          <div>Status: {activeCase.payment_state.status}</div>
                          <div>Ref Mask: <code className="font-mono text-slate-200">{activeCase.payment_state.bank_ref_mask ?? '—'}</code></div>
                        </div>
                        <div className="space-y-0.5 text-slate-300">
                          <div className="font-semibold text-slate-100">Custody State</div>
                          <div>Hold Ref: <code className="font-mono text-slate-200">{activeCase.custody_state.hold_partner_ref ?? '—'}</code></div>
                          <div>Reserved: <strong className="font-mono text-slate-100 tabular-nums">{activeCase.custody_state.reserved_usdt} USDT</strong></div>
                        </div>
                      </div>

                      <div className="space-y-1">
                        <div className="text-xs font-semibold uppercase tracking-wider text-brand-muted">
                          Case Narrative {activeCase.reference ? `· Ref ${activeCase.reference}` : ''}
                        </div>
                        <p className="rounded-xl border border-brand-border bg-brand-elevated/40 p-3 text-sm text-slate-200">
                          {activeCase.narrative}
                        </p>
                      </div>

                      {activeCase.invalidation_reason && (
                        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs font-medium text-rose-200">
                          Previous approval invalidated: {activeCase.invalidation_reason}
                        </div>
                      )}
                      {activeCase.next_update_at && (
                        <div className="text-xs text-amber-200">
                          Customer next update deadline: {new Date(activeCase.next_update_at).toLocaleString('en-IN')}
                        </div>
                      )}
                      {/* Timeline */}
                      <div className="space-y-2">
                        <div className="text-xs font-semibold uppercase tracking-wider text-brand-muted">
                          Order &amp; Case Timeline
                        </div>
                        <div className="max-h-44 space-y-1.5 overflow-y-auto rounded-xl border border-brand-border bg-brand-elevated/40 p-3 text-xs">
                          {activeCase.timeline.length === 0 ? (
                            <div className="text-brand-muted">No chat/system messages recorded.</div>
                          ) : (
                            activeCase.timeline.map((ev) => (
                              <div key={ev.id} className="border-b border-brand-border pb-1.5 text-slate-300 last:border-0">
                                <span className="font-mono font-semibold text-slate-100">{ev.sender_role}</span>{' '}
                                <span className="text-brand-muted">({new Date(ev.created_at).toLocaleString('en-IN')})</span>:{' '}
                                <span>{ev.body}</span>
                              </div>
                            ))
                          )}
                        </div>
                      </div>

                      {/* Buyer Payment Proofs */}
                      {activeCase.payment_proofs?.length > 0 && (
                        <div className="space-y-2">
                          <div className="text-xs font-semibold uppercase tracking-wider text-brand-muted">
                            Buyer Payment Proofs ({activeCase.payment_proofs.length})
                          </div>
                          <div className="space-y-2">
                            {activeCase.payment_proofs.map((proof) => (
                              <div
                                key={proof.id}
                                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-500/25 bg-emerald-500/[0.06] p-3 text-xs"
                              >
                                <div className="flex items-center gap-2">
                                  <FileWarning className="h-4 w-4 text-emerald-400" />
                                  <div>
                                    <div className="font-medium text-slate-100">{proof.originalFilename}</div>
                                    <div className="font-mono text-[11px] text-brand-muted">
                                      {proof.mimeType} · {(proof.sizeBytes / 1024).toFixed(1)} KB
                                    </div>
                                  </div>
                                </div>
                                <div className="flex items-center gap-2">
                                  <span
                                    className={`rounded-full border px-2.5 py-0.5 font-mono font-semibold ${
                                      proof.scanState === 'CLEAN'
                                        ? 'border-emerald-500/25 bg-emerald-500/10 text-emerald-300'
                                        : proof.scanState === 'QUARANTINED'
                                          ? 'border-rose-500/25 bg-rose-500/10 text-rose-300'
                                          : 'border-amber-500/25 bg-amber-500/10 text-amber-300'
                                    }`}
                                  >
                                    {proof.scanState}
                                  </span>
                                  {!proof.restricted && proof.scanState === 'CLEAN' && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        void apiDownload(
                                          `/v1/orders/${activeCase.order.id}/payment-proof/${proof.id}`,
                                          proof.originalFilename
                                        )
                                      }
                                      className="inline-flex min-h-[36px] items-center gap-1 rounded-lg bg-emerald-500 px-3 text-xs font-semibold text-slate-950"
                                    >
                                      <Download className="h-3.5 w-3.5" />
                                      View Proof
                                    </button>
                                  )}
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {/* Quarantined Evidence Viewer */}
                      <div className="space-y-2">
                        <div className="text-xs font-semibold uppercase tracking-wider text-brand-muted">
                          Evidence Viewer (Encrypted &amp; Antivirus Scanned)
                        </div>
                        {activeCase.evidence.length === 0 ? (
                          <div className="rounded-xl border border-brand-border bg-brand-elevated/40 p-3 text-xs text-brand-muted">
                            No evidence uploaded.
                          </div>
                        ) : (
                          <div className="space-y-2">
                            {activeCase.evidence.map((ev) => (
                              <div
                                key={ev.id}
                                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-brand-border bg-brand-elevated/50 p-3 text-xs"
                              >
                                <div className="flex items-center gap-2">
                                  <FileWarning className="h-4 w-4 text-brand-muted" />
                                  <div>
                                    <div className="font-medium text-slate-100">{ev.originalFilename}</div>
                                    <div className="font-mono text-[11px] text-brand-muted">
                                      {ev.mimeType} · {(ev.sizeBytes / 1024).toFixed(1)} KB
                                    </div>
                                  </div>
                                </div>
                                <div className="flex items-center gap-2">
                                  <span
                                    className={`rounded-full border px-2.5 py-0.5 font-mono font-semibold ${
                                      ev.scanState === 'CLEAN'
                                        ? 'border-emerald-500/25 bg-emerald-500/10 text-emerald-300'
                                        : ev.scanState === 'QUARANTINED'
                                          ? 'border-rose-500/25 bg-rose-500/10 text-rose-300'
                                          : 'border-amber-500/25 bg-amber-500/10 text-amber-300'
                                    }`}
                                  >
                                    {ev.scanState}
                                  </span>
                                  {!ev.restricted && ev.scanState === 'CLEAN' && (
                                    <button
                                      type="button"
                                      onClick={() => void apiDownload(`/v1/evidence/${ev.id}`, ev.originalFilename)}
                                      className="inline-flex min-h-[36px] items-center gap-1 rounded-lg bg-emerald-500 px-3 text-xs font-semibold text-slate-950"
                                    >
                                      <Download className="h-3.5 w-3.5" />
                                      View File
                                    </button>
                                  )}
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>

                      {/* Two-Person Dual-Control Approval Bar */}
                      {!['RESOLVED_RELEASE', 'RESOLVED_UNLOCK', 'CLOSED'].includes(activeCase.status) && (
                        <div className="space-y-3 rounded-2xl border border-brand-border bg-brand-elevated/60 p-4">
                          <div className="text-xs font-semibold uppercase tracking-wider text-slate-100">
                            Two-Person Dual-Control Resolution Bar
                          </div>
                          {activeCase.proposed_outcome && (
                            <div className="rounded-xl border border-amber-500/25 bg-amber-500/10 p-3 text-xs text-amber-200">
                              Pending Proposal: <strong>{activeCase.proposed_outcome}</strong> by{' '}
                              <strong>{activeCase.reviewer?.name}</strong> — &ldquo;{activeCase.proposed_notes}&rdquo;
                            </div>
                          )}

                          <div className="space-y-2">
                            <input
                              type="text"
                              value={proposalNotes}
                              onChange={(e) => setProposalNotes(e.target.value)}
                              placeholder="Reviewer investigation notes..."
                              className="min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-surface px-3 text-sm text-slate-100 placeholder-slate-500"
                            />
                            <div className="flex flex-wrap gap-2">
                              <button
                                type="button"
                                onClick={async () => {
                                  try {
                                    await apiFetch('/v1/ops/cases', {
                                      method: 'POST',
                                      body: JSON.stringify({
                                        action: 'PROPOSE',
                                        case_id: activeCase.id,
                                        proposed_outcome: 'RELEASE',
                                        notes: proposalNotes,
                                      }),
                                    });
                                    setNotice('Release outcome proposed. Independent approver required.');
                                    void casesQuery.refetch();
                                  } catch (e) {
                                    setActionErr(e instanceof Error ? e.message : 'Propose failed');
                                  }
                                }}
                                className="min-h-[44px] rounded-xl border border-brand-border bg-brand-surface px-3 text-xs font-medium text-slate-200 hover:bg-[#1F2735]"
                              >
                                Propose Release
                              </button>
                              <button
                                type="button"
                                onClick={async () => {
                                  try {
                                    await apiFetch('/v1/ops/cases', {
                                      method: 'POST',
                                      body: JSON.stringify({
                                        action: 'PROPOSE',
                                        case_id: activeCase.id,
                                        proposed_outcome: 'UNLOCK',
                                        notes: proposalNotes,
                                      }),
                                    });
                                    setNotice('Unlock outcome proposed. Independent approver required.');
                                    void casesQuery.refetch();
                                  } catch (e) {
                                    setActionErr(e instanceof Error ? e.message : 'Propose failed');
                                  }
                                }}
                                className="min-h-[44px] rounded-xl border border-brand-border bg-brand-surface px-3 text-xs font-medium text-slate-200 hover:bg-[#1F2735]"
                              >
                                Propose Unlock
                              </button>
                              <button
                                type="button"
                                onClick={async () => {
                                  try {
                                    await apiFetch('/v1/ops/cases', {
                                      method: 'POST',
                                      body: JSON.stringify({
                                        action: 'PROPOSE',
                                        case_id: activeCase.id,
                                        proposed_outcome: 'CONTINUE_INVESTIGATION',
                                        notes: proposalNotes,
                                      }),
                                    });
                                    setNotice('Case kept under investigation.');
                                    void casesQuery.refetch();
                                  } catch (e) {
                                    setActionErr(e instanceof Error ? e.message : 'Update failed');
                                  }
                                }}
                                className="min-h-[44px] rounded-xl border border-brand-border bg-brand-surface px-3 text-xs font-medium text-brand-muted"
                              >
                                Continue Investigation
                              </button>
                            </div>
                          </div>

                          {activeCase.status === 'PENDING_APPROVAL' && (
                            <div className="space-y-2 border-t border-brand-border pt-3">
                              <input
                                type="text"
                                value={approvalSummary}
                                onChange={(e) => setApprovalSummary(e.target.value)}
                                placeholder="Independent approver summary..."
                                className="min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-surface px-3 text-sm text-slate-100 placeholder-slate-500"
                              />
                              <button
                                type="button"
                                onClick={async () => {
                                  try {
                                    await apiFetch('/v1/ops/cases', {
                                      method: 'POST',
                                      body: JSON.stringify({
                                        action: 'APPROVE',
                                        case_id: activeCase.id,
                                        expected_order_version: activeCase.order.version,
                                        resolution_summary: approvalSummary,
                                      }),
                                    });
                                    setNotice('Case resolved by dual control.');
                                    void casesQuery.refetch();
                                  } catch (e) {
                                    setActionErr(e instanceof Error ? e.message : 'Approval blocked');
                                  }
                                }}
                                className="min-h-[44px] w-full rounded-xl bg-emerald-500 px-4 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400"
                              >
                                Approve Financial Outcome (Independent Approver Required)
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* SUPPORT VIEW */}
          {tab === 'support' && (
            <div className="grid gap-5 lg:grid-cols-12">
              <div className="space-y-4 rounded-2xl border border-brand-border bg-brand-surface p-5 lg:col-span-7">
                <div className="flex flex-wrap gap-2">
                  <input
                    type="text"
                    placeholder="Search by Order ID or masked User Ref (USR-...)"
                    value={searchQ}
                    onChange={(e) => setSearchQ(e.target.value)}
                    className="min-h-[44px] flex-1 rounded-xl border border-brand-border bg-brand-elevated px-3 text-sm text-slate-100 placeholder-slate-500"
                  />
                  {orderFilter && (
                    <button
                      type="button"
                      onClick={() => setOrderFilter('')}
                      className="min-h-[44px] rounded-xl border border-brand-border bg-brand-elevated px-3 text-xs font-medium text-slate-200"
                    >
                      Clear Filter ({orderFilter})
                    </button>
                  )}
                </div>
                <div className="space-y-2">
                  {supportOrders.map((o) => (
                    <div
                      key={o.id}
                      onClick={() => setSelectedOrderId(o.id)}
                      className={`cursor-pointer rounded-xl border p-3.5 text-sm transition ${
                        selectedSupportOrder?.id === o.id
                          ? 'border-emerald-500/40 bg-emerald-500/[0.08]'
                          : 'border-brand-border bg-brand-elevated/40 hover:border-[#2A3548]'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-mono font-semibold text-slate-100">
                          {o.order_id} · {o.state}
                        </span>
                        <span className="font-mono text-xs font-semibold text-slate-200 tabular-nums">
                          {o.quantity} USDT (₹{o.expected_inr})
                        </span>
                      </div>
                      <div className="mt-1 text-xs text-brand-muted">
                        Seller: {o.seller_ref} (KYC {o.seller_kyc}, {o.seller_bank_mask ?? 'Masked'}) · Buyer:{' '}
                        {o.buyer_ref} (KYC {o.buyer_kyc}, {o.buyer_bank_mask ?? 'Masked'})
                      </div>
                      <div className="mt-2.5 flex flex-wrap gap-2">
                        <button
                          type="button"
                          onClick={async (e) => {
                            e.stopPropagation();
                            await apiFetch('/v1/ops/orders', {
                              method: 'POST',
                              body: JSON.stringify({
                                action: 'RESEND_ALERT',
                                order_id: o.id,
                                reason: 'Support action reminder',
                              }),
                            });
                            setNotice(`Alert sent for ${o.order_id}`);
                          }}
                          className="min-h-[44px] rounded-xl border border-brand-border bg-brand-surface px-3 text-xs font-medium text-slate-200 hover:bg-brand-elevated"
                        >
                          Resend Alert
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setCreateCaseOrderId(o.id);
                            setCreateCaseReason('');
                          }}
                          className="min-h-[44px] rounded-xl bg-amber-500 px-3 text-xs font-semibold text-slate-950"
                        >
                          Create Case
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="space-y-4 rounded-2xl border border-brand-border bg-brand-surface p-5 lg:col-span-5">
                <h2 className="text-base font-semibold text-slate-100">
                  Read-Only Order Events {selectedSupportOrder ? `(${selectedSupportOrder.order_id})` : ''}
                </h2>
                <p className="text-xs text-brand-muted">
                  Full bank details and identity files are masked. Support cannot release funds or impersonate members.
                </p>
                {selectedSupportOrder ? (
                  <div className="space-y-3">
                    {selectedSupportOrder.state === 'PAYMENT_REVIEW' && (
                      <div className="space-y-2 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs">
                        <div className="font-semibold text-amber-200">Documented No-Payment Unlock (Compliance / Treasury / Admin)</div>
                        <textarea
                          rows={2}
                          value={noPayNotes}
                          onChange={(e) => setNoPayNotes(e.target.value)}
                          placeholder="Document no-payment check under rail policy..."
                          className="w-full rounded-lg border border-brand-border bg-brand-surface p-2 text-slate-100"
                        />
                        <button
                          type="button"
                          onClick={async () => {
                            try {
                              await apiFetch(`/v1/ops/orders/${selectedSupportOrder.id}/no-payment-unlock`, {
                                method: 'POST',
                                body: JSON.stringify({
                                  check_notes: noPayNotes,
                                  expected_version: selectedSupportOrder.version,
                                }),
                              });
                              setNotice(`Approved no-payment unlock for ${selectedSupportOrder.order_id}.`);
                              void ordersQuery.refetch();
                            } catch (e) {
                              setActionErr(e instanceof Error ? e.message : 'Unlock forbidden');
                            }
                          }}
                          className="min-h-[40px] w-full rounded-lg bg-amber-500 px-3 font-semibold text-slate-950"
                        >
                          Approve No-Payment Unlock → UNLOCK_PENDING
                        </button>
                      </div>
                    )}
                    <div className="space-y-1 rounded-xl border border-brand-border bg-brand-elevated/60 p-3 text-xs text-slate-300">
                      <div>Payment Ref Mask: <code className="font-mono text-slate-100">{selectedSupportOrder.payment_ref_mask ?? '—'}</code></div>
                      <div>Seller Bank Mask: <code className="font-mono text-slate-100">{selectedSupportOrder.seller_bank_mask ?? '—'}</code></div>
                      <div>Buyer Bank Mask: <code className="font-mono text-slate-100">{selectedSupportOrder.buyer_bank_mask ?? '—'}</code></div>
                    </div>
                    <div className="max-h-72 space-y-2 overflow-y-auto">
                      {selectedSupportOrder.events.map((ev) => (
                        <div key={ev.id} className="rounded-xl border border-brand-border bg-brand-elevated/40 p-2.5 text-xs">
                          <div className="flex justify-between font-mono text-[11px] text-brand-muted">
                            <span>{ev.sender_role}</span>
                            <span>{new Date(ev.created_at).toLocaleString('en-IN')}</span>
                          </div>
                          <div className="mt-1 text-slate-200">{ev.body}</div>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="text-sm text-brand-muted">Select an order to inspect read-only events.</div>
                )}

                {createCaseOrderId && (
                  <form
                    onSubmit={async (e) => {
                      e.preventDefault();
                      const res = await apiFetch<{ case_ref: string }>('/v1/ops/orders', {
                        method: 'POST',
                        body: JSON.stringify({
                          action: 'CREATE_CASE',
                          order_id: createCaseOrderId,
                          category: createCaseCategory,
                          reason: createCaseReason,
                        }),
                      });
                      setCreateCaseOrderId(null);
                      setNotice(`Created dispute case ${res.case_ref}.`);
                      void ordersQuery.refetch();
                    }}
                    className="space-y-3 rounded-xl border border-amber-500/25 bg-amber-500/10 p-4"
                  >
                    <div className="flex items-center justify-between text-amber-200">
                      <span className="text-xs font-semibold">Create Support Dispute Case</span>
                      <button type="button" onClick={() => setCreateCaseOrderId(null)}>
                        <X className="h-4 w-4" />
                      </button>
                    </div>
                    <select
                      value={createCaseCategory}
                      onChange={(e) => setCreateCaseCategory(e.target.value)}
                      className="min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-surface px-3 text-xs text-slate-100"
                    >
                      <option value="MISSING_CREDIT">Missing credit</option>
                      <option value="WRONG_AMOUNT">Wrong amount</option>
                      <option value="NAME_MISMATCH">Name mismatch</option>
                      <option value="PAID_UNRELEASED">Paid, but unreleased</option>
                      <option value="LATE_TRANSFER">Late transfer</option>
                      <option value="SUSPECTED_FRAUD">Suspected fraud</option>
                      <option value="OTHER">Other</option>
                    </select>
                    <textarea
                      rows={3}
                      required
                      minLength={4}
                      placeholder="Case creation reason..."
                      value={createCaseReason}
                      onChange={(e) => setCreateCaseReason(e.target.value)}
                      className="w-full rounded-xl border border-brand-border bg-brand-surface p-2.5 text-xs text-slate-100 placeholder-slate-500"
                    />
                    <button
                      type="submit"
                      className="min-h-[44px] w-full rounded-xl bg-amber-500 text-xs font-semibold text-slate-950"
                    >
                      Create Case
                    </button>
                  </form>
                )}
              </div>
            </div>
          )}

          {/* RISK & COMPLIANCE */}
          {tab === 'risk' && riskQuery.data && (
            <div className="space-y-6">
              <div className="space-y-4 rounded-2xl border border-brand-border bg-brand-surface p-5">
                <h2 className="font-semibold text-slate-100">Apply Scoped Risk Hold</h2>
                <div className="grid gap-3 sm:grid-cols-5">
                  <input
                    type="text"
                    placeholder="User Ref (USR-...)"
                    value={holdUserRef}
                    onChange={(e) => setHoldUserRef(e.target.value)}
                    className="min-h-[44px] rounded-xl border border-brand-border bg-brand-elevated px-3 text-sm text-slate-100 placeholder-slate-500"
                  />
                  <select
                    value={holdScope}
                    onChange={(e) => setHoldScope(e.target.value as typeof holdScope)}
                    className="min-h-[44px] rounded-xl border border-brand-border bg-brand-elevated px-3 text-sm text-slate-100"
                  >
                    <option value="TRADING">TRADING</option>
                    <option value="WITHDRAWAL">WITHDRAWAL</option>
                    <option value="ALL">ALL</option>
                  </select>
                  <input
                    type="text"
                    placeholder="Reason Code"
                    value={holdReason}
                    onChange={(e) => setHoldReason(e.target.value)}
                    className="min-h-[44px] rounded-xl border border-brand-border bg-brand-elevated px-3 font-mono text-sm text-slate-100"
                  />
                  <input
                    type="text"
                    placeholder="Notes"
                    value={holdNotes}
                    onChange={(e) => setHoldNotes(e.target.value)}
                    className="min-h-[44px] rounded-xl border border-brand-border bg-brand-elevated px-3 text-sm text-slate-100"
                  />
                  <button
                    type="button"
                    onClick={async () => {
                      await apiFetch('/v1/ops/risk', {
                        method: 'POST',
                        body: JSON.stringify({
                          action: 'APPLY_HOLD',
                          user_ref: holdUserRef,
                          scope: holdScope,
                          reason_code: holdReason,
                          notes: holdNotes,
                        }),
                      });
                      setHoldUserRef('');
                      setNotice('Risk hold applied.');
                      void riskQuery.refetch();
                    }}
                    className="min-h-[44px] rounded-xl bg-rose-500 px-4 text-sm font-semibold text-slate-950 transition hover:bg-rose-400"
                  >
                    Apply Hold
                  </button>
                </div>

                {riskQuery.data.active_holds.map((h) => (
                  <div key={h.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-brand-border bg-brand-elevated/40 p-3 text-sm text-slate-300">
                    <span>
                      <strong className="font-mono text-slate-100">{h.user_ref}</strong> · {h.scope} ·{' '}
                      <code className="font-mono text-rose-300">{h.reason_code}</code> · Review{' '}
                      {new Date(h.review_date).toLocaleDateString('en-IN')}
                    </span>
                    <button
                      type="button"
                      onClick={async () => {
                        await apiFetch('/v1/ops/risk', {
                          method: 'POST',
                          body: JSON.stringify({ action: 'LIFT_HOLD', hold_id: h.id, reason: 'Cleared by compliance' }),
                        });
                        void riskQuery.refetch();
                      }}
                      className="min-h-[44px] rounded-xl border border-brand-border bg-brand-surface px-3 text-xs font-medium text-slate-200 hover:bg-brand-elevated"
                    >
                      Lift Hold
                    </button>
                  </div>
                ))}
              </div>

              <div className="grid gap-6 lg:grid-cols-2">
                <div className="space-y-3 rounded-2xl border border-brand-border bg-brand-surface p-5">
                  <h2 className="font-semibold text-slate-100">Bank Name-Match Review Queue</h2>
                  {riskQuery.data.method_reviews.length === 0 ? (
                    <div className="text-sm text-brand-muted">No ambiguous bank methods pending review.</div>
                  ) : (
                    riskQuery.data.method_reviews.map((m) => (
                      <div key={m.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-brand-border bg-brand-elevated/40 p-3 text-xs text-slate-300">
                        <div>
                          <div className="font-semibold text-slate-100">
                            {m.owner_ref} · {m.method_type} {m.display_mask}
                          </div>
                          <div>
                            KYC: {m.owner_name} vs Bank: {m.beneficiary_name} (Match {m.name_match_score}%)
                          </div>
                        </div>
                        <div className="flex gap-2">
                          <button
                            type="button"
                            onClick={async () => {
                              await apiFetch('/v1/ops/risk', {
                                method: 'POST',
                                body: JSON.stringify({
                                  action: 'REVIEW_METHOD',
                                  method_id: m.id,
                                  decision: 'ACTIVE',
                                  reason: 'Manual name verification approved',
                                }),
                              });
                              void riskQuery.refetch();
                            }}
                            className="min-h-[44px] rounded-xl bg-emerald-500 px-3 font-semibold text-slate-950"
                          >
                            Approve
                          </button>
                          <button
                            type="button"
                            onClick={async () => {
                              await apiFetch('/v1/ops/risk', {
                                method: 'POST',
                                body: JSON.stringify({
                                  action: 'REVIEW_METHOD',
                                  method_id: m.id,
                                  decision: 'SUSPENDED',
                                  reason: 'Mismatch rejected',
                                }),
                              });
                              void riskQuery.refetch();
                            }}
                            className="min-h-[44px] rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 font-medium text-rose-300"
                          >
                            Suspend
                          </button>
                        </div>
                      </div>
                    ))
                  )}
                </div>

                <div className="space-y-3 rounded-2xl border border-brand-border bg-brand-surface p-5">
                  <h2 className="font-semibold text-slate-100">Buyer Onboarding Permissions</h2>
                  <div className="max-h-72 space-y-2 overflow-y-auto">
                    {riskQuery.data.buyer_profiles.map((b) => (
                      <div key={b.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-brand-border bg-brand-elevated/40 p-3 text-xs text-slate-300">
                        <div>
                          <div className="font-semibold text-slate-100">
                            {b.display_name} ({b.user_ref})
                          </div>
                          <div>
                            Status: <strong className="text-slate-200">{b.approval_status}</strong> · Exposure ₹{b.daily_exposure_inr}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={async () => {
                            await apiFetch('/v1/ops/risk', {
                              method: 'POST',
                              body: JSON.stringify({
                                action: 'REVIEW_BUYER',
                                user_id: b.user_id,
                                decision: b.approval_status === 'APPROVED' ? 'SUSPENDED' : 'APPROVED',
                                reason: 'Buyer permission review',
                              }),
                            });
                            void riskQuery.refetch();
                          }}
                          className="min-h-[44px] rounded-xl border border-brand-border bg-brand-surface px-3 font-medium text-slate-200 hover:bg-brand-elevated"
                        >
                          {b.approval_status === 'APPROVED' ? 'Suspend Buyer' : 'Approve Buyer'}
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* TREASURY */}
          {tab === 'treasury' && treasuryQuery.data && (
            <div className="space-y-6">
              <div className="space-y-4 rounded-2xl border border-brand-border bg-brand-surface p-5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <h2 className="text-lg font-semibold text-slate-100">Custody vs Internal Ledger Reconciliation</h2>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={async () => {
                        await apiFetch('/v1/ops/treasury/reconcile', { method: 'POST' });
                        setNotice('Manual reconciliation snapshot recorded.');
                        void treasuryQuery.refetch();
                      }}
                      className="min-h-[44px] rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 text-xs font-semibold text-emerald-300"
                    >
                      Run Snapshot
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        await apiFetch('/v1/ops/treasury', {
                          method: 'POST',
                          body: JSON.stringify({
                            action: 'PAUSE_WITHDRAWALS',
                            paused: !Boolean(treasuryQuery.data?.reconciliation.withdrawals_paused),
                            reason: 'Treasury circuit breaker',
                          }),
                        });
                        void treasuryQuery.refetch();
                      }}
                      className="min-h-[44px] rounded-xl bg-amber-500 px-4 text-sm font-semibold text-slate-950 transition hover:bg-amber-400"
                    >
                      {treasuryQuery.data.reconciliation.withdrawals_paused ? 'Resume Withdrawals' : 'Pause Withdrawals'}
                    </button>
                  </div>
                </div>
                <div className="grid gap-3 sm:grid-cols-4">
                  {[
                    { label: 'Custody Held Total', val: `${String(treasuryQuery.data.reconciliation.custody_held_total)} USDT` },
                    { label: 'Internal Ledger Total', val: `${String(treasuryQuery.data.reconciliation.internal_total)} USDT` },
                    { label: 'Discrepancy Diff', val: `${String(treasuryQuery.data.reconciliation.difference)} USDT` },
                    {
                      label: 'Unbalanced Journals',
                      val: String(treasuryQuery.data.reconciliation.unbalanced_journals_count),
                    },
                  ].map((item) => (
                    <div key={item.label} className="rounded-xl border border-brand-border bg-brand-elevated/60 p-3">
                      <div className="text-xs font-medium text-brand-muted">{item.label}</div>
                      <div className="mt-1 font-mono text-base font-semibold text-slate-100 tabular-nums">
                        {item.val}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="grid gap-6 lg:grid-cols-2">
                <div className="space-y-3 rounded-2xl border border-brand-border bg-brand-surface p-5">
                  <h3 className="font-semibold text-slate-100">Withdrawal Backlog</h3>
                  {treasuryQuery.data.withdrawal_backlog.length === 0 ? (
                    <div className="text-sm text-brand-muted">No pending or in-flight withdrawals.</div>
                  ) : (
                    treasuryQuery.data.withdrawal_backlog.map((w) => (
                      <div key={w.id} className="rounded-xl border border-brand-border bg-brand-elevated/40 p-3 text-xs text-slate-300">
                        <div className="flex justify-between font-mono font-semibold text-slate-100">
                          <span>{w.public_ref} ({w.user_ref})</span>
                          <span>{w.status}</span>
                        </div>
                        <div className="mt-1 tabular-nums">
                          Requested: {w.requested_amount} USDT · Net: {w.net_received} USDT · Ref: {w.partner_ref ?? 'queued'}
                        </div>
                      </div>
                    ))
                  )}
                </div>

                <div className="space-y-3 rounded-2xl border border-brand-border bg-brand-surface p-5">
                  <h3 className="font-semibold text-slate-100">Custody &amp; Reconciliation Exceptions</h3>
                  {treasuryQuery.data.exceptions.length === 0 ? (
                    <div className="text-sm text-brand-muted">No open treasury exceptions.</div>
                  ) : (
                    treasuryQuery.data.exceptions.map((ex) => (
                      <div key={ex.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-brand-border bg-brand-elevated/40 p-3 text-xs">
                        <div>
                          <div className="font-mono font-semibold text-slate-100">
                            {ex.reference} · {ex.kind} ({ex.amount} USDT)
                          </div>
                          <div className="text-brand-muted">{ex.notes}</div>
                        </div>
                        {ex.status !== 'RESOLVED' ? (
                          <button
                            type="button"
                            onClick={async () => {
                              await apiFetch('/v1/ops/treasury', {
                                method: 'POST',
                                body: JSON.stringify({
                                  action: 'RESOLVE_EXCEPTION',
                                  exception_id: ex.id,
                                  notes: 'Investigated and reconciled by Treasury',
                                }),
                              });
                              void treasuryQuery.refetch();
                            }}
                            className="min-h-[44px] rounded-xl bg-emerald-500 px-3 font-semibold text-slate-950"
                          >
                            Mark Resolved
                          </button>
                        ) : (
                          <span className="rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 font-semibold text-emerald-300">
                            RESOLVED
                          </span>
                        )}
                      </div>
                    ))
                  )}
                </div>
              </div>

              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  await apiFetch('/v1/ops/treasury', {
                    method: 'POST',
                    body: JSON.stringify({
                      action: 'APPROVED_JOURNAL_CORRECTION',
                      user_ref: adjUserRef,
                      signed_usdt: adjAmount,
                      reason: adjReason,
                    }),
                  });
                  setAdjUserRef('');
                  setAdjAmount('');
                  setAdjReason('');
                  setNotice('Approved compensating journal entry posted.');
                  void treasuryQuery.refetch();
                }}
                className="space-y-3 rounded-2xl border border-brand-border bg-brand-surface p-5"
              >
                <h3 className="font-semibold text-slate-100">Post Approved Compensating Journal Entry</h3>
                <div className="grid gap-3 sm:grid-cols-4">
                  <input
                    type="text"
                    placeholder="User Ref (USR-...)"
                    value={adjUserRef}
                    onChange={(e) => setAdjUserRef(e.target.value)}
                    required
                    className="min-h-[44px] rounded-xl border border-brand-border bg-brand-elevated px-3 text-sm text-slate-100 placeholder-slate-500"
                  />
                  <input
                    type="text"
                    placeholder="Signed USDT (e.g. 5.00 or -5.00)"
                    value={adjAmount}
                    onChange={(e) => setAdjAmount(e.target.value)}
                    required
                    className="min-h-[44px] rounded-xl border border-brand-border bg-brand-elevated px-3 font-mono text-sm text-slate-100 placeholder-slate-500"
                  />
                  <input
                    type="text"
                    placeholder="Approval reason"
                    value={adjReason}
                    onChange={(e) => setAdjReason(e.target.value)}
                    required
                    minLength={6}
                    className="min-h-[44px] rounded-xl border border-brand-border bg-brand-elevated px-3 text-sm text-slate-100 placeholder-slate-500"
                  />
                  <button
                    type="submit"
                    className="min-h-[44px] rounded-xl bg-emerald-500 px-4 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400"
                  >
                    Post Balanced Journal
                  </button>
                </div>
              </form>
            </div>
          )}

          {/* ADMIN & CONFIG */}
          {tab === 'admin' && adminQuery.data && (
            <div className="space-y-6">
              <div className="space-y-5 rounded-2xl border border-brand-border bg-brand-surface p-6">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-lg font-semibold text-slate-100">
                    Versioned Configuration (Active v{adminQuery.data.active_config.version})
                  </h2>
                  <span className="rounded-full border border-emerald-500/25 bg-emerald-500/10 px-3 py-1 font-mono text-xs font-semibold text-emerald-300">
                    Network: {adminQuery.data.active_config.enabled_network}
                  </span>
                </div>

                <div className="grid gap-4 sm:grid-cols-3 lg:grid-cols-6">
                  <div>
                    <label className="block text-xs font-medium text-brand-muted">Seller Fee (bps)</label>
                    <input type="number" value={feeBps} onChange={(e) => setFeeBps(e.target.value)} className="mt-1 min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-3 font-mono text-sm text-slate-100" />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-brand-muted">Withholding (bps)</label>
                    <input type="number" value={withholdBps} onChange={(e) => setWithholdBps(e.target.value)} className="mt-1 min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-3 font-mono text-sm text-slate-100" />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-brand-muted">Withdraw Fee (USDT)</label>
                    <input type="text" value={wdFeeUsdt} onChange={(e) => setWdFeeUsdt(e.target.value)} className="mt-1 min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-3 font-mono text-sm text-slate-100" />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-brand-muted">Min Deposit (USDT)</label>
                    <input type="text" value={minDepUsdt} onChange={(e) => setMinDepUsdt(e.target.value)} className="mt-1 min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-3 font-mono text-sm text-slate-100" />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-brand-muted">Confirmations</label>
                    <input type="number" value={reqConf} onChange={(e) => setReqConf(e.target.value)} className="mt-1 min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-3 font-mono text-sm text-slate-100" />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-brand-muted">Scheduled Effective (UTC)</label>
                    <input type="datetime-local" value={effectiveAtInput} onChange={(e) => setEffectiveAtInput(e.target.value)} className="mt-1 min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-2 text-xs text-slate-100" />
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-4 text-slate-200">
                  <span className="text-xs font-semibold uppercase text-brand-muted">Permitted Rails:</span>
                  {(['UPI', 'IMPS', 'NEFT', 'RTGS'] as const).map((m) => (
                    <label key={m} className="inline-flex min-h-[44px] items-center gap-1.5 text-sm font-medium">
                      <input
                        type="checkbox"
                        checked={enabledMethods.includes(m)}
                        onChange={(e) =>
                          setEnabledMethods((prev) =>
                            e.target.checked ? [...new Set([...prev, m])] : prev.filter((x) => x !== m)
                          )
                        }
                        className="h-5 w-5 accent-emerald-500"
                      />
                      {m}
                    </label>
                  ))}
                  <label className="inline-flex min-h-[44px] items-center gap-2 text-sm font-medium text-amber-300">
                    <input type="checkbox" checked={pauseTrading} onChange={(e) => setPauseTrading(e.target.checked)} className="h-5 w-5 accent-amber-500" />
                    Pause New Orders
                  </label>
                  <label className="inline-flex min-h-[44px] items-center gap-2 text-sm font-medium text-rose-300">
                    <input type="checkbox" checked={pauseWithdrawals} onChange={(e) => setPauseWithdrawals(e.target.checked)} className="h-5 w-5 accent-rose-500" />
                    Pause Withdrawals
                  </label>
                </div>

                {/* Impact Preview */}
                <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/10 p-4 text-xs">
                  <div className="font-semibold text-slate-100">
                    Impact Preview (Sample 100.00 USDT @ ₹90.00 Quote)
                  </div>
                  <div className="mt-1 flex flex-wrap gap-4 font-mono tabular-nums text-emerald-300">
                    <span>Seller Fee: {proposedFeeUsdt} USDT</span>
                    <span>Total Reserve: {(100 + Number(proposedFeeUsdt)).toFixed(2)} USDT</span>
                    <span>Withholding: ₹{proposedWithholdInr}</span>
                    <span>Expected Bank Credit: ₹{proposedNetInr}</span>
                  </div>
                </div>

                <div className="flex flex-wrap gap-3">
                  <input
                    type="text"
                    value={configReason}
                    onChange={(e) => setConfigReason(e.target.value)}
                    placeholder="Change reason"
                    className="min-h-[44px] flex-1 rounded-xl border border-brand-border bg-brand-elevated px-3 text-sm text-slate-100 placeholder-slate-500"
                  />
                  <button
                    type="button"
                    onClick={async () => {
                      await apiFetch('/v1/ops/admin', {
                        method: 'POST',
                        body: JSON.stringify({
                          action: 'PROPOSE_CONFIG',
                          seller_fee_bps: Number(feeBps),
                          withholding_bps: Number(withholdBps),
                          withdrawal_fee_usdt: wdFeeUsdt,
                          min_deposit_usdt: minDepUsdt,
                          required_confirmations: Number(reqConf),
                          enabled_payment_methods: enabledMethods,
                          trading_paused: pauseTrading,
                          withdrawals_paused: pauseWithdrawals,
                          sandbox_mode: adminQuery.data!.active_config.sandbox_mode,
                          live_trading_enabled: adminQuery.data!.active_config.live_trading_enabled,
                          tax_config_approved: adminQuery.data!.active_config.tax_config_approved,
                          effective_at: effectiveAtInput ? new Date(effectiveAtInput).toISOString() : undefined,
                          reason: configReason,
                        }),
                      });
                      setNotice('Config proposal created. Second independent admin approval required.');
                      void adminQuery.refetch();
                    }}
                    className="min-h-[44px] rounded-xl bg-emerald-500 px-5 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400"
                  >
                    Propose Config Version
                  </button>
                </div>

                <div className="space-y-2 border-t border-brand-border pt-4">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-brand-muted">
                    Config Version History
                  </h3>
                  {adminQuery.data.history.map((h) => (
                    <div key={h.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-brand-border bg-brand-elevated/40 p-3 text-xs text-slate-300">
                      <div>
                        <strong className="font-mono text-slate-100">v{h.version}</strong> · {h.status} · Fee {h.seller_fee_bps}bps · By {h.proposed_by}
                        {h.approved_by ? ` · Approved by ${h.approved_by}` : ''} · Effective {new Date(h.effective_at).toLocaleString('en-IN')}
                      </div>
                      {h.status === 'PENDING_APPROVAL' && (
                        <button
                          type="button"
                          onClick={async () => {
                            try {
                              await apiFetch('/v1/ops/admin', {
                                method: 'POST',
                                body: JSON.stringify({
                                  action: 'APPROVE_CONFIG',
                                  config_id: h.id,
                                  reason: 'Second admin verified impact preview',
                                }),
                              });
                              setNotice(`Approved config v${h.version}.`);
                              void adminQuery.refetch();
                            } catch (e) {
                              setActionErr(e instanceof Error ? e.message : 'Approval blocked');
                            }
                          }}
                          className="min-h-[44px] rounded-xl bg-emerald-500 px-3 font-semibold text-slate-950"
                        >
                          Approve Proposal
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>

              <div className="space-y-3 rounded-2xl border border-brand-border bg-brand-surface p-6">
                <h2 className="text-lg font-semibold text-slate-100">Independent Incident Switches (PRD Page 20)</h2>
                <div className="grid gap-3 sm:grid-cols-5">
                  {([
                    { key: 'onboarding', label: 'Onboarding', paused: Boolean(adminQuery.data.active_config.onboarding_paused) },
                    { key: 'trading', label: 'New Orders', paused: Boolean(adminQuery.data.active_config.trading_paused) },
                    { key: 'deposits', label: 'Deposits', paused: Boolean(adminQuery.data.active_config.deposits_paused) },
                    { key: 'releases', label: 'Releases', paused: Boolean(adminQuery.data.active_config.releases_paused) },
                    { key: 'withdrawals', label: 'Withdrawals', paused: Boolean(adminQuery.data.active_config.withdrawals_paused) },
                  ] as const).map((sw) => (
                    <button
                      key={sw.key}
                      type="button"
                      onClick={async () => {
                        await apiFetch('/v1/ops/admin', {
                          method: 'POST',
                          body: JSON.stringify({
                            action: 'SET_INCIDENT_SWITCH',
                            switch_name: sw.key,
                            paused: !sw.paused,
                            reason: `Incident toggle for ${sw.label}`,
                          }),
                        });
                        setNotice(`${sw.label} ${!sw.paused ? 'PAUSED' : 'RESUMED'}.`);
                        void adminQuery.refetch();
                        void overviewQuery.refetch();
                      }}
                      className={`min-h-[56px] rounded-xl border p-3 text-left text-xs font-semibold transition ${
                        sw.paused
                          ? 'border-rose-500/40 bg-rose-500/15 text-rose-200'
                          : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
                      }`}
                    >
                      <div>{sw.label}</div>
                      <div className="mt-0.5 font-mono text-[11px]">{sw.paused ? 'PAUSED' : 'ENABLED'}</div>
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-3 rounded-2xl border border-brand-border bg-brand-surface p-6">
                <h2 className="text-lg font-semibold text-slate-100">Launch Checklist Gates</h2>
                {adminQuery.data.active_config.launch_checklist.map((g) => (
                  <div key={g.key} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-brand-border bg-brand-elevated/40 p-3.5 text-sm">
                    <div>
                      <div className="font-medium text-slate-100">{g.title}</div>
                      <div className="text-xs text-brand-muted">
                        Signed: {String(g.signedOff)} {g.evidenceRef ? `· ${g.evidenceRef}` : ''}
                      </div>
                    </div>
                    {!g.signedOff ? (
                      <button
                        type="button"
                        onClick={async () => {
                          await apiFetch('/v1/ops/admin', {
                            method: 'POST',
                            body: JSON.stringify({
                              action: 'SIGN_LAUNCH_GATE',
                              gate_key: g.key,
                              owner_name: staff?.display_name ?? 'Admin',
                              evidence_ref: `DOC-${g.key.toUpperCase()}`,
                              signed_off: true,
                            }),
                          });
                          void adminQuery.refetch();
                        }}
                        className="min-h-[44px] rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 text-xs font-semibold text-emerald-300"
                      >
                        Sign Gate
                      </button>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-300">
                        <CheckCircle2 className="h-4 w-4" /> Signed
                      </span>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* REPORTS CSV */}
          {tab === 'reports' && (
            <div className="space-y-4 rounded-2xl border border-brand-border bg-brand-surface p-6">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-lg font-semibold text-slate-100">Formula-Safe CSV Reports</h2>
                  <p className="text-sm text-brand-muted">
                    Neutralizes leading spreadsheet formulas (`=`, `+`, `-`, `@`), requires explicit export role, and logs filters + row count.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setReportModalOpen(true)}
                  className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-emerald-500 px-5 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400"
                >
                  <Download className="h-4 w-4" />
                  Open Filtered CSV Export
                </button>
              </div>
            </div>
          )}
        </main>

        <AppFooter variant="ops" />
      </div>

      {/* Filtered CSV Export Modal */}
      {reportModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-labelledby="csv-modal-title"
        >
          <div className="w-full max-w-lg space-y-4 rounded-2xl border border-brand-border bg-brand-surface p-6 shadow-elevated">
            <div className="flex items-center justify-between">
              <h2 id="csv-modal-title" className="text-lg font-semibold text-slate-100">
                Export Filtered CSV Report
              </h2>
              <button
                type="button"
                onClick={() => setReportModalOpen(false)}
                className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl text-brand-muted hover:bg-brand-elevated hover:text-slate-100"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="sm:col-span-2">
                <label className="block text-xs font-medium text-brand-muted">Dataset</label>
                <select
                  value={reportDataset}
                  onChange={(e) => {
                    setReportDataset(e.target.value as typeof reportDataset);
                    setReportPreview(null);
                  }}
                  className="mt-1 min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-3 text-sm text-slate-100"
                >
                  <option value="orders">Orders</option>
                  <option value="fees">Platform Fees</option>
                  <option value="withholding">Withholding Deductions</option>
                  <option value="disputes">Disputes</option>
                  <option value="reconciliation">Reconciliation Exceptions</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-brand-muted">From Date</label>
                <input type="date" value={reportFrom} onChange={(e) => setReportFrom(e.target.value)} className="mt-1 min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-3 text-sm text-slate-100" />
              </div>
              <div>
                <label className="block text-xs font-medium text-brand-muted">To Date</label>
                <input type="date" value={reportTo} onChange={(e) => setReportTo(e.target.value)} className="mt-1 min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-3 text-sm text-slate-100" />
              </div>
              <div className="sm:col-span-2">
                <label className="block text-xs font-medium text-brand-muted">Status Filter (optional)</label>
                <input
                  type="text"
                  placeholder="e.g. COMPLETED, DISPUTED, OPEN"
                  value={reportStatus}
                  onChange={(e) => setReportStatus(e.target.value)}
                  className="mt-1 min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-3 text-sm text-slate-100 placeholder-slate-500"
                />
              </div>
            </div>

            <button
              type="button"
              onClick={async () => {
                try {
                  const qs = new URLSearchParams({ dataset: reportDataset });
                  if (reportFrom) qs.set('from', reportFrom);
                  if (reportTo) qs.set('to', reportTo);
                  if (reportStatus.trim()) qs.set('status', reportStatus.trim());
                  const res = await apiFetch<{
                    dataset: string;
                    preview_count: number;
                    download_url: string;
                    expires_at: string;
                  }>(`/v1/ops/reports?${qs.toString()}`);
                  setReportPreview(res);
                } catch (e) {
                  setActionErr(e instanceof Error ? e.message : 'Export forbidden');
                }
              }}
              className="min-h-[44px] w-full rounded-xl bg-emerald-500 px-4 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400"
            >
              Generate Signed Expiring CSV Link
            </button>

            {reportPreview && (
              <div className="space-y-3 rounded-xl border border-emerald-500/25 bg-emerald-500/10 p-4 text-sm">
                <div className="text-slate-100">
                  Dataset: <strong>{reportPreview.dataset}</strong> · Rows:{' '}
                  <strong className="font-mono tabular-nums">{reportPreview.preview_count}</strong>
                </div>
                <div className="text-xs text-brand-muted">
                  Link expires: {new Date(reportPreview.expires_at).toLocaleTimeString('en-IN')}
                </div>
                <button
                  type="button"
                  onClick={() => void apiDownload(reportPreview.download_url, `veltro-${reportPreview.dataset}.csv`)}
                  className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-4 text-sm font-semibold text-slate-950"
                >
                  <Download className="h-4 w-4" />
                  Download CSV ({reportPreview.preview_count} rows)
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
