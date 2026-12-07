import { parseRetryAfter } from './backoff';

export const REQUEST_TIMEOUT_MS = 15_000;

export type FetchLike = (input: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

export interface ApiRequest {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  body?: unknown;
  /** Sent as `X-Pushee-Device-Secret` (identity, tags, events, Live Activities, in-app messages, inbox). */
  deviceSecret?: string;
  /** Extra headers, e.g. `If-None-Match` on the in-app messages list. */
  headers?: Record<string, string>;
}

/** What the SDK does with a response, following the contract's retry rules. */
export type ApiOutcome =
  /** 2xx, and 304 Not Modified (empty body). `etag` is the response's `ETag` header. */
  | { kind: 'ok'; status: number; body: unknown; etag?: string | null }
  | { kind: 'retry'; status: number | null; retryAfterSeconds: number | null }
  | { kind: 'unauthenticated' }
  | { kind: 'limit'; code: string }
  | { kind: 'fail'; status: number; fields: string[] };

export function sdkHeaders(appKey: string, deviceSecret?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'X-Pushee-App-Key': appKey,
  };
  if (deviceSecret !== undefined) headers['X-Pushee-Device-Secret'] = deviceSecret;
  return headers;
}

function parseJson(text: string): unknown {
  if (text === '') return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Maps a status code to the contract's retry table. */
export function classify(status: number, body: unknown, retryAfter: string | null): ApiOutcome {
  if ((status >= 200 && status < 300) || status === 304) return { kind: 'ok', status, body: status === 304 ? null : body };
  if (status === 429) return { kind: 'retry', status, retryAfterSeconds: parseRetryAfter(retryAfter) };
  if (status >= 500) return { kind: 'retry', status, retryAfterSeconds: null };
  if (status === 401) return { kind: 'unauthenticated' };
  if (status === 402) {
    const code = body !== null && typeof body === 'object' && typeof (body as { code?: unknown }).code === 'string' ? (body as { code: string }).code : 'payment_required';
    return { kind: 'limit', code };
  }
  const errors = body !== null && typeof body === 'object' ? (body as { errors?: unknown }).errors : undefined;
  const fields = errors !== null && typeof errors === 'object' ? Object.keys(errors as object) : [];
  return { kind: 'fail', status, fields };
}

const API_HOST = 'https://pushee.io';

export async function send(fetchFn: FetchLike, appKey: string, request: ApiRequest, timeoutMs = REQUEST_TIMEOUT_MS): Promise<ApiOutcome> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller !== null ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const response = await fetchFn(API_HOST + request.path, {
      method: request.method,
      headers: { ...sdkHeaders(appKey, request.deviceSecret), ...request.headers },
      body: request.body === undefined ? undefined : JSON.stringify(request.body),
      signal: controller?.signal,
    });
    const text = await response.text();
    const outcome = classify(response.status, parseJson(text), response.headers.get('Retry-After'));
    return outcome.kind === 'ok' ? { ...outcome, etag: response.headers.get('ETag') } : outcome;
  } catch {
    // Network error, timeout, TLS failure: retried with backoff. The error itself is not logged:
    // platform messages can contain the URL and headers.
    return { kind: 'retry', status: null, retryAfterSeconds: null };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}
