import Link from 'next/link';

export default function NotFound() {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-brand-canvas px-4 text-center text-brand-ink">
      <div className="max-w-md space-y-4 rounded-2xl border border-brand-border bg-brand-surface p-8">
        <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/15 font-mono text-sm font-bold text-emerald-300">
          VL
        </div>
        <h1 className="text-2xl font-semibold tracking-tight text-slate-100">Page Not Found</h1>
        <p className="text-sm text-brand-muted">
          The Veltro route you requested does not exist or has moved.
        </p>
        <div className="flex flex-wrap justify-center gap-3 pt-2">
          <Link
            href="/home"
            className="inline-flex min-h-[44px] items-center rounded-xl bg-emerald-500 px-5 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400"
          >
            Member Dashboard
          </Link>
          <Link
            href="/sell"
            className="inline-flex min-h-[44px] items-center rounded-xl border border-brand-border bg-brand-elevated px-5 text-sm font-medium text-slate-200 transition hover:bg-[#1F2735]"
          >
            Sell Market
          </Link>
        </div>
      </div>
    </div>
  );
}
