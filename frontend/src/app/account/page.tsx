'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  Bell,
  Building2,
  CheckCircle2,
  ExternalLink,
  Fingerprint,
  HelpCircle,
  Laptop,
  LogOut,
  Plus,
  QrCode,
  RefreshCw,
  ShieldCheck,
  User,
} from 'lucide-react';
import { formatKycStatusLabel, kycBadgeClass, MemberShell, useMemberProfile } from '@/components/MemberShell';
import { ChallengeModal } from '@/components/ChallengeModal';
import { apiFetch, setStoredToken } from '@/lib/api-client';

interface MyBid {
  id: string;
  bid_id: string;
  side?: 'BUY' | 'SELL';
  rate: string;
  total_usdt: string;
  remaining_usdt: string;
  payment_method_type: string;
  status: string;
  version: number;
}

interface KycHistoryPayload {
  kyc_status: string;
  kyc_provider: string;
  checks: Array<{
    id: string;
    provider: string;
    provider_ref: string;
    decision: string;
    verified_legal_name: string | null;
    reason_code: string | null;
    session_url: string | null;
    created_at: string;
    decided_at: string | null;
  }>;
}

export default function AccountPage() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { data: meData, error: meError, reload: reloadMe } = useMemberProfile({
    redirectToLoginOn401: true,
  });

  const [notice, setNotice] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const [kycRef, setKycRef] = useState<string | null>(null);
  const [kycProvider, setKycProvider] = useState<string>('SANDBOX_KYC');
  const [kycSessionUrl, setKycSessionUrl] = useState<string | null>(null);

  const [rpdType, setRpdType] = useState<'UPI' | 'IMPS' | 'NEFT'>('UPI');
  const [rpdName, setRpdName] = useState('');
  const [rpdSession, setRpdSession] = useState<{
    verification_id: string;
    provider: string;
    status: string;
    qr_data_url: string | null;
    upi_intent_url: string | null;
    penny_drop_url: string | null;
    expires_at: string;
  } | null>(null);

  const [methodType, setMethodType] = useState<'UPI' | 'IMPS' | 'NEFT' | 'RTGS'>('UPI');
  const [beneficiaryName, setBeneficiaryName] = useState('');
  const [upiId, setUpiId] = useState('');
  const [accountNumber, setAccountNumber] = useState('');
  const [ifscCode, setIfscCode] = useState('');
  const [replaceMethodId, setReplaceMethodId] = useState<string | null>(null);
  const [bankChallengeOpen, setBankChallengeOpen] = useState(false);
  const [totpCode, setTotpCode] = useState('');
  const [aliasInput, setAliasInput] = useState('');

  const kycQuery = useQuery({
    queryKey: ['member', 'kyc'],
    queryFn: () => apiFetch<KycHistoryPayload>('/v1/kyc'),
    enabled: Boolean(meData),
  });

  const myBidsQuery = useQuery({
    queryKey: ['market', 'my-bids'],
    queryFn: () => apiFetch<{ bids: MyBid[] }>('/v1/bids?asset=USDT&fiat=INR&side=buy&mine=true'),
    enabled: Boolean(meData),
  });

  const securityQuery = useQuery({
    queryKey: ['member', 'security'],
    queryFn: () =>
      apiFetch<{
        totp_enabled: boolean;
        passkey_registered: boolean;
        secret: string | null;
        qr_data_url: string | null;
      }>('/v1/auth/security'),
    enabled: Boolean(meData),
  });

  const startKycMutation = useMutation({
    mutationFn: () =>
      apiFetch<{ provider_ref: string; provider: string; session_url: string | null }>(
        '/v1/kyc/session',
        { method: 'POST', body: '{}' }
      ),
    onSuccess: (res) => {
      setKycRef(res.provider_ref);
      setKycProvider(res.provider);
      setKycSessionUrl(res.session_url);
      void kycQuery.refetch();
      reloadMe();
    },
    onError: (e) => setErrMsg(e instanceof Error ? e.message : 'KYC start failed'),
  });

  const initRpdMutation = useMutation({
    mutationFn: () =>
      apiFetch<{
        verification_id: string;
        provider: string;
        status: string;
        qr_data_url: string | null;
        upi_intent_url: string | null;
        penny_drop_url: string | null;
        expires_at: string;
      }>('/v1/payment-methods/verify-init', {
        method: 'POST',
        body: JSON.stringify({
          method_type: rpdType,
          beneficiary_name: rpdName.trim() || undefined,
        }),
      }),
    onSuccess: (res) => {
      setErrMsg(null);
      setRpdSession(res);
    },
    onError: (e) => setErrMsg(e instanceof Error ? e.message : 'Reverse Penny Drop init failed'),
  });

  const simRpdMutation = useMutation({
    mutationFn: (verificationId: string) =>
      apiFetch<{ status: string; name_match_score?: number }>('/v1/mock/bank-verify', {
        method: 'POST',
        body: JSON.stringify({
          verification_id: verificationId,
          registered_name: rpdName.trim() || meData?.user.display_name,
          outcome: 'VERIFIED',
        }),
      }),
    onSuccess: (res) => {
      setNotice(
        `Reverse Penny Drop completed (${res.status}${res.name_match_score !== undefined ? ` · Name match ${res.name_match_score}%` : ''}).`
      );
      setRpdSession(null);
      setRpdName('');
      reloadMe();
    },
    onError: (e) => setErrMsg(e instanceof Error ? e.message : 'Bank verification mock failed'),
  });

  useEffect(() => {
    if (!rpdSession || rpdSession.status !== 'PENDING') return;
    const timer = setInterval(async () => {
      try {
        const res = await apiFetch<{ status: string }>(`/v1/payment-methods/verify-status/${rpdSession.verification_id}`);
        if (res.status !== 'PENDING') {
          setRpdSession((prev) => (prev ? { ...prev, status: res.status } : null));
          setNotice(`Bank verification updated: ${res.status}`);
          reloadMe();
        }
      } catch {
        // ignore transient poll errors
      }
    }, 3000);
    return () => clearInterval(timer);
  }, [rpdSession, reloadMe]);

  const simKycMutation = useMutation({
    mutationFn: (decision: 'APPROVED' | 'ACTION_REQUIRED') =>
      apiFetch('/v1/kyc/simulate-approval', {
        method: 'POST',
        body: JSON.stringify({ provider_ref: kycRef, decision }),
      }),
    onSuccess: (_res, decision) => {
      setNotice(`KYC decision recorded: ${decision}`);
      void kycQuery.refetch();
      reloadMe();
    },
    onError: (e) => setErrMsg(e instanceof Error ? e.message : 'KYC simulation failed'),
  });

  function buildFormattedAccountDetails(): string | null {
    if (methodType === 'UPI') {
      const cleanUpi = upiId.trim();
      if (!/^[\w.-]+@[\w.-]+$/.test(cleanUpi)) {
        setErrMsg('Enter a valid UPI ID (for example: name@okicici).');
        return null;
      }
      return cleanUpi;
    }
    const cleanAcct = accountNumber.trim().replace(/\s+/g, '');
    const cleanIfsc = ifscCode.trim().toUpperCase();
    if (!/^\d{6,20}$/.test(cleanAcct)) {
      setErrMsg('Enter a valid bank account number (6–20 digits).');
      return null;
    }
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(cleanIfsc)) {
      setErrMsg('Enter a valid 11-character IFSC code (for example: HDFC0000240).');
      return null;
    }
    return `${cleanIfsc} / ${cleanAcct}`;
  }

  async function handleAddMethod(e: React.FormEvent) {
    e.preventDefault();
    setErrMsg(null);
    const formatted = buildFormattedAccountDetails();
    if (!formatted) return;
    try {
      await apiFetch('/v1/payment-methods', {
        method: 'POST',
        body: JSON.stringify({
          method_type: methodType,
          beneficiary_name: beneficiaryName,
          account_details: formatted,
        }),
      });
      setBeneficiaryName('');
      setUpiId('');
      setAccountNumber('');
      setIfscCode('');
      setNotice('Payment method saved and active for P2P transactions.');
      reloadMe();
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : 'Unable to save payment method');
    }
  }

  async function handleReplaceWithChallenge(challengeId: string) {
    if (!replaceMethodId) return;
    setBankChallengeOpen(false);
    setErrMsg(null);
    const formatted = buildFormattedAccountDetails();
    if (!formatted) return;
    try {
      await apiFetch(`/v1/payment-methods/${replaceMethodId}/replace`, {
        method: 'POST',
        body: JSON.stringify({
          beneficiary_name: beneficiaryName,
          account_details: formatted,
          challenge_id: challengeId,
        }),
      });
      setReplaceMethodId(null);
      setBeneficiaryName('');
      setUpiId('');
      setAccountNumber('');
      setIfscCode('');
      setNotice('Bank method replaced. Existing orders unchanged; 24h withdrawal hold applied.');
      reloadMe();
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : 'Replace failed');
    }
  }

  async function handleUpdateBidStatus(bid: MyBid, nextStatus: 'ACTIVE' | 'PAUSED' | 'CLOSED') {
    try {
      await apiFetch(`/v1/bids/${bid.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          expected_version: bid.version,
          status: nextStatus === 'CLOSED' ? 'ARCHIVED' : nextStatus,
        }),
      });
      setNotice(`Bid ${bid.bid_id} updated.`);
      void queryClient.invalidateQueries({ queryKey: ['market', 'my-bids'] });
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : 'Unable to update bid');
    }
  }

  async function handleSignOut() {
    await apiFetch('/v1/auth/logout', { method: 'POST' }).catch(() => {});
    setStoredToken('member', null);
    queryClient.clear();
    router.push('/login');
  }

  const reqActions = new Set(meData?.required_actions ?? []);

  return (
    <MemberShell meData={meData} meError={meError} onRetryMe={reloadMe}>
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-slate-50">Account &amp; Security</h1>
            {meData && (
              <p className="mt-0.5 text-sm text-brand-muted">
                {meData.user.display_name} · {meData.user.public_ref} · {meData.user.phone_mask}
              </p>
            )}
          </div>
          {meData && (
            <span className="rounded-full border border-brand-border bg-brand-surface px-3 py-1 font-mono text-xs font-medium text-slate-200">
              Risk Tier: {meData.user.risk_tier}
            </span>
          )}
        </div>

        {/* Grouped Settings Quick Index */}
        <nav aria-label="Account sections" className="grid gap-2 sm:grid-cols-3 lg:grid-cols-4">
          {[
            { href: '#profile', label: 'Profile', actionNeeded: false },
            ...(meData?.require_kyc !== false
              ? [{ href: '#identity', label: 'Identity Verification', actionNeeded: reqActions.has('COMPLETE_KYC') }]
              : []),
            { href: '#bank-methods', label: 'Bank Payment Methods', actionNeeded: reqActions.has('ADD_BANK_METHOD') },
            { href: '#buyer-bids', label: 'Buyer & My Bids', actionNeeded: false },
            { href: '#security-2fa', label: '2FA & Passkey', actionNeeded: reqActions.has('ENABLE_AUTHENTICATOR') },
            { href: '#devices', label: 'Active Devices', actionNeeded: false },
            { href: '#alerts', label: 'Alerts', actionNeeded: false },
            { href: '#support', label: 'Support', actionNeeded: false },
          ].map((sec) => (
            <a
              key={sec.href}
              href={sec.href}
              className="flex min-h-[44px] items-center justify-between rounded-xl border border-brand-border bg-brand-surface px-3.5 text-sm font-medium text-slate-200 transition hover:border-emerald-500/40 hover:bg-brand-elevated"
            >
              <span>{sec.label}</span>
              {sec.actionNeeded && (
                <span className="rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[11px] font-semibold text-amber-300">
                  Action
                </span>
              )}
            </a>
          ))}
        </nav>

        {notice && (
          <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/10 p-4 text-sm font-medium text-emerald-200">
            {notice}
          </div>
        )}
        {errMsg && (
          <div role="alert" className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-sm font-medium text-rose-300">
            {errMsg}
          </div>
        )}

        {/* 1. Profile */}
        {meData && (
          <section id="profile" className="space-y-3 rounded-2xl border border-brand-border bg-brand-surface p-6">
            <div className="flex items-center gap-2 font-semibold text-slate-100">
              <User className="h-5 w-5 text-emerald-400" />
              Profile &amp; Account Status
            </div>
            <div className="grid gap-3 text-sm sm:grid-cols-4">
              <div>
                <div className="text-xs text-brand-muted">Display Name</div>
                <div className="mt-0.5 font-semibold text-slate-100">{meData.user.display_name}</div>
              </div>
              <div>
                <div className="text-xs text-brand-muted">Member Ref</div>
                <div className="mt-0.5 font-mono font-semibold text-slate-100">{meData.user.public_ref}</div>
              </div>
              <div>
                <div className="text-xs text-brand-muted">Phone</div>
                <div className="mt-0.5 font-mono text-slate-200">{meData.user.phone_mask}</div>
              </div>
              <div>
                <div className="text-xs text-brand-muted">Public Alias (shown on offers)</div>
                <form
                  className="mt-0.5 flex gap-1.5"
                  onSubmit={async (e) => {
                    e.preventDefault();
                    try {
                      await apiFetch('/v1/profile/alias', {
                        method: 'POST',
                        body: JSON.stringify({ alias: aliasInput || meData.user.public_alias }),
                      });
                      setNotice('Public merchant alias updated.');
                      reloadMe();
                    } catch (err) {
                      setErrMsg(err instanceof Error ? err.message : 'Alias update failed');
                    }
                  }}
                >
                  <input
                    type="text"
                    value={aliasInput}
                    onChange={(e) => setAliasInput(e.target.value)}
                    placeholder={meData.user.public_alias ?? meData.user.public_ref}
                    className="min-h-[36px] w-32 rounded-lg border border-brand-border bg-brand-elevated px-2 font-mono text-xs text-slate-100"
                  />
                  <button type="submit" className="min-h-[36px] rounded-lg bg-emerald-500 px-2.5 text-xs font-semibold text-slate-950">
                    Save
                  </button>
                </form>
              </div>
              <div>
                <div className="text-xs text-brand-muted">Account Status</div>
                <div className="mt-0.5 font-semibold text-slate-100">{meData.user.status}</div>
                {meData.user.pending_kyc_ref && (
                  <div className="mt-0.5 font-mono text-[11px] text-amber-300">KYC Ref: {meData.user.pending_kyc_ref}</div>
                )}
              </div>
            </div>
          </section>
        )}

        {/* 2. Identity Verification + Status History (shown only when REQUIRE_KYC=true) */}
        {meData?.require_kyc !== false && (
        <section id="identity" className="space-y-4 rounded-2xl border border-brand-border bg-brand-surface p-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-semibold text-slate-100">
              <ShieldCheck className="h-5 w-5 text-emerald-400" />
              Identity Verification (KYC)
            </div>
            {meData && (
              <span className={`rounded-full border px-3 py-1 text-xs font-semibold ${kycBadgeClass(meData.user.kyc_status)}`}>
                {formatKycStatusLabel(meData.user.kyc_status)}
              </span>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => startKycMutation.mutate()}
              className="min-h-[44px] rounded-xl bg-emerald-500 px-4 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400"
            >
              Launch Hosted Verification Session
            </button>
            {kycRef && (
              <>
                {kycSessionUrl && (
                  <a
                    href={kycSessionUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl bg-emerald-500 px-4 text-sm font-semibold text-slate-950"
                  >
                    Continue in DigiLocker
                    <ExternalLink className="h-4 w-4" />
                  </a>
                )}
                <button
                  type="button"
                  onClick={async () => {
                    const st = await apiFetch<{ decision: string }>(`/v1/kyc/status/${kycRef}`);
                    setNotice(`KYC status (${kycProvider}): ${st.decision}`);
                    void kycQuery.refetch();
                    reloadMe();
                  }}
                  className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-brand-border bg-brand-elevated px-4 text-sm font-medium text-slate-200 hover:bg-[#1F2735]"
                >
                  <RefreshCw className="h-4 w-4" />
                  Refresh Status
                </button>
                {kycProvider === 'SANDBOX_KYC' && (
                  <>
                    <button
                      type="button"
                      onClick={() => simKycMutation.mutate('APPROVED')}
                      className="min-h-[44px] rounded-xl bg-emerald-500 px-4 text-sm font-semibold text-slate-950"
                    >
                      Simulate Approved ({kycRef})
                    </button>
                    <button
                      type="button"
                      onClick={() => simKycMutation.mutate('ACTION_REQUIRED')}
                      className="min-h-[44px] rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 text-sm font-medium text-amber-300"
                    >
                      Simulate Action Required
                    </button>
                  </>
                )}
              </>
            )}
          </div>

          {kycQuery.data && kycQuery.data.checks.length > 0 && (
            <div className="space-y-2 border-t border-brand-border pt-3">
              <div className="text-xs font-semibold uppercase tracking-wider text-brand-muted">
                Verification Decision History
              </div>
              {kycQuery.data.checks.map((c) => (
                <div
                  key={c.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-brand-border bg-brand-elevated/60 p-3 text-xs"
                >
                  <div className="text-slate-200">
                    <span className="font-mono font-semibold text-slate-100">{c.provider_ref}</span> · {c.provider}
                    {c.verified_legal_name && ` · ${c.verified_legal_name}`}
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-brand-muted">
                      {new Date(c.decided_at ?? c.created_at).toLocaleString('en-IN')}
                    </span>
                    <span className={`rounded-full border px-2 py-0.5 font-semibold ${kycBadgeClass(c.decision)}`}>
                      {formatKycStatusLabel(c.decision)}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
        )}

        {/* 3. Bank Payment Methods */}
        <section id="bank-methods" className="space-y-4 rounded-2xl border border-brand-border bg-brand-surface p-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-semibold text-slate-100">
              <Building2 className="h-5 w-5 text-emerald-400" />
              Bank Payment Methods
            </div>
            <span className="text-xs font-medium text-brand-muted">
              Account numbers stay masked outside active payment steps
            </span>
          </div>

          <div className="rounded-xl border border-brand-border bg-brand-elevated/60 p-3 text-xs text-slate-300">
            <strong className="text-slate-100">Versioned Replacement Notice:</strong> Replacing a bank method creates a new version for future trades only. Existing open orders keep their locked payment instructions and trigger a configurable 24h withdrawal hold.
          </div>

          {meData?.require_kyc !== false && (
          <div className="space-y-3 rounded-xl border border-emerald-500/20 bg-emerald-500/[0.06] p-4">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
              <QrCode className="h-4 w-4 text-emerald-400" />
              Instant Bank Verification via ₹1 UPI QR (Reverse Penny Drop)
            </div>
            <div className="grid gap-3 sm:grid-cols-3">
              <select
                value={rpdType}
                onChange={(e) => setRpdType(e.target.value as 'UPI' | 'IMPS' | 'NEFT')}
                className="min-h-[44px] rounded-xl border border-brand-border bg-brand-elevated px-3 text-sm text-slate-100"
              >
                <option value="UPI">Verify UPI Handle</option>
                <option value="IMPS">Verify Bank (IMPS)</option>
                <option value="NEFT">Verify Bank (NEFT)</option>
              </select>
              <input
                type="text"
                placeholder={meData?.user.display_name ?? 'Account Holder Name'}
                value={rpdName}
                onChange={(e) => setRpdName(e.target.value)}
                className="min-h-[44px] rounded-xl border border-brand-border bg-brand-elevated px-3 text-sm text-slate-100 placeholder-slate-500"
              />
              <button
                type="button"
                disabled={initRpdMutation.isPending}
                onClick={() => initRpdMutation.mutate()}
                className="min-h-[44px] rounded-xl bg-emerald-500 px-4 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400"
              >
                {initRpdMutation.isPending ? 'Generating QR…' : 'Generate ₹1 Verification QR'}
              </button>
            </div>

            {rpdSession && (
              <div className="flex flex-wrap items-center gap-5 rounded-xl border border-brand-border bg-brand-surface p-4">
                {rpdSession.qr_data_url && (
                  /* eslint-disable-next-line @next/next/no-img-element */
                  <img
                    src={rpdSession.qr_data_url}
                    alt="Reverse Penny Drop ₹1 UPI QR"
                    className="h-40 w-40 rounded-lg border border-brand-border bg-white p-1.5"
                  />
                )}
                <div className="flex-1 space-y-2 text-sm">
                  <div className="font-mono text-xs text-brand-muted">
                    {rpdSession.provider} · {rpdSession.verification_id} · Status: <strong className="text-slate-100">{rpdSession.status}</strong>
                  </div>
                  <p className="text-slate-300">
                    Scan the QR or open UPI to authorize ₹1 verification. Your bank name, IFSC, and VPA are matched against KYC automatically.
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {rpdSession.upi_intent_url && (
                      <a
                        href={rpdSession.upi_intent_url}
                        className="inline-flex min-h-[44px] items-center rounded-xl border border-emerald-500/30 bg-brand-elevated px-3 text-xs font-medium text-emerald-300"
                      >
                        Open UPI App (₹1)
                      </a>
                    )}
                    {rpdSession.provider === 'SANDBOX_RPD' && rpdSession.status === 'PENDING' && (
                      <button
                        type="button"
                        onClick={() => simRpdMutation.mutate(rpdSession.verification_id)}
                        className="min-h-[44px] rounded-xl bg-emerald-500 px-4 text-xs font-semibold text-slate-950"
                      >
                        Simulate ₹1 QR Paid (Sandbox Webhook)
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
          )}

          <div className="space-y-2">
            {meData?.payment_methods.map((m) => (
              <div
                key={m.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-brand-border bg-brand-elevated/40 p-3.5"
              >
                <div>
                  <div className="font-mono text-sm font-semibold text-slate-100">
                    {m.method_type} · {m.display_mask} (v{m.version} · {m.status})
                  </div>
                  <div className="text-xs text-brand-muted">Verified Owner: {m.verified_owner_name}</div>
                </div>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setReplaceMethodId(m.id);
                      setMethodType(m.method_type as 'UPI' | 'IMPS' | 'NEFT');
                      setBeneficiaryName(m.verified_owner_name);
                    }}
                    className="min-h-[44px] rounded-xl border border-brand-border bg-brand-surface px-3 text-xs font-medium text-slate-200 hover:bg-brand-elevated"
                  >
                    Replace
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      await apiFetch(`/v1/payment-methods/${m.id}/compromise`, {
                        method: 'POST',
                        body: JSON.stringify({ reason: 'Member reported compromise' }),
                      });
                      setNotice('Method marked COMPROMISED. Affected orders frozen for review.');
                      reloadMe();
                    }}
                    className="min-h-[44px] rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 text-xs font-medium text-rose-300 hover:bg-rose-500/20"
                  >
                    Report Compromise
                  </button>
                </div>
              </div>
            ))}
          </div>

          <form
            onSubmit={
              replaceMethodId
                ? (e) => {
                    e.preventDefault();
                    if (!buildFormattedAccountDetails()) return;
                    setBankChallengeOpen(true);
                  }
                : handleAddMethod
            }
            className="space-y-3 rounded-xl border border-[#1E2329] bg-[#14181D] p-4"
          >
            <div className="text-xs font-semibold uppercase tracking-wider text-[#0ECB81]">
              {replaceMethodId ? 'Replace Payment Method' : 'Add Payment Method (UPI ID or Bank Account + IFSC)'}
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor="pm-type" className="block text-[11px] font-medium uppercase tracking-wider text-[#848E9C]">
                  Method Type
                </label>
                <select
                  id="pm-type"
                  value={methodType}
                  disabled={Boolean(replaceMethodId)}
                  onChange={(e) => setMethodType(e.target.value as 'UPI' | 'IMPS' | 'NEFT' | 'RTGS')}
                  className="mt-1 min-h-[44px] w-full rounded-xl border border-[#1E2329] bg-[#0B0E11] px-3 text-sm text-white"
                >
                  <option value="UPI">UPI (UPI ID)</option>
                  <option value="IMPS">IMPS (Account + IFSC)</option>
                  <option value="NEFT">NEFT (Account + IFSC)</option>
                  <option value="RTGS">RTGS (Account + IFSC)</option>
                </select>
              </div>
              <div>
                <label htmlFor="pm-name" className="block text-[11px] font-medium uppercase tracking-wider text-[#848E9C]">
                  Account Holder Name
                </label>
                <input
                  id="pm-name"
                  type="text"
                  placeholder="Name on bank / UPI account"
                  value={beneficiaryName}
                  onChange={(e) => setBeneficiaryName(e.target.value)}
                  required
                  className="mt-1 min-h-[44px] w-full rounded-xl border border-[#1E2329] bg-[#0B0E11] px-3 text-sm text-white placeholder-[#5E6673]"
                />
              </div>
            </div>

            {methodType === 'UPI' ? (
              <div>
                <label htmlFor="pm-upi" className="block text-[11px] font-medium uppercase tracking-wider text-[#848E9C]">
                  UPI ID (VPA)
                </label>
                <input
                  id="pm-upi"
                  type="text"
                  placeholder="yourname@okicici"
                  value={upiId}
                  onChange={(e) => setUpiId(e.target.value)}
                  required
                  className="mt-1 min-h-[44px] w-full rounded-xl border border-[#1E2329] bg-[#0B0E11] px-3 font-mono text-sm text-white placeholder-[#5E6673]"
                />
              </div>
            ) : (
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor="pm-acct" className="block text-[11px] font-medium uppercase tracking-wider text-[#848E9C]">
                    Account Number
                  </label>
                  <input
                    id="pm-acct"
                    type="text"
                    inputMode="numeric"
                    placeholder="e.g. 50100482914821"
                    value={accountNumber}
                    onChange={(e) => setAccountNumber(e.target.value)}
                    required
                    className="mt-1 min-h-[44px] w-full rounded-xl border border-[#1E2329] bg-[#0B0E11] px-3 font-mono text-sm text-white placeholder-[#5E6673]"
                  />
                </div>
                <div>
                  <label htmlFor="pm-ifsc" className="block text-[11px] font-medium uppercase tracking-wider text-[#848E9C]">
                    IFSC Code
                  </label>
                  <input
                    id="pm-ifsc"
                    type="text"
                    maxLength={11}
                    placeholder="e.g. HDFC0000240"
                    value={ifscCode}
                    onChange={(e) => setIfscCode(e.target.value.toUpperCase())}
                    required
                    className="mt-1 min-h-[44px] w-full rounded-xl border border-[#1E2329] bg-[#0B0E11] px-3 font-mono uppercase text-sm text-white placeholder-[#5E6673]"
                  />
                </div>
              </div>
            )}

            <div className="flex gap-2 pt-1">
              <button
                type="submit"
                className="min-h-[44px] rounded-xl bg-[#0ECB81] px-5 text-sm font-bold text-black transition hover:bg-[#16D98F]"
              >
                {replaceMethodId ? 'Challenge & Replace' : 'Save Payment Method'}
              </button>
              {replaceMethodId && (
                <button
                  type="button"
                  onClick={() => setReplaceMethodId(null)}
                  className="min-h-[44px] rounded-xl border border-[#1E2329] bg-[#0B0E11] px-4 text-xs font-medium text-white"
                >
                  Cancel
                </button>
              )}
            </div>
          </form>
        </section>

        {/* 4. My Sell Bids */}
        <section id="buyer-bids" className="space-y-4 rounded-2xl border border-brand-border bg-brand-surface p-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-lg font-semibold text-slate-100">My Sell USDT Bids</h2>
              <p className="text-sm text-brand-muted">
                Only Sell USDT bids are enabled. Creating a bid locks your USDT and deducts a 0.50% fee upfront.
              </p>
            </div>
            <Link
              href="/sell"
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl bg-[#0ECB81] px-4 text-sm font-bold text-black hover:bg-[#16D98F]"
            >
              <Plus className="h-4 w-4" />
              Manage Sell Bids
            </Link>
          </div>

          {myBidsQuery.data?.bids?.map((b) => (
            <div
              key={b.id}
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-brand-border bg-brand-elevated/40 p-3.5 text-sm"
            >
              <div className="flex flex-wrap items-center gap-2 text-slate-300">
                <span
                  className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase ${
                    b.side === 'SELL'
                      ? 'border-emerald-500/25 bg-emerald-500/10 text-emerald-300'
                      : 'border-brand-border bg-brand-surface text-slate-300'
                  }`}
                >
                  {b.side === 'SELL' ? 'Sell Ad' : 'Buy Bid'}
                </span>
                <span className="font-mono font-semibold text-slate-100">{b.bid_id}</span> ·{' '}
                <span className="font-mono tabular-nums">₹{Number(b.rate).toFixed(2)}</span> ({b.payment_method_type}) ·{' '}
                <span className="tabular-nums">Remaining: {b.remaining_usdt}/{b.total_usdt}</span> ·{' '}
                <strong className="text-slate-100">{b.status}</strong> (v{b.version})
              </div>
              {b.status !== 'CLOSED' && b.status !== 'EXPIRED' && (
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      void handleUpdateBidStatus(b, b.status === 'ACTIVE' ? 'PAUSED' : 'ACTIVE')
                    }
                    className="min-h-[44px] rounded-xl border border-brand-border bg-brand-surface px-3 text-xs font-medium text-slate-200 hover:bg-brand-elevated"
                  >
                    {b.status === 'ACTIVE' ? 'Pause' : 'Resume'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleUpdateBidStatus(b, 'CLOSED')}
                    className="min-h-[44px] rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 text-xs font-medium text-rose-300 hover:bg-rose-500/20"
                  >
                    Close Bid
                  </button>
                </div>
              )}
            </div>
          ))}
        </section>

        {/* 5. Security, Active Devices, Alerts, Support & Sign Out */}
        <div className="grid gap-6 lg:grid-cols-2">
          <section id="security-2fa" className="space-y-4 rounded-2xl border border-brand-border bg-brand-surface p-6">
            <div className="flex items-center gap-2 font-semibold text-slate-100">
              <CheckCircle2 className="h-5 w-5 text-emerald-400" />
              2FA Authenticator &amp; Passkey Enrollment
            </div>

            {securityQuery.data?.totp_enabled ? (
              <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/10 p-3 text-sm font-medium text-emerald-300">
                Authenticator TOTP is active.
              </div>
            ) : securityQuery.data?.qr_data_url ? (
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  await apiFetch('/v1/auth/security', {
                    method: 'POST',
                    body: JSON.stringify({ code: totpCode }),
                  });
                  setNotice('TOTP enabled.');
                  void securityQuery.refetch();
                  reloadMe();
                }}
                className="space-y-2"
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={securityQuery.data.qr_data_url} alt="TOTP QR" className="h-28 w-28 rounded-lg bg-white p-1" />
                <div className="flex gap-2">
                  <input
                    type="text"
                    maxLength={6}
                    value={totpCode}
                    onChange={(e) => setTotpCode(e.target.value)}
                    placeholder="6-digit code"
                    className="min-h-[44px] flex-1 rounded-xl border border-brand-border bg-brand-elevated px-3 font-mono text-slate-100"
                  />
                  <button
                    type="submit"
                    className="min-h-[44px] rounded-xl bg-emerald-500 px-4 text-sm font-semibold text-slate-950"
                  >
                    Verify TOTP
                  </button>
                </div>
              </form>
            ) : null}

            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-brand-border bg-brand-elevated/60 p-3">
              <div className="flex items-center gap-2 text-sm font-medium text-slate-200">
                <Fingerprint className="h-4 w-4 text-emerald-400" />
                <span>
                  Passkey: {securityQuery.data?.passkey_registered ? 'Enrolled' : 'Not enrolled'}
                </span>
              </div>
              {!securityQuery.data?.passkey_registered && (
                <button
                  type="button"
                  onClick={async () => {
                    await apiFetch('/v1/auth/security', {
                      method: 'POST',
                      body: JSON.stringify({ action: 'enroll_passkey_sim' }),
                    });
                    setNotice('Passkey enrolled.');
                    void securityQuery.refetch();
                    reloadMe();
                  }}
                  className="min-h-[44px] rounded-xl bg-emerald-500 px-3 text-xs font-semibold text-slate-950"
                >
                  Enroll Passkey
                </button>
              )}
            </div>

            <div id="devices" className="space-y-2 border-t border-brand-border pt-3">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
                <Laptop className="h-4 w-4 text-emerald-400" />
                Active Devices
              </div>
              {meData?.sessions.map((s) => (
                <div key={s.id} className="flex items-center justify-between rounded-xl border border-brand-border bg-brand-elevated/40 p-2.5 text-xs text-slate-300">
                  <span className="truncate">
                    {s.device_label.slice(0, 32)} {s.is_current && '(Current)'}
                  </span>
                  {!s.is_current && (
                    <button
                      type="button"
                      onClick={async () => {
                        await apiFetch(`/v1/auth/me?session_id=${encodeURIComponent(s.id)}`, {
                          method: 'DELETE',
                        });
                        reloadMe();
                      }}
                      className="min-h-[36px] px-2 font-semibold text-rose-300"
                    >
                      Revoke
                    </button>
                  )}
                </div>
              ))}
            </div>
          </section>

          <section id="alerts" className="space-y-4 rounded-2xl border border-brand-border bg-brand-surface p-6">
            <div className="flex items-center gap-2 font-semibold text-slate-100">
              <Bell className="h-5 w-5 text-emerald-400" />
              Alerts &amp; Support
            </div>
            <div className="max-h-60 space-y-2 overflow-y-auto">
              {meData?.notifications.map((n) => (
                <Link key={n.id} href={n.deep_link} className="block rounded-xl border border-brand-border bg-brand-elevated/40 p-3 transition hover:bg-brand-elevated">
                  <div className="text-xs font-semibold text-slate-100">{n.title}</div>
                  <p className="mt-1 text-xs text-brand-muted">{n.body}</p>
                </Link>
              ))}
            </div>

            <div id="support" className="space-y-2 rounded-xl border border-brand-border bg-brand-elevated/60 p-4 text-xs text-slate-300">
              <div className="flex items-center gap-1.5 font-semibold text-slate-100">
                <HelpCircle className="h-4 w-4 text-emerald-400" />
                Support &amp; Incident Resolution (30-min SLA target)
              </div>
              <p className="text-brand-muted">
                Open a dispute or linked incident directly from any order detail page. Never share bank passwords, OTPs, or PINs with anyone claiming to be support.
              </p>
              <Link
                href="/orders?tab=disputed"
                className="inline-flex min-h-[44px] items-center rounded-xl border border-brand-border bg-brand-surface px-3 font-medium text-slate-200 hover:bg-brand-elevated"
              >
                View My Disputes &amp; Cases
              </Link>
            </div>

            <div className="flex items-center justify-between border-t border-brand-border pt-3">
              <span className="flex items-center gap-1.5 text-xs text-brand-muted">
                <AlertTriangle className="h-4 w-4 text-amber-400" />
                Sign out from this device session
              </span>
              <button
                type="button"
                onClick={() => void handleSignOut()}
                className="inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 text-sm font-medium text-rose-300 hover:bg-rose-500/20"
              >
                <LogOut className="h-4 w-4" />
                Sign Out
              </button>
            </div>
          </section>
        </div>
      </div>

      <ChallengeModal
        open={bankChallengeOpen}
        purpose="CHANGE_BANK_METHOD"
        title="Verify Bank Replacement"
        description="Replacing a bank method applies to future trades only and activates a 24h withdrawal hold."
        onClose={() => setBankChallengeOpen(false)}
        onVerified={handleReplaceWithChallenge}
      />
    </MemberShell>
  );
}
