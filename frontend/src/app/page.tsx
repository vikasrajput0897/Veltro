import Link from 'next/link';
import {
  ShieldCheck,
  ArrowRight,
  Lock,
  CheckCircle2,
  Clock,
  QrCode,
  Scale,
} from 'lucide-react';
import { AppFooter } from '@/components/AppFooter';

export default function LandingPage() {
  return (
    <div className="flex min-h-screen flex-col bg-brand-canvas text-brand-ink">
      {/* Minimalist Top Bar */}
      <header className="sticky top-0 z-40 border-b border-brand-border bg-[#090B0E]/90 backdrop-blur-md">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between px-4 lg:px-8">
          <Link href="/" className="flex min-h-[44px] items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/15 font-mono text-sm font-bold text-emerald-300">
              VL
            </div>
            <div>
              <div className="text-base font-semibold tracking-tight text-slate-100">Veltro</div>
              <div className="text-[11px] font-medium text-emerald-400">
                USDT TRC-20 ↔ INR P2P
              </div>
            </div>
          </Link>

          <nav className="hidden items-center gap-7 text-sm font-medium text-brand-muted md:flex">
            <a href="#how-it-works" className="transition hover:text-slate-100">
              Settlement Flow
            </a>
            <Link href="/buy" className="transition hover:text-slate-100">
              P2P Market
            </Link>
            <a href="#security" className="transition hover:text-slate-100">
              Security
            </a>
            <Link href="/ops/login" className="transition hover:text-slate-100">
              Ops Console
            </Link>
          </nav>

          <div className="flex items-center gap-2.5">
            <Link
              href="/login"
              className="inline-flex min-h-[44px] items-center rounded-xl border border-brand-border bg-brand-surface px-4 text-sm font-medium text-slate-200 transition hover:bg-brand-elevated"
            >
              Sign In
            </Link>
            <Link
              href="/register"
              className="hidden min-h-[44px] items-center rounded-xl bg-emerald-500 px-4 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400 sm:inline-flex"
            >
              Get Started
            </Link>
          </div>
        </div>
      </header>

      {/* Hero Section */}
      <section className="border-b border-brand-border bg-hero-grid">
        <div className="mx-auto max-w-6xl px-4 py-16 lg:px-8 lg:py-24">
          <div className="grid gap-12 lg:grid-cols-12 lg:items-center">
            <div className="space-y-6 lg:col-span-7">
              <span className="inline-flex items-center gap-2 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-3.5 py-1.5 text-xs font-medium text-emerald-300">
                <Lock className="h-3.5 w-3.5" />
                Zero Platform Fiat Custody · Atomic TRC-20 Escrow
              </span>
              <h1 className="text-3xl font-semibold tracking-tight text-slate-50 sm:text-5xl sm:leading-[1.12]">
                Buy &amp; sell USDT directly with Indian bank rails.
              </h1>
              <p className="max-w-xl text-base leading-relaxed text-brand-muted sm:text-lg">
                Browse verified P2P sellers and buyers, lock TRC-20 USDT in deterministic escrow, transfer
                IMPS/UPI directly between verified banks, and authorize release with bound 2FA.
              </p>

              <div className="flex flex-wrap gap-3 pt-1">
                <Link
                  href="/buy"
                  className="inline-flex min-h-[48px] items-center gap-2 rounded-xl bg-emerald-500 px-6 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400"
                >
                  Buy USDT
                  <ArrowRight className="h-4 w-4" />
                </Link>
                <Link
                  href="/sell"
                  className="inline-flex min-h-[48px] items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-6 text-sm font-semibold text-emerald-300 transition hover:bg-emerald-500/20"
                >
                  Sell USDT
                </Link>
                <Link
                  href="/login"
                  className="inline-flex min-h-[48px] items-center rounded-xl border border-brand-border bg-brand-surface px-6 text-sm font-medium text-slate-200 transition hover:bg-brand-elevated"
                >
                  Member Sign In
                </Link>
              </div>

              <div className="grid grid-cols-3 gap-6 border-t border-brand-border pt-7">
                <div>
                  <div className="font-mono text-2xl font-semibold text-slate-100 tabular-nums">
                    0%
                  </div>
                  <div className="mt-0.5 text-xs text-brand-muted">INR held on platform</div>
                </div>
                <div>
                  <div className="font-mono text-2xl font-semibold text-emerald-400 tabular-nums">
                    30s
                  </div>
                  <div className="mt-0.5 text-xs text-brand-muted">Locked rate window</div>
                </div>
                <div>
                  <div className="font-mono text-2xl font-semibold text-slate-100 tabular-nums">
                    19 conf
                  </div>
                  <div className="mt-0.5 text-xs text-brand-muted">TRON finality gate</div>
                </div>
              </div>
            </div>

            <div className="lg:col-span-5">
              <div className="rounded-2xl border border-brand-border bg-brand-surface p-6 shadow-elevated">
                <div className="flex items-center justify-between border-b border-brand-border pb-4">
                  <div>
                    <div className="text-[11px] font-semibold uppercase tracking-wider text-emerald-400">
                      Locked Quote Breakdown
                    </div>
                    <div className="mt-0.5 text-sm font-medium text-slate-100">
                      Verified Buyer · UPI &amp; IMPS
                    </div>
                  </div>
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-1 font-mono text-xs font-medium text-emerald-300 tabular-nums">
                    <Clock className="h-3.5 w-3.5" />
                    30s Lock
                  </span>
                </div>

                <div className="mt-5 space-y-3 text-sm">
                  <div className="flex items-center justify-between">
                    <span className="text-brand-muted">Sell Quantity</span>
                    <span className="font-mono font-medium text-slate-100 tabular-nums">100.00 USDT</span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-brand-muted">Fixed Rate</span>
                    <span className="font-mono font-medium text-emerald-400 tabular-nums">
                      ₹90.00 / USDT
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-brand-muted">Seller Fee (0.50%)</span>
                    <span className="font-mono text-slate-300 tabular-nums">0.50 USDT</span>
                  </div>
                  <div className="flex items-center justify-between border-t border-brand-border pt-3">
                    <span className="font-medium text-slate-200">Total Escrow Required</span>
                    <span className="font-mono font-semibold text-slate-100 tabular-nums">
                      100.50 USDT
                    </span>
                  </div>
                </div>

                <div className="mt-5 flex items-center justify-between rounded-xl border border-emerald-500/25 bg-emerald-500/10 p-4">
                  <div>
                    <div className="text-xs font-medium text-emerald-300">Expected Direct INR</div>
                    <div className="mt-0.5 font-mono text-2xl font-semibold text-slate-50 tabular-nums">
                      ₹9,000.00
                    </div>
                  </div>
                  <ShieldCheck className="h-7 w-7 text-emerald-400" />
                </div>

                <div className="mt-4 flex items-center justify-between text-xs text-brand-muted">
                  <span className="inline-flex items-center gap-1.5">
                    <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
                    KYC &amp; Name-Matched Bank
                  </span>
                  <span className="font-mono text-slate-300">Zero-Sum Ledger</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Settlement Steps */}
      <section id="how-it-works" className="border-b border-brand-border bg-[#0C0F14] py-16">
        <div className="mx-auto max-w-6xl px-4 lg:px-8">
          <div className="max-w-2xl">
            <div className="text-xs font-semibold uppercase tracking-wider text-emerald-400">
              Settlement Flow
            </div>
            <h2 className="mt-1.5 text-2xl font-semibold tracking-tight text-slate-100 sm:text-3xl">
              Minimal risk at every handoff
            </h2>
          </div>

          <div className="mt-8 grid gap-4 md:grid-cols-4">
            {[
              {
                step: '01',
                title: 'Verify Identity & Bank QR',
                desc: 'Complete KYC and bind your bank account via ₹1 Reverse Penny Drop QR matching.',
              },
              {
                step: '02',
                title: 'Lock 30-Second Quote',
                desc: 'Choose the highest net INR buyer bid and lock principal + fee atomically.',
              },
              {
                step: '03',
                title: 'Direct INR Bank Credit',
                desc: 'Buyer remits INR directly to your account via UPI, IMPS, or NEFT with UTR.',
              },
              {
                step: '04',
                title: 'Confirm & Release 2FA',
                desc: 'Verify settled funds inside your bank statement and authorize release with 2FA.',
              },
            ].map((item) => (
              <div
                key={item.step}
                className="rounded-2xl border border-brand-border bg-brand-surface p-5"
              >
                <div className="font-mono text-xs font-semibold text-emerald-400">{item.step}</div>
                <h3 className="mt-2 font-semibold text-slate-100">{item.title}</h3>
                <p className="mt-1.5 text-sm leading-relaxed text-brand-muted">{item.desc}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Three Security Pillars */}
      <main id="security" className="mx-auto w-full max-w-6xl flex-1 px-4 py-16 lg:px-8">
        <div className="grid gap-5 md:grid-cols-3">
          <div className="rounded-2xl border border-brand-border bg-brand-surface p-6 transition hover:border-[#2A3548]">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-emerald-500/25 bg-emerald-500/10 text-emerald-300">
              <Lock className="h-5 w-5" />
            </div>
            <h2 className="mt-4 text-base font-semibold text-slate-100">Atomic Custody Escrow</h2>
            <p className="mt-2 text-sm leading-relaxed text-brand-muted">
              Row-locked transactions reserve USDT + fee inside a double-entry PostgreSQL ledger
              before revealing seller bank instructions.
            </p>
          </div>
          <div className="rounded-2xl border border-brand-border bg-brand-surface p-6 transition hover:border-[#2A3548]">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-emerald-500/25 bg-emerald-500/10 text-emerald-300">
              <QrCode className="h-5 w-5" />
            </div>
            <h2 className="mt-4 text-base font-semibold text-slate-100">₹1 RPD Verified Bank Rails</h2>
            <p className="mt-2 text-sm leading-relaxed text-brand-muted">
              Account ownership is confirmed via ₹1 Reverse Penny Drop QR matched against KYC
              identity. Buyers remit INR straight to your bank.
            </p>
          </div>
          <div className="rounded-2xl border border-brand-border bg-brand-surface p-6 transition hover:border-[#2A3548]">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-emerald-500/25 bg-emerald-500/10 text-emerald-300">
              <Scale className="h-5 w-5" />
            </div>
            <h2 className="mt-4 text-base font-semibold text-slate-100">Dual-Control Ops &amp; Audit</h2>
            <p className="mt-2 text-sm leading-relaxed text-brand-muted">
              Isolated staff RBAC, AES-256-GCM encrypted dispute evidence in PostgreSQL, two-person
              case approval, and immutable UTC/IST receipts.
            </p>
          </div>
        </div>
      </main>

      <AppFooter variant="dark" />
    </div>
  );
}
