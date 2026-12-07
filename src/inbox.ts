import { PusheeError } from './errors';
import type { PusheeInboxListOptions, PusheeInboxMessage, PusheeInboxPage } from './types';

/** Contract, `GET .../inbox`: `limit` 1 to 50, default 20. */
export const INBOX_MAX_LIMIT = 50;
export const INBOX_DEFAULT_LIMIT = 20;
const MAX_ID_LENGTH = 64;
const MAX_CURSOR_LENGTH = 1024;

/** Checks the arguments of `inbox.list()` and builds the query string (`?limit=..&cursor=..&unread=1`). */
export function inboxListQuery(options: PusheeInboxListOptions | undefined): string {
  const limit = options?.limit ?? INBOX_DEFAULT_LIMIT;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > INBOX_MAX_LIMIT) {
    throw new PusheeError('invalid_argument', `limit must be a whole number from 1 to ${INBOX_MAX_LIMIT}.`);
  }
  const cursor = options?.cursor ?? null;
  if (cursor !== null && (typeof cursor !== 'string' || cursor === '' || cursor.length > MAX_CURSOR_LENGTH)) {
    throw new PusheeError('invalid_argument', 'cursor must be the nextCursor of the previous page.');
  }
  let query = `?limit=${limit}`;
  if (cursor !== null) query += `&cursor=${encodeURIComponent(cursor)}`;
  if (options?.unreadOnly === true) query += '&unread=1';
  return query;
}

/** An inbox message id as the app passes it; anything else is rejected before a request is made. */
export function checkMessageId(id: unknown): string {
  if (typeof id !== 'string' || id === '' || id.length > MAX_ID_LENGTH) {
    throw new PusheeError('invalid_argument', 'The inbox message id must be 1 to 64 characters.');
  }
  return id;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** The wire message object (snake_case) as a PusheeInboxMessage; `null` when it is not one. */
export function parseInboxMessage(raw: unknown): PusheeInboxMessage | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  if (typeof m.id !== 'string' || m.id === '' || typeof m.title !== 'string' || typeof m.created_at !== 'string') return null;
  const image = stringOrNull(m.image_url);
  const data = m.data !== null && typeof m.data === 'object' && !Array.isArray(m.data) ? (m.data as Record<string, unknown>) : null;
  return {
    id: m.id,
    notificationId: typeof m.notification === 'string' ? m.notification : '',
    title: m.title,
    body: stringOrNull(m.body),
    // The server only stores https URLs; checked again so an app never loads anything else.
    imageUrl: image !== null && /^https:\/\//i.test(image) ? image : null,
    data,
    read: m.read === true,
    readAt: stringOrNull(m.read_at),
    createdAt: m.created_at,
  };
}

/** `{"data": [...], "next_cursor": ..., "unread_count": n}`; entries that are not messages are skipped. */
export function parseInboxPage(body: unknown): PusheeInboxPage | null {
  if (body === null || typeof body !== 'object') return null;
  const b = body as { data?: unknown; next_cursor?: unknown; unread_count?: unknown };
  if (!Array.isArray(b.data)) return null;
  const messages = b.data.map(parseInboxMessage).filter((m): m is PusheeInboxMessage => m !== null);
  return {
    messages,
    nextCursor: stringOrNull(b.next_cursor),
    unreadCount: parseUnreadCount(body) ?? messages.filter((m) => !m.read).length,
  };
}

/** `unread_count` of a list, unread-count or read-all answer. */
export function parseUnreadCount(body: unknown): number | null {
  if (body === null || typeof body !== 'object') return null;
  const n = (body as { unread_count?: unknown }).unread_count;
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 ? n : null;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * "5 min. ago", "yesterday", or a date for anything older than a week. Uses Intl.RelativeTimeFormat
 * when the JS engine has it (Hermes with Intl), else a compact English form ("5m", "3h", "2d").
 */
export function formatRelativeTime(createdAt: string, now: number = Date.now(), locale?: string): string {
  const at = Date.parse(createdAt);
  if (Number.isNaN(at)) return '';
  const diff = Math.max(0, now - at);
  if (diff >= 7 * DAY) {
    try {
      return new Date(at).toLocaleDateString(locale, { day: 'numeric', month: 'short', year: diff >= 300 * DAY ? 'numeric' : undefined });
    } catch {
      return new Date(at).toISOString().slice(0, 10);
    }
  }
  const [value, unit]: [number, 'second' | 'minute' | 'hour' | 'day'] =
    diff < MINUTE ? [0, 'second'] : diff < HOUR ? [Math.floor(diff / MINUTE), 'minute'] : diff < DAY ? [Math.floor(diff / HOUR), 'hour'] : [Math.floor(diff / DAY), 'day'];
  const Rtf = typeof Intl !== 'undefined' ? (Intl as { RelativeTimeFormat?: typeof Intl.RelativeTimeFormat }).RelativeTimeFormat : undefined;
  if (Rtf !== undefined) {
    try {
      return new Rtf(locale, { numeric: 'auto', style: 'short' }).format(-value, unit);
    } catch {
      // fall through to the compact form
    }
  }
  if (unit === 'second') return 'now';
  return `${value}${unit === 'minute' ? 'm' : unit === 'hour' ? 'h' : 'd'}`;
}
