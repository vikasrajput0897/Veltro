'use client';

import React from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';

export interface PaginationMeta {
  page: number;
  limit: number;
  total: number;
  total_pages: number;
  has_next: boolean;
  has_prev: boolean;
}

export function PaginationBar({
  pagination,
  onPageChange,
  isFetching = false,
  itemLabel = 'items',
}: {
  pagination?: PaginationMeta | null;
  onPageChange: (nextPage: number) => void;
  isFetching?: boolean;
  itemLabel?: string;
}) {
  if (!pagination || pagination.total === 0) return null;
  const { page, limit, total, total_pages, has_prev, has_next } = pagination;
  if (total_pages <= 1 && total <= limit) return null;

  const start = (page - 1) * limit + 1;
  const end = Math.min(total, page * limit);

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#1E2329] px-4 py-3 text-xs text-[#848E9C]">
      <div className="tabular-nums">
        Showing <strong className="text-white">{start}–{end}</strong> of{' '}
        <strong className="text-white">{total}</strong> {itemLabel}
      </div>

      <div className="flex items-center gap-2">
        <button
          type="button"
          disabled={!has_prev || isFetching}
          onClick={() => onPageChange(Math.max(1, page - 1))}
          className="inline-flex min-h-[36px] items-center gap-1 rounded-lg border border-[#1E2329] bg-[#14181D] px-3 font-semibold text-white transition hover:border-[#0ECB81]/50 hover:text-[#0ECB81] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <ChevronLeft className="h-3.5 w-3.5" />
          Prev
        </button>

        <span className="min-w-[84px] text-center font-mono text-[11px] font-semibold text-white tabular-nums">
          Page <span className="text-[#0ECB81]">{page}</span> / {total_pages}
        </span>

        <button
          type="button"
          disabled={!has_next || isFetching}
          onClick={() => onPageChange(Math.min(total_pages, page + 1))}
          className="inline-flex min-h-[36px] items-center gap-1 rounded-lg border border-[#1E2329] bg-[#14181D] px-3 font-semibold text-white transition hover:border-[#0ECB81]/50 hover:text-[#0ECB81] disabled:cursor-not-allowed disabled:opacity-40"
        >
          Next
          <ChevronRight className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}
