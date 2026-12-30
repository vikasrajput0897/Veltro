'use client';

import React, { Suspense, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowUpRight,
  Check,
  Copy,
  Download,
  FileSpreadsheet,
  ShieldCheck,
} from 'lucide-react';
import { MemberShell, useMemberProfile } from '@/components/MemberShell';
import { ChallengeModal } from '@/components/ChallengeModal';
import { PaginationBar, type PaginationMeta } from '@/components/PaginationBar';
import { apiDownload, apiFetch, newIdempotencyKey, useOnlineStatus } from '@/lib/api-client';

interface WalletPayload {
  network: string;
  withdrawal_fee: string;
  min_withdrawal?: string;
  max_withdrawal?: string;
  daily_withdrawal_limit?: string;
  min_deposit: string;
  withdrawal_hold_until: string | null;
  balances: { available: string; reserved: string; pending_deposits: string };
  statement: Array<{
    id: string;
    type: string;
    bucket: 'AVAILABLE' | 'RESERVED' | 'PENDING_DEPOSIT';
    signed_amount: string;
    asset: string;
    status: string;
    internal_ref: string;
    description: string;
    order_id: string | null;
    public_order_id: string | null;
    tx_hash: string | null;
    withdrawal_ref: string | null;
    time: string;
    time_utc: string | null;
    time_ist: string | null;
  }>;
  deposits: Array<{
    id: string;
    tx_hash: string;
    amount: string;
    confirmations: number;
    required_confirmations: number;
    status: string;
    exception_ref: string | null;
    created_utc: string | null;
    created_ist: string | null;
  }>;
  withdrawals: Array<{
    id: string;
    public_ref: string;
    to_address: string;
    requested_amount: string;
    fee: string;
    net_received: string;
    status: string;
    tx_hash: string | null;
    created_utc: string | null;
    created_ist: string | null;
  }>;
  pagination?: {
    statement: PaginationMeta;
    deposits: PaginationMeta;
    withdrawals: PaginationMeta;
  };
}

interface DepositAddrPayload {
  network: string;
  tron_network?: string;
  deposit_mode?: string;
  token_contract: string;
  minimum_deposit: string;
  required_confirmations: number;
  network_acknowledged: boolean;
  address: string | null;
  qr_data_url: string | null;
}

function WalletContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();
  const tab = (searchParams.get('tab') ?? 'statement') as 'statement' | 'deposit' | 'withdraw';
  const bucketFilter = (searchParams.get('bucket') ?? 'ALL').toUpperCase() as
    | 'ALL'
    | 'AVAILABLE'
    | 'RESERVED'
    | 'PENDING_DEPOSIT';
  const page = Math.max(1, Number(searchParams.get('page') ?? 1) || 1);

  const { data: meData, error: meError, reload: reloadMe } = useMemberProfile({
    redirectToLoginOn401: true,
  });
  const online = useOnlineStatus();
  const staleOrOffline = !online || Boolean(meError);

  const [networkAckChecked, setNetworkAckChecked] = useState(false);
  const [copiedAddr, setCopiedAddr] = useState(false);
  const [txHashInput, setTxHashInput] = useState('');
  const [verifyNotice, setVerifyNotice] = useState<string | null>(null);
  const [verifyErr, setVerifyErr] = useState<string | null>(null);
  const [simAmt, setSimAmt] = useState('100.00');
  const [simMode, setSimMode] = useState<'CONFIRMED' | 'PENDING' | 'WRONG_ASSET' | 'REORG'>('CONFIRMED');
  const [simNotice, setSimNotice] = useState<string | null>(null);
  const [wdAddress, setWdAddress] = useState('');
  const [wdUnits, setWdUnits] = useState('25.00');
  const [wdChallengeOpen, setWdChallengeOpen] = useState(false);
  const [wdIdemKey, setWdIdemKey] = useState(() => newIdempotencyKey('wdr'));
  const [wdStatus, setWdStatus] = useState<string | null>(null);

  function setWalletView(nextTab: string, nextBucket = bucketFilter, nextPage = 1) {
    const qs = new URLSearchParams();
    qs.set('tab', nextTab);
    if (nextBucket !== 'ALL') qs.set('bucket', nextBucket);
    if (nextPage > 1) qs.set('page', String(nextPage));
    router.replace(`/wallet?${qs.toString()}`);
  }

  const walletQuery = useQuery({
    queryKey: ['wallet', bucketFilter, page],
    queryFn: () => apiFetch<WalletPayload>(`/v1/wallet?bucket=${bucketFilter}&page=${page}&limit=15`),
    placeholderData: (prev) => prev,
  });

  const depositAddrQuery = useQuery({
    queryKey: ['wallet', 'deposit-address'],
    queryFn: () => apiFetch<DepositAddrPayload>('/v1/wallet/deposit-address'),
  });

  const ackMutation = useMutation({
    mutationFn: () => apiFetch<DepositAddrPayload>('/v1/wallet/deposit-address', { method: 'POST' }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['wallet'] }),
  });

  const verifyDepMutation = useMutation({
    mutationFn: () =>
      apiFetch<{ status: string; amount_usdt: string; confirmations: number; required_confirmations: number; network: string }>(
        '/v1/wallet/verify-deposit',
        {
          method: 'POST',
          body: JSON.stringify({ tx_hash: txHashInput.trim() }),
        }
      ),
    onSuccess: (res) => {
      setVerifyErr(null);
      setVerifyNotice(
        res.status === 'CONFIRMED'
          ? `Verified! ${res.amount_usdt} USDT (${res.confirmations}/${res.required_confirmations} conf on ${res.network}) credited to your wallet.`
          : `Found on ${res.network}! ${res.amount_usdt} USDT pending (${res.confirmations}/${res.required_confirmations} confirmations).`
      );
      setTxHashInput('');
      void queryClient.invalidateQueries({ queryKey: ['wallet'] });
      reloadMe();
    },
    onError: (e) => {
      setVerifyNotice(null);
      setVerifyErr(e instanceof Error ? e.message : 'Verification failed');
    },
  });

  const simDepMutation = useMutation({
    mutationFn: () =>
      apiFetch<{ status: string; supportRef?: string }>('/v1/wallet/simulate-deposit', {
        method: 'POST',
        idempotencyKey: newIdempotencyKey('dep'),
        body: JSON.stringify({ amount_usdt: simAmt, mode: simMode }),
      }),
    onSuccess: (res) => {
      setSimNotice(`Deposit processed: ${res.status}${res.supportRef ? ` (Support Ref: ${res.supportRef})` : ''}`);
      void queryClient.invalidateQueries({ queryKey: ['wallet'] });
      reloadMe();
    },
    onError: (e) => setSimNotice(e instanceof Error ? e.message : 'Simulation failed'),
  });

  const withdrawMutation = useMutation({
    mutationFn: (challengeId: string) =>
      apiFetch<{ public_ref: string; status: string; tx_hash: string | null }>('/v1/withdrawals', {
        method: 'POST',
        idempotencyKey: wdIdemKey,
        body: JSON.stringify({
          address: wdAddress.trim(),
          network: walletQuery.data?.network ?? 'TRON_TRC20',
          units: wdUnits.trim(),
          challenge_id: challengeId,
        }),
      }),
    onSuccess: (res) => {
      setWdIdemKey(newIdempotencyKey('wdr'));
      setWdStatus(`Withdrawal ${res.public_ref} (${res.status}) · Tx: ${res.tx_hash ?? 'queued'}`);
      void queryClient.invalidateQueries({ queryKey: ['wallet'] });
      reloadMe();
    },
    onError: (e) => setWdStatus(e instanceof Error ? e.message : 'Withdrawal failed'),
  });

  const wallet = walletQuery.data;
  const depInfo = depositAddrQuery.data;
  const feeNum = Number(wallet?.withdrawal_fee ?? '1');
  const netRecv = Math.max(0, Number(wdUnits || '0') - feeNum).toFixed(2);
  const holdActive =
    wallet?.withdrawal_hold_until && new Date(wallet.withdrawal_hold_until) > new Date();

  async function handleCopyAddress(addr: string) {
    try {
      await navigator.clipboard.writeText(addr);
      setCopiedAddr(true);
      setTimeout(() => setCopiedAddr(false), 2000);
    } catch {
      // ignore clipboard permissions error
    }
  }

  return (
    <MemberShell meData={meData} meError={meError} onRetryMe={reloadMe}>
      <div className="space-y-6">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-50">Wallet &amp; Ledger</h1>
          <p className="mt-0.5 text-sm text-brand-muted">
            TRON (TRC-20) custody wallet. Available, reserved, and pending deposits are strictly separated.
          </p>
        </div>

        {walletQuery.error ? (
          <div className="space-y-3 rounded-2xl border border-rose-500/30 bg-rose-500/10 p-5 text-rose-300">
            <div className="font-medium">
              Failed to load wallet ({walletQuery.error.message}). Zero is never substituted.
            </div>
            <button
              type="button"
              onClick={() => void walletQuery.refetch()}
              className="min-h-[44px] rounded-xl bg-rose-500 px-4 text-sm font-semibold text-slate-950"
            >
              Retry
            </button>
          </div>
        ) : !wallet ? (
          <div className="h-28 animate-pulse rounded-2xl bg-brand-surface" />
        ) : (
          <div className="grid gap-4 sm:grid-cols-3">
            <button
              type="button"
              onClick={() => setWalletView('statement', 'AVAILABLE')}
              className={`rounded-2xl border border-t-2 border-t-emerald-400 bg-brand-surface p-5 text-left transition ${
                bucketFilter === 'AVAILABLE' ? 'border-emerald-500/40 bg-brand-elevated' : 'border-brand-border hover:border-[#2A3548]'
              }`}
            >
              <div className="text-xs font-semibold uppercase tracking-wider text-emerald-300">
                Available USDT
              </div>
              <div className="mt-1.5 font-mono text-2xl font-semibold text-slate-50 tabular-nums">
                {wallet.balances.available} USDT
              </div>
            </button>
            <button
              type="button"
              onClick={() => setWalletView('statement', 'RESERVED')}
              className={`rounded-2xl border border-t-2 border-t-amber-400 bg-brand-surface p-5 text-left transition ${
                bucketFilter === 'RESERVED' ? 'border-amber-500/40 bg-brand-elevated' : 'border-brand-border hover:border-[#2A3548]'
              }`}
            >
              <div className="text-xs font-semibold uppercase tracking-wider text-amber-300">
                Reserved USDT
              </div>
              <div className="mt-1.5 font-mono text-2xl font-semibold text-slate-50 tabular-nums">
                {wallet.balances.reserved} USDT
              </div>
            </button>
            <button
              type="button"
              onClick={() => setWalletView('statement', 'PENDING_DEPOSIT')}
              className={`rounded-2xl border border-t-2 border-t-slate-400 bg-brand-surface p-5 text-left transition ${
                bucketFilter === 'PENDING_DEPOSIT' ? 'border-slate-500 bg-brand-elevated' : 'border-brand-border hover:border-[#2A3548]'
              }`}
            >
              <div className="text-xs font-semibold uppercase tracking-wider text-brand-muted">
                Pending Deposits
              </div>
              <div className="mt-1.5 font-mono text-2xl font-semibold text-slate-50 tabular-nums">
                {wallet.balances.pending_deposits} USDT
              </div>
            </button>
          </div>
        )}

        <div className="grid grid-cols-3 gap-1.5 rounded-2xl border border-brand-border bg-brand-surface p-1.5">
          <button
            type="button"
            onClick={() => setWalletView('deposit')}
            className={`flex min-h-[44px] items-center justify-center gap-2 rounded-xl text-sm font-medium transition ${
              tab === 'deposit'
                ? 'bg-brand-elevated text-emerald-300 ring-1 ring-emerald-500/30'
                : 'text-brand-muted hover:text-slate-200'
            }`}
          >
            <ArrowDownLeft className="h-4 w-4" />
            Deposit
          </button>
          <button
            type="button"
            onClick={() => setWalletView('withdraw')}
            className={`flex min-h-[44px] items-center justify-center gap-2 rounded-xl text-sm font-medium transition ${
              tab === 'withdraw'
                ? 'bg-brand-elevated text-emerald-300 ring-1 ring-emerald-500/30'
                : 'text-brand-muted hover:text-slate-200'
            }`}
          >
            <ArrowUpRight className="h-4 w-4" />
            Withdraw
          </button>
          <button
            type="button"
            onClick={() => setWalletView('statement')}
            className={`flex min-h-[44px] items-center justify-center gap-2 rounded-xl text-sm font-medium transition ${
              tab === 'statement'
                ? 'bg-brand-elevated text-emerald-300 ring-1 ring-emerald-500/30'
                : 'text-brand-muted hover:text-slate-200'
            }`}
          >
            <FileSpreadsheet className="h-4 w-4" />
            Statement
          </button>
        </div>

        {tab === 'deposit' && depInfo && (
          <section className="space-y-5 rounded-2xl border border-brand-border bg-brand-surface p-6">
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-brand-border pb-4">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-lg font-semibold text-slate-100">Deposit USDT</h2>
                  <span className="rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-0.5 font-mono text-xs font-semibold text-emerald-300">
                    {depInfo.network} ONLY
                  </span>
                </div>
                <p className="break-all font-mono text-xs text-brand-muted">
                  Token Contract: {depInfo.token_contract}
                </p>
              </div>
              <div className="text-right text-xs font-medium text-brand-muted tabular-nums">
                <div>Min deposit: <strong className="text-slate-100">{depInfo.minimum_deposit} USDT</strong></div>
                <div>Finality: <strong className="text-slate-100">{depInfo.required_confirmations} confirmations</strong></div>
              </div>
            </div>

            {!depInfo.network_acknowledged ? (
              <div className="space-y-4 rounded-xl border border-amber-500/25 bg-amber-500/10 p-4">
                <div className="font-semibold text-amber-200">Mandatory Network Acknowledgement</div>
                <label className="flex min-h-[44px] items-start gap-2.5 text-sm text-amber-100/90">
                  <input
                    type="checkbox"
                    checked={networkAckChecked}
                    onChange={(e) => setNetworkAckChecked(e.target.checked)}
                    className="mt-1 h-5 w-5 rounded border-amber-500/40 bg-brand-elevated accent-emerald-500"
                  />
                  <span>
                    I understand only <strong>USDT on {depInfo.network}</strong> (contract{' '}
                    <code className="font-mono text-xs text-amber-200">{depInfo.token_contract}</code>) is supported. Wrong assets cannot be auto-credited.
                  </span>
                </label>
                <button
                  type="button"
                  disabled={!networkAckChecked || ackMutation.isPending || staleOrOffline}
                  onClick={() => ackMutation.mutate()}
                  className="min-h-[44px] rounded-xl bg-emerald-500 px-5 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400 disabled:opacity-50"
                >
                  Reveal Deposit Address &amp; QR
                </button>
              </div>
            ) : (
              <div className="grid gap-6 sm:grid-cols-12 sm:items-center">
                {depInfo.qr_data_url && (
                  <div className="flex justify-center rounded-xl border border-brand-border bg-white p-3 sm:col-span-4">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={depInfo.qr_data_url} alt="TRON deposit QR" className="h-44 w-44" />
                  </div>
                )}
                <div className="space-y-3 sm:col-span-8">
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-brand-border bg-brand-elevated p-3">
                    <span className="break-all font-mono text-sm font-semibold text-slate-100">
                      {depInfo.address}
                    </span>
                    {depInfo.address && (
                      <button
                        type="button"
                        onClick={() => void handleCopyAddress(depInfo.address!)}
                        className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-brand-border bg-brand-surface px-3 text-xs font-medium text-slate-200 hover:bg-[#1F2735]"
                      >
                        {copiedAddr ? <Check className="h-4 w-4 text-emerald-400" /> : <Copy className="h-4 w-4" />}
                        {copiedAddr ? 'Copied' : 'Copy Address'}
                      </button>
                    )}
                  </div>

                  <div className="space-y-2.5 rounded-xl border border-[#0ECB81]/30 bg-[#0ECB81]/[0.06] p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-semibold text-[#0ECB81]">
                      <span>Verify On-Chain Deposit (TronGrid · {depInfo.tron_network?.toUpperCase() ?? 'TRON'})</span>
                      <span className="font-mono text-[11px] text-[#848E9C]">Paste Tx Hash after sending</span>
                    </div>
                    <div className="flex flex-col gap-2 sm:flex-row">
                      <input
                        type="text"
                        value={txHashInput}
                        onChange={(e) => setTxHashInput(e.target.value)}
                        placeholder="64-character TRON transaction hash"
                        className="min-h-[42px] flex-1 rounded-lg border border-[#1E2329] bg-black px-3 font-mono text-xs text-white placeholder-[#5E6673]"
                      />
                      <button
                        type="button"
                        disabled={verifyDepMutation.isPending || !txHashInput.trim() || staleOrOffline}
                        onClick={() => verifyDepMutation.mutate()}
                        className="min-h-[42px] rounded-lg bg-[#0ECB81] px-4 text-xs font-bold text-black transition hover:bg-[#16D98F] disabled:opacity-50"
                      >
                        {verifyDepMutation.isPending ? 'Checking...' : 'Verify Deposit'}
                      </button>
                    </div>
                    {verifyNotice && <div className="text-xs font-semibold text-[#0ECB81]">{verifyNotice}</div>}
                    {verifyErr && <div className="text-xs font-medium text-rose-300">{verifyErr}</div>}
                  </div>

                  <div className="space-y-3 rounded-xl border border-emerald-500/20 bg-emerald-500/[0.06] p-4">
                    <div className="text-xs font-semibold uppercase tracking-wider text-emerald-300">
                      Sandbox Deposit Simulator
                    </div>
                    <div className="grid gap-2 sm:grid-cols-3">
                      <input
                        type="text"
                        value={simAmt}
                        onChange={(e) => setSimAmt(e.target.value)}
                        className="min-h-[44px] rounded-xl border border-brand-border bg-brand-elevated px-3 font-mono text-sm text-slate-100"
                      />
                      <select
                        value={simMode}
                        onChange={(e) => setSimMode(e.target.value as typeof simMode)}
                        className="min-h-[44px] rounded-xl border border-brand-border bg-brand-elevated px-2 text-sm text-slate-100"
                      >
                        <option value="CONFIRMED">Confirmed (19 conf)</option>
                        <option value="PENDING">Pending (3 conf)</option>
                        <option value="WRONG_ASSET">Wrong Asset</option>
                        <option value="REORG">Chain Reorg</option>
                      </select>
                      <button
                        type="button"
                        disabled={simDepMutation.isPending || staleOrOffline}
                        onClick={() => simDepMutation.mutate()}
                        className="min-h-[44px] rounded-xl bg-emerald-500 px-3 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400 disabled:opacity-50"
                      >
                        Simulate
                      </button>
                    </div>
                    {simNotice && <div className="text-xs font-medium text-slate-200">{simNotice}</div>}
                  </div>
                </div>
              </div>
            )}

            {wallet && wallet.deposits.length > 0 && (
              <div className="space-y-2 border-t border-brand-border pt-4">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-brand-muted">
                  Recent Deposits
                </h3>
                {wallet.deposits.map((d) => (
                  <div
                    key={d.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-brand-border bg-brand-elevated/60 p-3 text-xs"
                  >
                    <div>
                      <span className="font-mono font-semibold text-slate-100">{d.amount} USDT</span> ·{' '}
                      <span className="font-mono text-brand-muted">{d.tx_hash.slice(0, 14)}...</span> ·{' '}
                      <span className="tabular-nums text-slate-300">
                        {d.confirmations}/{d.required_confirmations} conf
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      {d.exception_ref && (
                        <span className="font-mono font-semibold text-rose-300">
                          Support Ref: {d.exception_ref}
                        </span>
                      )}
                      <span className="rounded-full border border-brand-border bg-brand-surface px-2.5 py-0.5 font-semibold text-slate-200">
                        {d.status}
                      </span>
                    </div>
                  </div>
                ))}
                <PaginationBar
                  pagination={wallet.pagination?.deposits}
                  onPageChange={(nextPage) => setWalletView('deposit', bucketFilter, nextPage)}
                  isFetching={walletQuery.isFetching}
                  itemLabel="deposits"
                />
              </div>
            )}
          </section>
        )}

        {tab === 'withdraw' && wallet && (
          <section className="space-y-4 rounded-2xl border border-brand-border bg-brand-surface p-6">
            <h2 className="text-lg font-semibold text-slate-100">Withdraw USDT ({wallet.network})</h2>
            <div className="flex flex-wrap gap-2 text-xs text-[#848E9C]">
              <span className="rounded-full border border-[#1E2329] bg-[#14181D] px-3 py-1">
                Min: <strong className="font-mono text-white">{wallet.min_withdrawal ?? '5.00'} USDT</strong>
              </span>
              <span className="rounded-full border border-[#1E2329] bg-[#14181D] px-3 py-1">
                Max / tx: <strong className="font-mono text-white">{wallet.max_withdrawal ?? '500.00'} USDT</strong>
              </span>
              <span className="rounded-full border border-[#1E2329] bg-[#14181D] px-3 py-1">
                24h limit: <strong className="font-mono text-white">{wallet.daily_withdrawal_limit ?? '1000.00'} USDT</strong>
              </span>
              <span className="rounded-full border border-[#0ECB81]/25 bg-[#0ECB81]/10 px-3 py-1 text-[#0ECB81]">
                Fee deducted: <strong className="font-mono">{wallet.withdrawal_fee} USDT</strong>
              </span>
            </div>
            {holdActive && (
              <div className="flex items-start gap-2.5 rounded-xl border border-amber-500/25 bg-amber-500/10 p-3.5 text-sm text-amber-200">
                <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
                <span>
                  Security withdrawal hold active until{' '}
                  <strong className="font-mono text-amber-100">{wallet.withdrawal_hold_until}</strong> following sensitive account changes.
                </span>
              </div>
            )}
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label htmlFor="wd-addr" className="block text-xs font-medium uppercase tracking-wider text-brand-muted">
                  Destination TRON (TRC-20) Address
                </label>
                <input
                  id="wd-addr"
                  type="text"
                  placeholder="T... (34-character TRON TRC-20 address)"
                  value={wdAddress}
                  onChange={(e) => setWdAddress(e.target.value)}
                  className="mt-1.5 min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-3 font-mono text-sm text-slate-100 placeholder-slate-500 focus:border-emerald-500"
                />
              </div>
              <div>
                <label htmlFor="wd-units" className="block text-xs font-medium uppercase tracking-wider text-brand-muted">
                  Quantity (USDT)
                </label>
                <input
                  id="wd-units"
                  type="text"
                  value={wdUnits}
                  onChange={(e) => setWdUnits(e.target.value)}
                  className="mt-1.5 min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-3 font-mono text-sm text-slate-100 tabular-nums focus:border-emerald-500"
                />
              </div>
            </div>
            <div className="grid gap-3 rounded-xl border border-brand-border bg-brand-elevated p-4 text-sm sm:grid-cols-3">
              <div>
                <span className="text-brand-muted">Fee:</span>{' '}
                <strong className="font-mono text-slate-100 tabular-nums">{wallet.withdrawal_fee} USDT</strong>
              </div>
              <div>
                <span className="text-brand-muted">Net Received:</span>{' '}
                <strong className="font-mono text-emerald-300 tabular-nums">{netRecv} USDT</strong>
              </div>
              <div>
                <span className="text-brand-muted">Total Debit:</span>{' '}
                <strong className="font-mono text-slate-100 tabular-nums">{wdUnits || '0'} USDT</strong>
              </div>
            </div>
            {wdStatus && (
              <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/10 p-3 text-sm font-medium text-emerald-200">
                {wdStatus}
              </div>
            )}
            <button
              type="button"
              disabled={staleOrOffline || withdrawMutation.isPending}
              onClick={() => setWdChallengeOpen(true)}
              className="inline-flex min-h-[48px] items-center gap-2 rounded-xl bg-emerald-500 px-6 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400 disabled:opacity-50"
            >
              <ShieldCheck className="h-4 w-4" />
              Authorize Withdrawal
            </button>

            {wallet.withdrawals.length > 0 && (
              <div className="space-y-2 border-t border-brand-border pt-4">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-brand-muted">
                  Recent Withdrawals
                </h3>
                {wallet.withdrawals.map((w) => (
                  <div
                    key={w.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-brand-border bg-brand-elevated/60 p-3 text-xs"
                  >
                    <div>
                      <strong className="font-mono text-slate-100">{w.public_ref}</strong> · {w.requested_amount} USDT (net {w.net_received})
                    </div>
                    <div className="flex items-center gap-2">
                      {w.tx_hash && <span className="font-mono text-brand-muted">{w.tx_hash.slice(0, 12)}...</span>}
                      <span className="rounded-full border border-brand-border bg-brand-surface px-2.5 py-0.5 font-semibold text-slate-200">
                        {w.status}
                      </span>
                    </div>
                  </div>
                ))}
                <PaginationBar
                  pagination={wallet.pagination?.withdrawals}
                  onPageChange={(nextPage) => setWalletView('withdraw', bucketFilter, nextPage)}
                  isFetching={walletQuery.isFetching}
                  itemLabel="withdrawals"
                />
              </div>
            )}
          </section>
        )}

        {tab === 'statement' && wallet && (
          <section className="space-y-4 rounded-2xl border border-brand-border bg-brand-surface p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-lg font-semibold text-slate-100">Ledger Statement</h2>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void apiDownload('/v1/wallet/export', 'veltro-wallet-ledger.csv')}
                  className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-brand-border bg-brand-elevated px-3 text-xs font-medium text-slate-200 hover:bg-[#1F2735]"
                >
                  <Download className="h-3.5 w-3.5 text-emerald-400" />
                  Export CSV
                </button>
                {(['ALL', 'AVAILABLE', 'RESERVED', 'PENDING_DEPOSIT'] as const).map((b) => (
                  <button
                    key={b}
                    type="button"
                    onClick={() => setWalletView('statement', b)}
                    className={`min-h-[44px] rounded-xl border px-3 text-xs font-medium transition ${
                      bucketFilter === b
                        ? 'border-emerald-500/30 bg-emerald-500/15 text-emerald-300'
                        : 'border-brand-border bg-brand-elevated text-brand-muted hover:text-slate-200'
                    }`}
                  >
                    {b === 'ALL' ? 'All Buckets' : b.replace('_', ' ')}
                  </button>
                ))}
              </div>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-brand-border text-xs uppercase text-brand-muted">
                  <tr>
                    <th className="py-2.5 pr-3 font-medium">Type / Bucket</th>
                    <th className="py-2.5 pr-3 font-medium">Amount</th>
                    <th className="py-2.5 pr-3 font-medium">Status</th>
                    <th className="py-2.5 pr-3 font-medium">Internal Ref</th>
                    <th className="py-2.5 pr-3 font-medium">Related</th>
                    <th className="py-2.5 font-medium">UTC / IST</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-brand-border">
                  {wallet.statement.map((row) => (
                    <tr key={row.id} className="transition hover:bg-brand-elevated/40">
                      <td className="py-3 pr-3">
                        <div className="font-medium text-slate-100">{row.type}</div>
                        <div className="text-[11px] font-medium text-brand-muted">{row.bucket}</div>
                      </td>
                      <td className="py-3 pr-3 font-mono font-semibold tabular-nums text-slate-100">
                        {row.signed_amount} {row.asset}
                      </td>
                      <td className="py-3 pr-3 text-xs font-medium">
                        <span className="rounded-full border border-brand-border bg-brand-elevated px-2.5 py-0.5 text-slate-200">
                          {row.status}
                        </span>
                      </td>
                      <td className="py-3 pr-3 font-mono text-xs text-brand-muted">{row.internal_ref}</td>
                      <td className="py-3 pr-3 text-xs">
                        {row.order_id ? (
                          <Link href={`/orders/${row.order_id}`} className="font-medium text-emerald-400 hover:underline">
                            {row.public_order_id}
                          </Link>
                        ) : row.tx_hash ? (
                          <span className="font-mono text-slate-200" title={row.tx_hash}>
                            Tx: {row.tx_hash.slice(0, 12)}...
                          </span>
                        ) : (
                          <span className="text-brand-muted">{row.description.slice(0, 36)}</span>
                        )}
                      </td>
                      <td className="py-3 font-mono text-[11px] text-brand-muted tabular-nums">
                        <div>{row.time_utc ?? row.time}</div>
                        <div>{row.time_ist ?? ''}</div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <PaginationBar
              pagination={wallet.pagination?.statement}
              onPageChange={(nextPage) => setWalletView('statement', bucketFilter, nextPage)}
              isFetching={walletQuery.isFetching}
              itemLabel="entries"
            />
          </section>
        )}
      </div>

      <ChallengeModal
        open={wdChallengeOpen}
        purpose="WITHDRAWAL"
        title="Authorize Withdrawal"
        description={`Verify to withdraw ${wdUnits} USDT to ${wdAddress}.`}
        onClose={() => setWdChallengeOpen(false)}
        onVerified={(cid) => {
          setWdChallengeOpen(false);
          withdrawMutation.mutate(cid);
        }}
      />
    </MemberShell>
  );
}

export default function WalletPage() {
  return (
    <Suspense fallback={<div className="p-8 text-center text-brand-muted">Loading wallet...</div>}>
      <WalletContent />
    </Suspense>
  );
}
