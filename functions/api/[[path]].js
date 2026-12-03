// Cloudflare Pages Functions same-origin /api/* edge proxy for arcada.app / Pages deployments
const ALLOWED_PATHS = new Set([
  '/auth/signup',
  '/auth/login',
  '/auth/enroll',
  '/auth/enroll/confirm',
  '/auth/verify',
  '/auth/me',
  '/auth/logout',
  '/auth/keys',
  '/contacts',
  '/contacts/request',
  '/contacts/requests',
  '/messages',
  '/media',
  '/calls',
  '/health',
]);

const DYNAMIC_CONTACT_REQ_RE = /^\/contacts\/(?:requests\/[0-9a-f-]{36}(?:\/(?:accept|decline))?|[0-9a-f-]{36})$/i;

const MAX_BODY_BYTES = 32 * 1024;

function applySecurityHeaders(headers) {
  headers.set(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'sha256-i7UqM/qk1qmk2MfF75t/dyAx6swILhP+vJAZMllaeHQ='; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' wss:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
  );
  headers.set('X-Frame-Options', 'DENY');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  headers.set('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
  headers.set('Cache-Control', 'no-store');
}

function jsonError(status, payload) {
  const headers = new Headers({ 'Content-Type': 'application/json; charset=utf-8' });
  applySecurityHeaders(headers);
  return new Response(JSON.stringify(payload), { status, headers });
}

export async function onRequest(context) {
  const { request, env } = context;
  const reqUrl = new URL(request.url);
  const subPath = reqUrl.pathname.replace(/^\/api/, '') || '/';

  if (!ALLOWED_PATHS.has(subPath) && !DYNAMIC_CONTACT_REQ_RE.test(subPath)) {
    return jsonError(404, { error: 'Endpoint not allowed' });
  }

  const method = request.method.toUpperCase();
  if (!['GET', 'POST', 'PUT', 'DELETE', 'HEAD'].includes(method)) {
    return jsonError(405, { error: 'Method not allowed' });
  }

  if (['POST', 'PUT', 'DELETE'].includes(method)) {
    const origin = request.headers.get('Origin');
    if (!origin) {
      return jsonError(403, { error: 'Missing Origin header' });
    }
    let originHost = '';
    try {
      originHost = new URL(origin).host;
    } catch {
      return jsonError(403, { error: 'Malformed Origin header' });
    }
    if (originHost !== reqUrl.host) {
      return jsonError(403, { error: 'Origin mismatch' });
    }
  }

  if (!env.BACKEND_URL) {
    return jsonError(503, { error: 'BACKEND_URL is not configured on the edge proxy.' });
  }
  if (!env.INTERNAL_KEY) {
    return jsonError(403, { error: 'Server configuration error: missing internal key.' });
  }

  let bodyBytes = undefined;
  if (['POST', 'PUT', 'DELETE'].includes(method) && request.body) {
    const cl = Number(request.headers.get('Content-Length') || '0');
    if (cl > MAX_BODY_BYTES) {
      return jsonError(413, { error: 'Request payload exceeds 32 KB limit.' });
    }
    const reader = request.body.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        await reader.cancel();
        return jsonError(413, { error: 'Request payload exceeds 32 KB limit.' });
      }
      chunks.push(value);
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    bodyBytes = merged;
  }

  const targetUrl = env.BACKEND_URL.replace(/\/$/, '') + subPath + reqUrl.search;
  const upstreamHeaders = new Headers();
  const contentType = request.headers.get('Content-Type');
  if (contentType) upstreamHeaders.set('Content-Type', contentType);
  const cookie = request.headers.get('Cookie');
  if (cookie) upstreamHeaders.set('Cookie', cookie);
  upstreamHeaders.set('X-Internal-Key', env.INTERNAL_KEY);
  upstreamHeaders.set('Accept', 'application/json');

  try {
    const upstreamRes = await fetch(targetUrl, {
      method,
      headers: upstreamHeaders,
      body: bodyBytes,
      redirect: 'manual',
    });

    const outHeaders = new Headers();
    const resCt = upstreamRes.headers.get('Content-Type');
    if (resCt) outHeaders.set('Content-Type', resCt);
    const retryAfter = upstreamRes.headers.get('Retry-After');
    if (retryAfter) outHeaders.set('Retry-After', retryAfter);

    if (typeof upstreamRes.headers.getSetCookie === 'function') {
      for (const sc of upstreamRes.headers.getSetCookie()) {
        outHeaders.append('Set-Cookie', sc);
      }
    } else {
      const singleSc = upstreamRes.headers.get('Set-Cookie');
      if (singleSc) outHeaders.set('Set-Cookie', singleSc);
    }

    applySecurityHeaders(outHeaders);
    return new Response(upstreamRes.body, {
      status: upstreamRes.status,
      headers: outHeaders,
    });
  } catch {
    return jsonError(502, { error: 'The authentication server is unavailable. Please try again.' });
  }
}
