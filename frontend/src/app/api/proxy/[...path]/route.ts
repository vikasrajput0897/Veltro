import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

function resolveBackendBaseUrl(): string {
  const raw = (
    process.env.BACKEND_INTERNAL_URL ||
    process.env.API_INTERNAL_URL ||
    (process.env.NEXT_PUBLIC_API_URL?.startsWith('http') ? process.env.NEXT_PUBLIC_API_URL : '') ||
    `http://127.0.0.1:${process.env.PORT ?? 3000}`
  ).trim();

  if (raw.startsWith('http://') || raw.startsWith('https://')) {
    return raw.replace(/\/+$/, '');
  }
  if (raw.startsWith('localhost') || raw.startsWith('127.0.0.1') || /:\d+$/.test(raw)) {
    return `http://${raw.replace(/\/+$/, '')}`;
  }
  return `https://${raw.replace(/\/+$/, '')}`;
}

async function handleProxy(
  req: NextRequest,
  context: { params: Promise<{ path: string[] }> }
) {
  const { path } = await context.params;
  const joined = path.join('/');
  if (!joined.startsWith('v1/')) {
    return NextResponse.json(
      { error: 'Unsupported proxy path', code: 'NOT_FOUND' },
      { status: 404 }
    );
  }

  const backendBase = resolveBackendBaseUrl();
  const targetUrl = new URL(`${backendBase}/${joined}`);
  req.nextUrl.searchParams.forEach((value, key) => {
    targetUrl.searchParams.append(key, value);
  });

  const forwardHeaders = new Headers();
  req.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (
      lower === 'host' ||
      lower === 'connection' ||
      lower === 'content-length' ||
      lower === 'transfer-encoding'
    ) {
      return;
    }
    forwardHeaders.set(key, value);
  });

  const init: RequestInit = {
    method: req.method,
    headers: forwardHeaders,
    redirect: 'manual',
  };

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const buf = await req.arrayBuffer();
    if (buf.byteLength > 0) {
      init.body = buf;
    }
  }

  let upstream: Response;
  try {
    upstream = await fetch(targetUrl, init);
  } catch {
    return NextResponse.json(
      {
        error: 'Unable to reach Veltro API service',
        code: 'UPSTREAM_UNAVAILABLE',
      },
      { status: 503 }
    );
  }

  const resHeaders = new Headers();
  const isHttpsRequest =
    req.nextUrl.protocol === 'https:' ||
    req.headers.get('x-forwarded-proto') === 'https';

  upstream.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower === 'set-cookie' || lower === 'transfer-encoding' || lower === 'connection') {
      return;
    }
    resHeaders.set(key, value);
  });

  const setCookies =
    typeof upstream.headers.getSetCookie === 'function'
      ? upstream.headers.getSetCookie()
      : [];

  for (const rawCookie of setCookies) {
    let rewritten = rawCookie.replace(/;\s*Domain=[^;]+/gi, '');
    if (!isHttpsRequest) {
      rewritten = rewritten
        .replace(/;\s*Secure/gi, '')
        .replace(/;\s*SameSite=None/gi, '; SameSite=Lax');
    } else {
      rewritten = rewritten.replace(/;\s*SameSite=None/gi, '; SameSite=Lax');
    }
    resHeaders.append('set-cookie', rewritten);
  }

  const body = await upstream.arrayBuffer();
  return new NextResponse(body, {
    status: upstream.status,
    headers: resHeaders,
  });
}

export async function GET(req: NextRequest, ctx: { params: Promise<{ path: string[] }> }) {
  return handleProxy(req, ctx);
}
export async function POST(req: NextRequest, ctx: { params: Promise<{ path: string[] }> }) {
  return handleProxy(req, ctx);
}
export async function PATCH(req: NextRequest, ctx: { params: Promise<{ path: string[] }> }) {
  return handleProxy(req, ctx);
}
export async function PUT(req: NextRequest, ctx: { params: Promise<{ path: string[] }> }) {
  return handleProxy(req, ctx);
}
export async function DELETE(req: NextRequest, ctx: { params: Promise<{ path: string[] }> }) {
  return handleProxy(req, ctx);
}
