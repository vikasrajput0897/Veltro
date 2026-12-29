'use client';

import React, { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { apiFetch, setStoredToken } from '@/lib/api-client';

const registerSchema = z.object({
  display_name: z.string().min(2, 'Enter your full legal name'),
  phone: z.string().regex(/^\+?[1-9]\d{7,14}$/, 'Enter valid phone number with country code'),
  phone_otp: z.string().regex(/^\d{6}$/, 'Enter 6-digit OTP'),
  password: z.string().min(8, 'Password must be at least 8 characters'),
});

export default function RegisterPage() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [displayName, setDisplayName] = useState('');
  const [phone, setPhone] = useState('+91');
  const [phoneOtp, setPhoneOtp] = useState('');
  const [password, setPassword] = useState('');
  const [consentAccepted, setConsentAccepted] = useState(false);
  const [otpNotice, setOtpNotice] = useState<string | null>(null);
  const [formErr, setFormErr] = useState<string | null>(null);

  const sendOtpMutation = useMutation({
    mutationFn: (phoneNumber: string) =>
      apiFetch<{ sent: boolean; sandbox_hint?: string }>('/v1/auth/otp/send', {
        method: 'POST',
        body: JSON.stringify({ phone: phoneNumber }),
      }),
    onSuccess: (res) => {
      setFormErr(null);
      setOtpNotice(res.sandbox_hint ? `Verification code sent (${res.sandbox_hint}).` : 'Verification code sent to your phone.');
    },
    onError: (e) => setFormErr(e instanceof Error ? e.message : 'Unable to send OTP'),
  });

  const registerMutation = useMutation({
    mutationFn: (payload: z.infer<typeof registerSchema>) =>
      apiFetch<{ access_token: string }>('/v1/auth/register', {
        method: 'POST',
        body: JSON.stringify({ ...payload, consent_version: '2026-12-v1' }),
      }),
    onSuccess: (res) => {
      setStoredToken('member', res.access_token);
      void queryClient.invalidateQueries({ queryKey: ['member'] });
      router.push('/home');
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
      phone,
      phone_otp: phoneOtp,
      password,
    });
    if (!parsed.success) {
      setFormErr(parsed.error.errors[0]?.message ?? 'Invalid details');
      return;
    }
    registerMutation.mutate(parsed.data);
  }

  const errMsg =
    formErr ?? (registerMutation.error instanceof Error ? registerMutation.error.message : null);

  return (
    <div className="flex min-h-screen flex-col justify-center bg-brand-canvas px-4 py-10 text-brand-ink">
      <div className="mx-auto w-full max-w-md space-y-6">
        <div className="text-center">
          <Link href="/" className="inline-flex min-h-[44px] items-center gap-2.5 text-slate-100">
            <span className="flex h-10 w-10 items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/15 font-mono text-sm font-bold text-emerald-300">
              VL
            </span>
            <span className="text-2xl font-semibold tracking-tight">Veltro</span>
          </Link>
          <h1 className="mt-4 text-2xl font-semibold tracking-tight text-slate-50">
            Create Member Account
          </h1>
          <p className="mt-1 text-sm text-brand-muted">
            Verified P2P USDT-to-INR marketplace onboarding
          </p>
        </div>

        <form
          onSubmit={handleSubmit}
          className="space-y-4 rounded-2xl border border-brand-border bg-brand-surface p-6 shadow-elevated"
        >
          <div>
            <label htmlFor="reg-name" className="block text-xs font-medium uppercase tracking-wider text-brand-muted">
              Full Legal Name (matches KYC &amp; bank)
            </label>
            <input
              id="reg-name"
              type="text"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              required
              className="mt-1.5 min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-3 text-slate-100 placeholder-slate-500 focus:border-emerald-500"
            />
          </div>
          <div>
            <label htmlFor="reg-phone" className="block text-xs font-medium uppercase tracking-wider text-brand-muted">
              Phone Number (E.164)
            </label>
            <div className="mt-1.5 flex gap-2">
              <input
                id="reg-phone"
                type="tel"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                required
                className="min-h-[44px] flex-1 rounded-xl border border-brand-border bg-brand-elevated px-3 text-slate-100 placeholder-slate-500 focus:border-emerald-500"
              />
              <button
                type="button"
                onClick={() => sendOtpMutation.mutate(phone)}
                disabled={sendOtpMutation.isPending}
                className="min-h-[44px] rounded-xl border border-brand-border bg-brand-elevated px-3 text-xs font-medium text-slate-200 transition hover:bg-[#1F2735]"
              >
                {sendOtpMutation.isPending ? 'Sending...' : 'Send Code'}
              </button>
            </div>
            {otpNotice && (
              <p className="mt-1.5 text-xs font-medium text-emerald-400">{otpNotice}</p>
            )}
          </div>
          <div>
            <label htmlFor="reg-otp" className="block text-xs font-medium uppercase tracking-wider text-brand-muted">
              Phone Verification Code
            </label>
            <input
              id="reg-otp"
              type="text"
              maxLength={6}
              placeholder="6-digit OTP code"
              value={phoneOtp}
              onChange={(e) => setPhoneOtp(e.target.value)}
              required
              className="mt-1.5 min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-3 font-mono text-slate-100 placeholder-slate-500 focus:border-emerald-500"
            />
          </div>
          <div>
            <label htmlFor="reg-pw" className="block text-xs font-medium uppercase tracking-wider text-brand-muted">
              Password (min 8 chars)
            </label>
            <input
              id="reg-pw"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              className="mt-1.5 min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-3 text-slate-100 placeholder-slate-500 focus:border-emerald-500"
            />
          </div>

          <label className="flex min-h-[44px] items-start gap-2.5 pt-1 text-sm text-slate-300">
            <input
              type="checkbox"
              checked={consentAccepted}
              onChange={(e) => setConsentAccepted(e.target.checked)}
              className="mt-1 h-5 w-5 rounded border-brand-border bg-brand-elevated accent-emerald-500"
            />
            <span>
              I accept Veltro P2P Marketplace Terms (consent version{' '}
              <code className="font-mono text-xs text-emerald-300">2026-12-v1</code>).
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
            className="min-h-[48px] w-full rounded-xl bg-emerald-500 px-4 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400 disabled:opacity-50"
          >
            {registerMutation.isPending ? 'Creating account...' : 'Register'}
          </button>

          <p className="text-center text-sm text-brand-muted">
            Already registered?{' '}
            <Link href="/login" className="font-medium text-emerald-400 hover:text-emerald-300">
              Sign in
            </Link>
          </p>
        </form>
      </div>
    </div>
  );
}
