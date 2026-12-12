/** A small client for the bComputeX API (docs/DESIGN.md in bcomputex-api): pairing and the worker endpoints only. */

/** The API said 401 to the machine token: the machine was removed on bcomputex.com (or the token is wrong). */
export class MachineRemoved extends Error {}
export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/** https only, except a local API (localhost) for development. Returns it without a trailing slash. */
export function checkApiUrl(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`Not a URL: ${url}`);
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw new Error(`The API must be https (or http on localhost): ${url}`);
  if (u.username || u.password || u.search || u.hash) throw new Error(`The API URL must be plain (no user, query or #): ${url}`);
  return u.toString().replace(/\/+$/, '');
}

export type CallOptions = { method?: 'GET' | 'POST'; token?: string; body?: unknown; timeoutMs?: number; signal?: AbortSignal };

/** One API call. 401 with a machine token → MachineRemoved; other 4xx/5xx → ApiError; network errors pass through. */
export async function call<T = unknown>(api: string, path: string, o: CallOptions = {}): Promise<{ status: number; data: T | null }> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (o.body !== undefined) headers['content-type'] = 'application/json';
  if (o.token) headers.authorization = `Machine ${o.token}`;
  const timeout = AbortSignal.timeout(o.timeoutMs ?? 15_000);
  const res = await fetch(`${api}${path}`, {
    method: o.method ?? (o.body === undefined ? 'GET' : 'POST'),
    headers,
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
    signal: o.signal ? AbortSignal.any([o.signal, timeout]) : timeout,
  });
  const text = await res.text();
  let data: T | null = null;
  if (text) {
    try {
      data = JSON.parse(text) as T;
    } catch {
      data = null;
    }
  }
  if (res.status === 401 && o.token) throw new MachineRemoved('the API refused this machine token (401)');
  if (res.status >= 400) {
    const msg = data && typeof data === 'object' && 'error' in data ? String((data as { error: unknown }).error) : text.slice(0, 200);
    throw new ApiError(res.status, `${path}: ${res.status}${msg ? ` ${msg}` : ''}`);
  }
  return { status: res.status, data };
}
