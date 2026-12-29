'use client';

import React, { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { ShieldAlert, X } from 'lucide-react';
import { apiFetch } from '@/lib/api-client';

export function ChallengeModal({
  open,
  purpose,
  orderId,
  title,
  description,
  onClose,
  onVerified,
}: {
  open: boolean;
  purpose: 'RELEASE_ORDER' | 'WITHDRAWAL' | 'CHANGE_BANK_METHOD';
  orderId?: string;
  title: string;
  description: string;
  onClose: () => void;
  onVerified: (challengeId: string) => void;
}) {
  const [method, setMethod] = useState<'TOTP' | 'PASSKEY_SIM'>('TOTP');
  const [code, setCode] = useState('');

  const verifyMutation = useMutation({
    mutationFn: () =>
      apiFetch<{ challenge_id: string }>('/v1/auth/challenges', {
        method: 'POST',
        body: JSON.stringify({
          purpose,
          order_id: orderId,
          method,
          verification_code: method === 'TOTP' ? code : undefined,
        }),
      }),
    onSuccess: (res) => {
      setCode('');
      onVerified(res.challenge_id);
    },
  });

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="challenge-modal-title"
    >
      <div className="w-full max-w-md rounded-2xl border border-brand-border bg-brand-surface p-6 shadow-elevated">
        <div className="flex items-start justify-between gap-4">
          <div className="flex items-center gap-2.5 text-slate-100">
            <ShieldAlert className="h-5 w-5 text-emerald-400" />
            <h2 id="challenge-modal-title" className="text-lg font-semibold tracking-tight">
              {title}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close security challenge"
            className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl text-brand-muted transition hover:bg-brand-elevated hover:text-slate-100"
          >
            <X className="h-5 w-5" />
          </button>
        </div>
        <p className="mt-2 text-sm text-brand-muted">{description}</p>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            verifyMutation.mutate();
          }}
          className="mt-5 space-y-4"
        >
          <div className="grid grid-cols-2 gap-2 rounded-xl border border-brand-border bg-brand-canvas p-1">
            <button
              type="button"
              onClick={() => setMethod('TOTP')}
              className={`min-h-[44px] rounded-lg text-sm font-medium transition ${
                method === 'TOTP'
                  ? 'bg-brand-elevated text-emerald-300 ring-1 ring-emerald-500/30'
                  : 'text-brand-muted hover:text-slate-200'
              }`}
            >
              Authenticator Code
            </button>
            <button
              type="button"
              onClick={() => setMethod('PASSKEY_SIM')}
              className={`min-h-[44px] rounded-lg text-sm font-medium transition ${
                method === 'PASSKEY_SIM'
                  ? 'bg-brand-elevated text-emerald-300 ring-1 ring-emerald-500/30'
                  : 'text-brand-muted hover:text-slate-200'
              }`}
            >
              Passkey Prompt
            </button>
          </div>

          {method === 'TOTP' ? (
            <div>
              <label htmlFor="totp-challenge" className="block text-xs font-medium uppercase tracking-wider text-brand-muted">
                6-digit Authenticator Code
              </label>
              <input
                id="totp-challenge"
                type="text"
                inputMode="numeric"
                maxLength={6}
                placeholder="000000"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                required
                className="mt-1.5 min-h-[44px] w-full rounded-xl border border-brand-border bg-brand-elevated px-3 font-mono text-base tracking-widest text-slate-100 placeholder-slate-500 tabular-nums focus:border-emerald-500"
              />
            </div>
          ) : (
            <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/10 p-3.5 text-sm text-emerald-200">
              Passkey assertion bound to your account{orderId ? ' & order' : ''}.
            </div>
          )}

          {verifyMutation.error && (
            <div
              role="alert"
              className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-sm font-medium text-rose-300"
            >
              {verifyMutation.error instanceof Error
                ? verifyMutation.error.message
                : 'Verification failed'}
            </div>
          )}

          <div className="flex gap-3 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="min-h-[44px] flex-1 rounded-xl border border-brand-border bg-brand-elevated px-4 text-sm font-medium text-slate-200 transition hover:bg-[#1F2735]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={verifyMutation.isPending}
              className="min-h-[44px] flex-1 rounded-xl bg-emerald-500 px-4 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400 disabled:opacity-50"
            >
              {verifyMutation.isPending ? 'Verifying...' : 'Verify & Continue'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
