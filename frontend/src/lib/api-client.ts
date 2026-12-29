'use client';

import { useEffect, useState } from 'react';

const rawApiBase = (process.env.NEXT_PUBLIC_API_URL ?? '/').trim();
export const API_BASE_URL =
  rawApiBase === '/' ? '' : rawApiBase.replace(/\/+$/, '');

const MEMBER_TOKEN_KEY = 'vl_member_access_token';
const STAFF_TOKEN_KEY = 'vl_staff_access_token';

export function setStoredToken(scope: 'member' | 'ops', token: string | null) {
  if (typeof window === 'undefined') return;
  const key = scope === 'ops' ? STAFF_TOKEN_KEY : MEMBER_TOKEN_KEY;
  if (token) window.sessionStorage.setItem(key, token);
  else window.sessionStorage.removeItem(key);
}

export function getStoredToken(scope: 'member' | 'ops'): string | null {
  if (typeof window === 'undefined') return null;
  const key = scope === 'ops' ? STAFF_TOKEN_KEY : MEMBER_TOKEN_KEY;
  return window.sessionStorage.getItem(key);
}

export class HttpClientError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly requestId?: string;

  constructor(err: { status: number; code: string; message: string; request_id?: string }) {
    super(err.message);
    this.status = err.status;
    this.code = err.code;
    this.requestId = err.request_id;
  }
}

export function newIdempotencyKey(prefix = 'idem'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export function buildApiUrl(path: string): string {
  if (path.startsWith('http://') || path.startsWith('https://')) return path;
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  return `${API_BASE_URL}${cleanPath}`;
}

export async function apiFetch<T>(
  path: string,
  options: RequestInit & { idempotencyKey?: string } = {}
): Promise<T> {
  const isOps = path.startsWith('/v1/ops');
  const scope = isOps ? 'ops' : 'member';
  const headers = new Headers(options.headers);

  if (!headers.has('content-type') && !(options.body instanceof FormData) && options.body) {
    headers.set('content-type', 'application/json');
  }
  if (options.idempotencyKey) {
    headers.set('Idempotency-Key', options.idempotencyKey);
  }
  const bearer = getStoredToken(scope);
  if (bearer && !headers.has('authorization')) {
    headers.set('Authorization', `Bearer ${bearer}`);
  }

  const fullUrl = buildApiUrl(path);
  let res: Response;
  try {
    res = await fetch(fullUrl, {
      ...options,
      headers,
      credentials: 'include',
    });
  } catch {
    throw new HttpClientError({
      status: 0,
      code: 'NETWORK_ERROR',
      message: 'Network request failed. Check your connection before retrying.',
    });
  }

  if (res.status === 401 && !path.includes('/auth/')) {
    const refreshPath = isOps ? '/v1/ops/auth/refresh' : '/v1/auth/refresh';
    const refRes = await fetch(buildApiUrl(refreshPath), {
      method: 'POST',
      credentials: 'include',
    }).catch(() => null);

    if (refRes && refRes.ok) {
      const refJson = await refRes.json().catch(() => null);
      if (refJson?.access_token) {
        setStoredToken(scope, refJson.access_token);
        headers.set('Authorization', `Bearer ${refJson.access_token}`);
      }
      res = await fetch(fullUrl, { ...options, headers, credentials: 'include' });
    }
  }

  const contentType = res.headers.get('content-type') ?? '';
  if (!contentType.includes('application/json')) {
    if (!res.ok) {
      throw new HttpClientError({
        status: res.status,
        code: 'HTTP_ERROR',
        message: `Request failed with status ${res.status}`,
      });
    }
    return {} as T;
  }

  const data = await res.json();
  if (!res.ok) {
    throw new HttpClientError({
      status: res.status,
      code: data?.code ?? 'API_ERROR',
      message: typeof data?.error === 'string' ? data.error : `Request failed (${res.status})`,
      request_id: data?.request_id,
    });
  }

  return data as T;
}

export async function apiDownload(path: string, fallbackFilename: string): Promise<void> {
  const isOps = path.startsWith('/v1/ops');
  const scope = isOps ? 'ops' : 'member';
  const headers = new Headers();
  const bearer = getStoredToken(scope);
  if (bearer) {
    headers.set('Authorization', `Bearer ${bearer}`);
  }
  const res = await fetch(buildApiUrl(path), {
    headers,
    credentials: 'include',
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new HttpClientError({
      status: res.status,
      code: body?.code ?? 'DOWNLOAD_FAILED',
      message: body?.error ?? `Download failed (${res.status})`,
    });
  }
  const blob = await res.blob();
  const disp = res.headers.get('content-disposition') ?? '';
  const match = disp.match(/filename="([^"]+)"/i);
  const filename = match?.[1] || fallbackFilename;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export function useOnlineStatus(): boolean {
  const [online, setOnline] = useState(true);
  useEffect(() => {
    setOnline(typeof navigator !== 'undefined' ? navigator.onLine : true);
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
    };
  }, []);
  return online;
}
