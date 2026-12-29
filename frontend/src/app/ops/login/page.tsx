'use client';

import React, { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useMutation } from '@tanstack/react-query';
import { ArrowRight, Eye, EyeOff, Shield } from 'lucide-react';
import { apiFetch, setStoredToken } from '@/lib/api-client';

export default function OpsLoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPw, setShowPw] = useState(false);

  const loginMutation = useMutation({
    mutationFn: () =>
      apiFetch<{ access_token: string }>('/v1/ops/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email: email.trim(), password }),
      }),
    onSuccess: (res) => {
      setStoredToken('ops', res.access_token);
      router.push('/ops');
    },
  });

  return (
    <div className="flex min-h-screen flex-col justify-center bg-ops-navy-hero px-4 py-12 text-slate-100">
      <div className="mx-auto w-full max-w-md space-y-7">
        <div className="text-center">
          <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-xl border border-indigo-400/30 bg-indigo-500/15">
            <Shield className="h-5 w-5 text-indigo-300" />
          </div>
          <div className="mt-3 inline-flex items-center rounded-full border border-indigo-400/30 bg-indigo-500/10 px-3 py-0.5 text-[11px] font-semibold uppercase tracking-wider text-indigo-300">
            Internal Staff Console
          </div>
          <h1 className="mt-2 text-2xl font-semibold tracking-tight text-slate-50">
            Veltro Operations
          </h1>
          <p className="mt-1.5 text-sm text-slate-400">
            Isolated staff RBAC session · Every action audited with actor &amp; request ID
          </p>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            loginMutation.mutate();
          }}
          className="rounded-2xl border border-indigo-500/20 bg-[#0D1322] p-6 shadow-elevated sm:p-7"
        >
          <div className="space-y-4">
            <div>
              <label htmlFor="ops-email" className="block text-xs font-medium uppercase tracking-wider text-slate-400">
                Corporate Email
              </label>
              <input
                id="ops-email"
                type="email"
                autoComplete="email"
                placeholder="staff@veltro.exchange"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                className="mt-1.5 min-h-[46px] w-full rounded-xl border border-slate-800 bg-brand-ops-navy px-3.5 text-slate-100 placeholder-slate-500 transition focus:border-indigo-400"
              />
            </div>
            <div>
              <label htmlFor="ops-pw" className="block text-xs font-medium uppercase tracking-wider text-slate-400">
                Password
              </label>
              <div className="relative mt-1.5">
                <input
                  id="ops-pw"
                  type={showPw ? 'text' : 'password'}
                  autoComplete="current-password"
                  placeholder="Enter staff password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                  className="min-h-[46px] w-full rounded-xl border border-slate-800 bg-brand-ops-navy pl-3.5 pr-12 text-slate-100 placeholder-slate-500 transition focus:border-indigo-400"
                />
                <button
                  type="button"
                  onClick={() => setShowPw((v) => !v)}
                  aria-label={showPw ? 'Hide password' : 'Show password'}
                  className="absolute right-0.5 top-0.5 flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg text-slate-400 hover:bg-slate-800"
                >
                  {showPw ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </div>

            {loginMutation.error && (
              <div
                role="alert"
                className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-sm text-rose-300"
              >
                {loginMutation.error instanceof Error
                  ? loginMutation.error.message
                  : 'Authentication failed'}
              </div>
            )}

            <button
              type="submit"
              disabled={loginMutation.isPending}
              className="flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-4 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400 disabled:opacity-50"
            >
              {loginMutation.isPending ? 'Authenticating...' : 'Sign In to Operations'}
              <ArrowRight className="h-4 w-4" />
            </button>
          </div>
        </form>

        <div className="flex items-center justify-between text-xs text-slate-400">
          <Link href="/" className="inline-flex min-h-[44px] items-center transition hover:text-slate-100">
            ← Back to Veltro
          </Link>
          <Link href="/login" className="inline-flex min-h-[44px] items-center font-medium text-emerald-400 hover:text-emerald-300">
            Member Sign In →
          </Link>
        </div>
      </div>
    </div>
  );
}
