'use client';

import React, { Suspense, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { Eye, EyeOff } from 'lucide-react';
import { apiFetch, setStoredToken } from '@/lib/api-client';

const registerSchema = z
  .object({
    display_name: z.string().min(2, 'Enter your full name'),
    email: z.string().trim().email('Enter a valid email address'),
    password: z.string().min(8, 'Password must be at least 8 characters'),
    confirm_password: z.string().min(1, 'Confirm your password'),
  })
  .refine((d) => d.password === d.confirm_password, {
    message: 'Passwords do not match',
    path: ['confirm_password'],
  });

function safeReturnTo(raw: string | null): string {
  if (raw && raw.startsWith('/') && !raw.startsWith('//') && !raw.startsWith('/\\')) {
    return raw;
  }
  return '/buy';
}

function RegisterContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const returnTo = safeReturnTo(searchParams.get('returnTo'));
  const queryClient = useQueryClient();
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [showConfirmPw, setShowConfirmPw] = useState(false);
  const [consentAccepted, setConsentAccepted] = useState(false);
  const [formErr, setFormErr] = useState<string | null>(null);

  const registerMutation = useMutation({
    mutationFn: (payload: { display_name: string; email: string; password: string }) =>
      apiFetch<{ access_token: string }>('/v1/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          ...payload,
          email: payload.email.trim().toLowerCase(),
          consent_version: '2026-12-v1',
        }),
      }),
    onSuccess: (res) => {
      setStoredToken('member', res.access_token);
      void queryClient.invalidateQueries({ queryKey: ['member'] });
      router.push('/account#bank-methods');
    },
  });

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setFormErr(null);
    if (!consentAccepted) {
      setFormErr('Accept terms & consent version 2026-12-v1 to continue.');
      return;
    }
    const parsed = registerSchema.safeParse({
      display_name: displayName,
      email,
      password,
      confirm_password: confirmPassword,
    });
    if (!parsed.success) {
      setFormErr(parsed.error.errors[0]?.message ?? 'Invalid details');
      return;
    }
    registerMutation.mutate({
      display_name: parsed.data.display_name,
      email: parsed.data.email,
      password: parsed.data.password,
    });
  }

  const errMsg =
    formErr ?? (registerMutation.error instanceof Error ? registerMutation.error.message : null);

  return (
    <div className="flex min-h-screen flex-col justify-center bg-black px-4 py-10 text-[#EAECEF]">
      <div className="mx-auto w-full max-w-md space-y-6">
        <div className="text-center">
          <Link href="/" className="inline-flex min-h-[44px] items-center gap-2.5 text-white">
            <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#0ECB81] font-mono text-sm font-black text-black">
              VL
            </span>
            <span className="text-2xl font-bold tracking-tight">Veltro</span>
          </Link>
          <h1 className="mt-4 text-2xl font-bold tracking-tight text-white">
            Create Account
          </h1>
          <p className="mt-1 text-sm text-[#848E9C]">
            Quick email &amp; password signup — add UPI or bank details next
          </p>
        </div>

        <form
          onSubmit={handleSubmit}
          className="space-y-4 rounded-2xl border border-[#1E2329] bg-[#0B0E11] p-6"
        >
          <div>
            <label htmlFor="reg-name" className="block text-xs font-semibold uppercase tracking-wider text-[#848E9C]">
              Full Name
            </label>
            <input
              id="reg-name"
              type="text"
              placeholder="Your full name"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              required
              className="mt-1.5 min-h-[44px] w-full rounded-xl border border-[#1E2329] bg-[#14181D] px-3 text-white placeholder-[#5E6673] focus:border-[#0ECB81]"
            />
          </div>

          <div>
            <label htmlFor="reg-email" className="block text-xs font-semibold uppercase tracking-wider text-[#848E9C]">
              Email Address
            </label>
            <input
              id="reg-email"
              type="email"
              autoComplete="email"
              placeholder="you@gmail.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              className="mt-1.5 min-h-[44px] w-full rounded-xl border border-[#1E2329] bg-[#14181D] px-3 text-white placeholder-[#5E6673] focus:border-[#0ECB81]"
            />
          </div>

          <div>
            <label htmlFor="reg-pw" className="block text-xs font-semibold uppercase tracking-wider text-[#848E9C]">
              Password (min 8 chars)
            </label>
            <div className="relative mt-1.5">
              <input
                id="reg-pw"
                type={showPw ? 'text' : 'password'}
                autoComplete="new-password"
                placeholder="Create a strong password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                minLength={8}
                className="min-h-[44px] w-full rounded-xl border border-[#1E2329] bg-[#14181D] pl-3 pr-11 text-white placeholder-[#5E6673] focus:border-[#0ECB81]"
              />
              <button
                type="button"
                onClick={() => setShowPw((v) => !v)}
                aria-label={showPw ? 'Hide password' : 'Show password'}
                className="absolute right-0.5 top-0 flex min-h-[44px] min-w-[40px] items-center justify-center rounded-lg text-[#848E9C] hover:text-white"
              >
                {showPw ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
          </div>

          <div>
            <label htmlFor="reg-confirm-pw" className="block text-xs font-semibold uppercase tracking-wider text-[#848E9C]">
              Confirm Password
            </label>
            <div className="relative mt-1.5">
              <input
                id="reg-confirm-pw"
                type={showConfirmPw ? 'text' : 'password'}
                autoComplete="new-password"
                placeholder="Re-enter your password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                required
                minLength={8}
                className="min-h-[44px] w-full rounded-xl border border-[#1E2329] bg-[#14181D] pl-3 pr-11 text-white placeholder-[#5E6673] focus:border-[#0ECB81]"
              />
              <button
                type="button"
                onClick={() => setShowConfirmPw((v) => !v)}
                aria-label={showConfirmPw ? 'Hide confirm password' : 'Show confirm password'}
                className="absolute right-0.5 top-0 flex min-h-[44px] min-w-[40px] items-center justify-center rounded-lg text-[#848E9C] hover:text-white"
              >
                {showConfirmPw ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
            {confirmPassword && password !== confirmPassword && (
              <p className="mt-1 text-xs font-medium text-rose-400">Passwords do not match</p>
            )}
          </div>

          <label className="flex min-h-[44px] items-start gap-2.5 pt-1 text-sm text-[#EAECEF]">
            <input
              type="checkbox"
              checked={consentAccepted}
              onChange={(e) => setConsentAccepted(e.target.checked)}
              className="mt-1 h-4 w-4 accent-[#0ECB81]"
            />
            <span className="text-xs text-[#848E9C]">
              I accept Veltro P2P Marketplace Terms (consent{' '}
              <code className="font-mono text-[#0ECB81]">2026-12-v1</code>).
            </span>
          </label>

          {errMsg && (
            <div role="alert" className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-sm font-medium text-rose-300">
              {errMsg}
            </div>
          )}

          <button
            type="submit"
            disabled={registerMutation.isPending}
            className="min-h-[48px] w-full rounded-xl bg-[#0ECB81] px-4 text-sm font-bold text-black transition hover:bg-[#16D98F] disabled:opacity-50"
          >
            {registerMutation.isPending ? 'Creating account...' : 'Create Account'}
          </button>

          <p className="text-center text-sm text-[#848E9C]">
            Already registered?{' '}
            <Link
              href={returnTo !== '/buy' ? `/login?returnTo=${encodeURIComponent(returnTo)}` : '/login'}
              className="font-semibold text-[#0ECB81] hover:underline"
            >
              Sign in
            </Link>
          </p>
        </form>
      </div>
    </div>
  );
}

export default function RegisterPage() {
  return (
    <Suspense fallback={<div className="p-8 text-center text-[#848E9C]">Loading registration...</div>}>
      <RegisterContent />
    </Suspense>
  );
}
