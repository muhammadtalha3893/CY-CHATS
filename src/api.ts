export class ApiError extends Error {
  status: number;
  code?: string;
  retryAfter?: number;

  constructor(status: number, message: string, code?: string, retryAfter?: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export async function apiRequest<T = any>(
  path: string,
  options: { method?: 'GET' | 'POST' | 'PUT' | 'DELETE'; body?: unknown } = {}
): Promise<T> {
  const method = options.method || 'GET';
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  let serializedBody: string | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    serializedBody = JSON.stringify(options.body);
  }

  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      headers,
      body: serializedBody,
      credentials: 'same-origin',
    });
  } catch {
    throw new ApiError(0, 'The authentication server is unavailable. Check your connection and try again.', 'NETWORK_ERROR');
  }

  let payload: any = null;
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    try {
      payload = await res.json();
    } catch {
      payload = null;
    }
  }

  if (!res.ok) {
    const retryHeader = res.headers.get('Retry-After');
    const retryAfter =
      typeof payload?.retry_after === 'number'
        ? payload.retry_after
        : retryHeader && /^\d+$/.test(retryHeader)
          ? Number(retryHeader)
          : undefined;

    let msg =
      payload?.error ||
      payload?.detail ||
      (res.status === 401
        ? 'Invalid or expired credentials.'
        : res.status === 403
          ? 'Request forbidden (missing internal key or origin check failed).'
          : res.status === 429
            ? 'Too many attempts — please wait before trying again.'
            : `Request failed (${res.status}).`);

    throw new ApiError(res.status, String(msg), payload?.code, retryAfter);
  }

  return payload as T;
}

export function formatCountdown(seconds: number): string {
  const s = Math.max(0, Math.ceil(seconds));
  const mins = Math.floor(s / 60);
  const rem = String(s % 60).padStart(2, '0');
  return `${mins}:${rem}`;
}

export async function withButtonBusy<T>(
  btn: HTMLButtonElement | null,
  busyLabel: string,
  fn: () => Promise<T>
): Promise<T> {
  if (!btn) return fn();
  const prevHtml = btn.innerHTML;
  const prevDisabled = btn.disabled;
  btn.disabled = true;
  btn.innerHTML = `<span class="spin-dot" aria-hidden="true"></span><span>${busyLabel}</span>`;
  try {
    return await fn();
  } finally {
    if (btn.isConnected) {
      btn.innerHTML = prevHtml;
      btn.disabled = prevDisabled;
    }
  }
}
