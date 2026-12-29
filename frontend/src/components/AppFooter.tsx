import React from 'react';
import Link from 'next/link';
import { Lock, ShieldCheck, Globe } from 'lucide-react';

export function AppFooter({ variant = 'dark' }: { variant?: 'light' | 'dark' | 'ops' }) {
  const isOps = variant === 'ops';

  return (
    <footer
      className={
        isOps
          ? 'border-t border-slate-800/80 bg-brand-ops-navy text-slate-400'
          : 'border-t border-brand-border bg-[#0C0F14] text-brand-muted'
      }
    >
      <div className="mx-auto max-w-6xl px-4 py-10 lg:px-8">
        <div className="grid gap-8 sm:grid-cols-2 lg:grid-cols-12">
          <div className="space-y-3 lg:col-span-5">
            <div className="flex items-center gap-2.5">
              <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-emerald-500/30 bg-emerald-500/15 font-mono text-xs font-bold text-emerald-300">
                VL
              </span>
              <div>
                <div className="text-sm font-semibold tracking-tight text-slate-100">Veltro</div>
                <div className="text-[11px] font-medium text-emerald-400">
                  P2P USDT (TRC-20) ↔ INR Marketplace
                </div>
              </div>
            </div>
            <p className="max-w-sm text-xs leading-relaxed text-slate-400">
              Non-custodial INR settlement with atomic TRON TRC-20 escrow, Reverse Penny Drop ₹1
              bank verification, double-entry zero-sum ledgers, and dual-control dispute resolution.
            </p>
            <div className="inline-flex items-center gap-2 rounded-full border border-emerald-500/20 bg-emerald-500/10 px-3 py-1 text-[11px] font-medium text-emerald-300">
              <Lock className="h-3 w-3" />
              No Platform Fiat Custody · Direct Bank / UPI Settlement
            </div>
          </div>

          <div className="space-y-2.5 lg:col-span-3">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-300">
              Marketplace
            </div>
            <ul className="space-y-2 text-xs">
              <li>
                <Link href="/sell" className="transition hover:text-slate-100">
                  Browse Live Bids (/sell)
                </Link>
              </li>
              <li>
                <Link href="/home" className="transition hover:text-slate-100">
                  Member Dashboard (/home)
                </Link>
              </li>
              <li>
                <Link href="/wallet" className="transition hover:text-slate-100">
                  Custody Wallet &amp; Ledger (/wallet)
                </Link>
              </li>
              <li>
                <Link href="/orders" className="transition hover:text-slate-100">
                  Escrow Orders (/orders)
                </Link>
              </li>
              <li>
                <Link href="/account" className="transition hover:text-slate-100">
                  KYC &amp; Bank Verification (/account)
                </Link>
              </li>
            </ul>
          </div>

          <div className="space-y-2.5 lg:col-span-4">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-300">
              Operations &amp; Security
            </div>
            <ul className="space-y-2 text-xs">
              <li>
                <Link href="/login" className="transition hover:text-slate-100">
                  Member Sign In
                </Link>
              </li>
              <li>
                <Link href="/register" className="transition hover:text-slate-100">
                  Create Verified Account
                </Link>
              </li>
              <li>
                <Link href="/ops/login" className="transition hover:text-slate-100">
                  Staff Operations Console (/ops)
                </Link>
              </li>
            </ul>
            <div className="mt-3 rounded-xl border border-brand-border bg-brand-surface p-3 text-[11px] leading-relaxed text-slate-400">
              <div className="flex items-center gap-1.5 font-medium text-slate-200">
                <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
                Release Security Reminder
              </div>
              Always confirm settled INR credit and matched payer name inside your own banking app
              before releasing USDT.
            </div>
          </div>
        </div>

        <div className="mt-8 flex flex-wrap items-center justify-between gap-3 border-t border-brand-border pt-5 text-[11px] text-slate-500">
          <div>
            © {new Date().getFullYear()} Veltro P2P Exchange · Integer Paise &amp; Micro-USDT Ledger
          </div>
          <div className="flex flex-wrap items-center gap-4">
            <span className="inline-flex items-center gap-1">
              <Globe className="h-3.5 w-3.5 text-emerald-400" />
              UTC &amp; IST Audit Timestamps
            </span>
            <span>AES-256-GCM Field Encryption</span>
            <span>FIU-IND VDA Launch Gated</span>
          </div>
        </div>
      </div>
    </footer>
  );
}
