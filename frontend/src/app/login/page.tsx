'use client';

import React, { Suspense, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import {
  ArrowRight,
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Landmark,
  Lock,
  ShieldCheck,
} from 'lucide-react';
import { apiFetch, HttpClientError, setStoredToken } from '@/lib/api-client';

const loginFormSchema = z.object({
  identifier: z.string().min(3, 'Enter your registered email or phone number'),
  password: z.string().min(1, 'Password is required'),
});

function safeReturnTo(raw: string | null): string {
  if (raw && raw.startsWith('/') && !raw.startsWith('//') && !raw.startsWith('/\\')) {
    return raw;
  }
  return '/buy';
}

function LoginContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const returnTo = safeReturnTo(searchParams.get('returnTo'));
  const queryClient = useQueryClient();
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [formErr, setFormErr] = useState<string | null>(null);

  const [recoveryMode, setRecoveryMode] = useState<'none' | 'start' | 'confirm'>('none');
  const [recId, setRecId] = useState('');
  const [recCode, setRecCode] = useState('');
  const [recPassword, setRecPassword] = useState('');
  const [recNotice, setRecNotice] = useState<string | null>(null);

  const loginMutation = useMutation({
    mutationFn: async (payload: { identifier: string; password: string }) => {
      const trimmedId = payload.identifier.trim();
      try {
        const res = await apiFetch<{ access_token: string }>('/v1/auth/login', {
          method: 'POST',
          body: JSON.stringify({ identifier: trimmedId, password: payload.password }),
        });
        return { scope: 'member' as const, access_token: res.access_token };
      } catch (memberErr) {
        if (
          memberErr instanceof HttpClientError &&
          memberErr.status === 401 &&
          trimmedId.includes('@')
        ) {
          try {
            const opsRes = await apiFetch<{ access_token: string }>('/v1/ops/auth/login', {
              method: 'POST',
              body: JSON.stringify({ email: trimmedId, password: payload.password }),
            });
            return { scope: 'ops' as const, access_token: opsRes.access_token };
          } catch (opsErr) {
            if (opsErr instanceof HttpClientError && opsErr.status === 401) {
              throw memberErr;
            }
            throw opsErr;
          }
        }
        throw memberErr;
      }
    },
    onSuccess: (res) => {
      setStoredToken(res.scope, res.access_token);
      if (res.scope === 'ops') {
        void queryClient.invalidateQueries({ queryKey: ['ops'] });
        router.push('/ops');
      } else {
        void queryClient.invalidateQueries({ queryKey: ['member'] });
        router.push(returnTo);
      }
    },
  });

  function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    setFormErr(null);
    const parsed = loginFormSchema.safeParse({ identifier, password });
    if (!parsed.success) {
      setFormErr(parsed.error.errors[0]?.message ?? 'Invalid credentials');
      return;
    }
    loginMutation.mutate(parsed.data);
  }

  async function handleStartRecovery(e: React.FormEvent) {
    e.preventDefault();
    setFormErr(null);
    try {
      const res = await apiFetch<{ message: string }>('/v1/auth/recovery', {
        method: 'POST',
        body: JSON.stringify({ identifier: recId }),
      });
      setRecNotice(res.message);
      setRecoveryMode('confirm');
    } catch (err) {
      setFormErr(err instanceof Error ? err.message : 'Recovery request failed');
    }
  }

  async function handleConfirmRecovery(e: React.FormEvent) {
    e.preventDefault();
    setFormErr(null);
    try {
      await apiFetch('/v1/auth/recovery', {
        method: 'POST',
        body: JSON.stringify({
          identifier: recId,
          recovery_code: recCode,
          new_password: recPassword,
        }),
      });
      setRecNotice('Password updated. All prior active sessions have been revoked.');
      setRecoveryMode('none');
      setIdentifier(recId);
      setPassword('');
    } catch (err) {
      setFormErr(err instanceof Error ? err.message : 'Unable to reset password');
    }
  }

  const displayError =
    formErr ?? (loginMutation.error instanceof Error ? loginMutation.error.message : null);

  return (
    <div className="grid min-h-screen bg-brand-canvas text-brand-ink lg:grid-cols-12">
      <aside className="hidden border-r border-brand-border bg-[#0C1016] px-10 py-12 lg:col-span-5 lg:flex lg:flex-col lg:justify-between">
        <div>
          <Link href="/" className="inline-flex items-center gap-3">
            <span className="flex h-10 w-10 items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/15 font-mono text-sm font-bold text-emerald-300">
              VL
            </span>
            <div>
              <div className="text-lg font-semibold tracking-tight text-slate-100">Veltro</div>
              <div className="text-[11px] font-medium text-emerald-400">
                P2P USDT · Direct INR Settlement
              </div>
            </div>
          </Link>

          <div className="mt-14 space-y-4">
            <h1 className="text-3xl font-semibold leading-tight tracking-tight text-slate-50">
              Verified USDT escrow with direct Indian bank settlement.
            </h1>
            <p className="text-sm leading-relaxed text-brand-muted">
              Lock TRC-20 USDT inside our double-entry custody ledger, verify INR credit directly in
              your banking app, and authorize release with bound 2FA.
            </p>
          </div>

          <div className="mt-10 space-y-3">
            <div className="flex items-start gap-3 rounded-xl border border-brand-border bg-brand-surface p-4">
              <Lock className="mt-0.5 h-5 w-5 shrink-0 text-emerald-400" />
              <div>
                <div className="text-sm font-semibold text-slate-100">Atomic Custody Reservations</div>
                <div className="mt-0.5 text-xs text-brand-muted">
                  Every trade locks token principal plus fee inside a zero-sum journal before
                  sharing payment details.
                </div>
              </div>
            </div>
            <div className="flex items-start gap-3 rounded-xl border border-brand-border bg-brand-surface p-4">
              <Landmark className="mt-0.5 h-5 w-5 shrink-0 text-emerald-400" />
              <div>
                <div className="text-sm font-semibold text-slate-100">Reverse Penny Drop Bank KYC</div>
                <div className="mt-0.5 text-xs text-brand-muted">
                  Bank and UPI accounts are verified against approved identity records before trading.
                </div>
              </div>
            </div>
            <div className="flex items-start gap-3 rounded-xl border border-brand-border bg-brand-surface p-4">
              <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-emerald-400" />
              <div>
                <div className="text-sm font-semibold text-slate-100">Protected Session Controls</div>
                <div className="mt-0.5 text-xs text-brand-muted">
                  Rate-limited authentication, sensitive-change cooldowns, and TOTP verification.
                </div>
              </div>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2 text-xs text-brand-muted">
          <CheckCircle2 className="h-4 w-4 text-emerald-400" />
          Encrypted transport &amp; AES-256-GCM bank detail protection
        </div>
      </aside>

      <main className="flex flex-col justify-center px-4 py-10 sm:px-8 lg:col-span-7">
        <div className="mx-auto w-full max-w-md space-y-6">
          <div className="flex items-center justify-between lg:hidden">
            <Link href="/" className="inline-flex min-h-[44px] items-center gap-2.5 text-slate-100">
              <span className="flex h-10 w-10 items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/15 font-mono text-sm font-bold text-emerald-300">
                VL
              </span>
              <span className="text-xl font-semibold tracking-tight">Veltro</span>
            </Link>
            <Link
              href="/sell"
              className="inline-flex min-h-[44px] items-center text-sm font-medium text-emerald-400 hover:text-emerald-300"
            >
              Browse Market
            </Link>
          </div>

          <div>
            <h2 className="text-2xl font-semibold tracking-tight text-slate-50">
              {recoveryMode === 'none' ? 'Sign in to Veltro' : 'Account Recovery'}
            </h2>
            <p className="mt-1 text-sm text-brand-muted">
              {recoveryMode === 'none'
                ? 'Enter your registered email address or mobile number.'
                : 'Verify your identity to set a new password and revoke old sessions.'}
            </p>
          </div>

          <div className="rounded-2xl border border-brand-border bg-brand-surface p-6 shadow-elevated sm:p-7">
            {recNotice && (
              <div className="mb-5 rounded-xl border border-emerald-500/25 bg-emerald-500/10 p-3.5 text-sm font-medium text-emerald-200">
                {recNotice}
              </div>
            )}

            {recoveryMode === 'none' ? (
              <form onSubmit={handleLogin} className="space-y-4">
                <div>
                  <label
                    htmlFor="login-id"
                    className="block text-xs font-medium uppercase tracking-wider text-brand-muted"
                  >
                    Email or Phone Number
                  </label>
                  <input
                    id="login-id"
                    type="text"
                    autoComplete="username"
                    placeholder="name@domain.com or +919876543210"
                    value={identifier}
                    onChange={(e) => setIdentifier(e.target.value)}
                    required
                    className="mt-1.5 min-h-[46px] w-full rounded-xl border border-brand-border bg-brand-elevated px-3.5 text-base text-slate-100 placeholder-slate-500 transition focus:border-emerald-500"
                  />
                </div>
                <div>
                  <div className="flex items-center justify-between">
                    <label
                      htmlFor="login-pw"
                      className="block text-xs font-medium uppercase tracking-wider text-brand-muted"
                    >
                      Password
                    </label>
                  </div>
                  <div className="relative">
                    <input
                      id="login-pw"
                      type={showPw ? 'text' : 'password'}
                      autoComplete="current-password"
                      placeholder="Enter your password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      required
                      className="min-h-[46px] w-full rounded-xl border border-brand-border bg-brand-elevated pl-3.5 pr-12 text-base text-slate-100 placeholder-slate-500 transition focus:border-emerald-500"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPw((v) => !v)}
                      aria-label={showPw ? 'Hide password' : 'Show password'}
                      className="absolute right-0.5 top-0.5 flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg text-slate-400 hover:bg-brand-surface hover:text-slate-200"
                    >
                      {showPw ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                    </button>
                  </div>
                </div>

                {displayError && (
                  <div
                    role="alert"
                    className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-sm font-medium text-rose-300"
                  >
                    {displayError}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={loginMutation.isPending}
                  className="flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-4 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400 disabled:opacity-50"
                >
                  {loginMutation.isPending ? 'Signing in...' : 'Sign In'}
                  <ArrowRight className="h-4 w-4" />
                </button>
              </form>
            ) : recoveryMode === 'start' ? (
              <form onSubmit={handleStartRecovery} className="space-y-4">
                <div className="flex items-center gap-2 font-semibold text-slate-100">
                  <KeyRound className="h-5 w-5 text-emerald-400" />
                  Reset Your Password
                </div>
                <input
                  type="email"
                  placeholder="Registered Email Address"
                  value={recId}
                  onChange={(e) => setRecId(e.target.value)}
                  required
                  className="min-h-[46px] w-full rounded-xl border border-brand-border bg-brand-elevated px-3.5 text-slate-100 placeholder-slate-500"
                />
                {displayError && (
                  <div role="alert" className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-sm text-rose-300">
                    {displayError}
                  </div>
                )}
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => setRecoveryMode('none')}
                    className="min-h-[44px] flex-1 rounded-xl border border-brand-border bg-brand-elevated text-sm font-medium text-slate-200 hover:bg-[#1F2735]"
                  >
                    Back
                  </button>
                  <button
                    type="submit"
                    className="min-h-[44px] flex-1 rounded-xl bg-emerald-500 text-sm font-semibold text-slate-950 hover:bg-emerald-400"
                  >
                    Send Code
                  </button>
                </div>
              </form>
            ) : (
              <form onSubmit={handleConfirmRecovery} className="space-y-4">
                <div className="font-semibold text-slate-100">Confirm Recovery Code</div>
                <input
                  type="text"
                  placeholder="6-digit Email Verification Code"
                  value={recCode}
                  onChange={(e) => setRecCode(e.target.value)}
                  required
                  className="min-h-[46px] w-full rounded-xl border border-brand-border bg-brand-elevated px-3.5 font-mono text-slate-100 placeholder-slate-500"
                />
                <input
                  type="password"
                  placeholder="New Password (minimum 8 characters)"
                  value={recPassword}
                  onChange={(e) => setRecPassword(e.target.value)}
                  required
                  minLength={8}
                  className="min-h-[46px] w-full rounded-xl border border-brand-border bg-brand-elevated px-3.5 text-slate-100 placeholder-slate-500"
                />
                {displayError && (
                  <div role="alert" className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-sm text-rose-300">
                    {displayError}
                  </div>
                )}
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => setRecoveryMode('none')}
                    className="min-h-[44px] flex-1 rounded-xl border border-brand-border bg-brand-elevated text-sm font-medium text-slate-200"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="min-h-[44px] flex-1 rounded-xl bg-emerald-500 text-sm font-semibold text-slate-950"
                  >
                    Update Password
                  </button>
                </div>
              </form>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-brand-muted">
            <span>
              New to Veltro?{' '}
              <Link
                href={returnTo !== '/buy' ? `/register?returnTo=${encodeURIComponent(returnTo)}` : '/register'}
                className="font-medium text-emerald-400 hover:text-emerald-300"
              >
                Create account
              </Link>
            </span>
            <Link href="/ops/login" className="font-medium text-brand-muted transition hover:text-slate-200">
              Ops Console →
            </Link>
          </div>
        </div>
      </main>
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense fallback={<div className="p-8 text-center text-brand-muted">Loading sign in...</div>}>
      <LoginContent />
    </Suspense>
  );
}
