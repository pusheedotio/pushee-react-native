import type { PusheeAction, PusheeNotification } from './types';

function str(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function parseActions(value: unknown): PusheeAction[] {
  let list = value;
  if (typeof value === 'string') {
    try {
      list = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  return list.flatMap((item) => {
    if (item === null || typeof item !== 'object') return [];
    const id = str((item as Record<string, unknown>).id);
    const title = str((item as Record<string, unknown>).title);
    return id !== null && title !== null ? [{ id, title }] : [];
  });
}

/** Schemes that must never be opened from a push: they run code or read local files. */
const UNSAFE_SCHEMES = new Set(['javascript', 'data', 'file', 'vbscript', 'blob', 'about']);

/**
 * The launch URL a push may open (`pushee.url` / `pushee_url`), or `null` when it is missing or
 * unsafe: empty, without a scheme, with whitespace or control characters, `javascript:`, `data:`,
 * `file:` (and similar), or an `http(s)` URL without a host. Any other scheme is a deep link.
 */
export function safeLaunchUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const url = value.trim();
  if (url === '' || url.length > 2048 || /[\s\u0000-\u001f\u007f]/.test(url)) return null;
  const match = /^([A-Za-z][A-Za-z0-9+.-]*):(.*)$/.exec(url);
  if (match === null) return null;
  const scheme = match[1].toLowerCase();
  if (UNSAFE_SCHEMES.has(scheme)) return null;
  if ((scheme === 'http' || scheme === 'https') && !/^\/\/[^/?#]+/.test(match[2])) return null;
  return url;
}

/** The raw launch URL string of a payload, safe or not (for logging a refused one). */
export function rawLaunchUrl(platform: 'ios' | 'android', payload: Record<string, unknown>): string | null {
  const value = platform === 'ios' ? ((payload.pushee ?? {}) as Record<string, unknown>).url : payload.pushee_url;
  return str(value);
}

function stringify(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/**
 * iOS `userInfo`: `aps` holds the alert, `pushee` holds `id`, `image`, `actions` and `url`, and the
 * customer's data keys are top-level strings next to them (contract, "iOS (APNs)"). A silent
 * (background) push has an `aps` with `content-available: 1` and no alert.
 */
export function parseIosPayload(userInfo: Record<string, unknown>, title: string | null = null, body: string | null = null): PusheeNotification {
  const pushee = (userInfo.pushee ?? {}) as Record<string, unknown>;
  const aps = (userInfo.aps ?? {}) as Record<string, unknown>;
  const alert = (typeof aps.alert === 'object' && aps.alert !== null ? aps.alert : {}) as Record<string, unknown>;
  const data: Record<string, string> = {};
  for (const [key, value] of Object.entries(userInfo)) {
    if (key === 'aps' || key.startsWith('pushee')) continue;
    data[key] = stringify(value);
  }
  return {
    notificationId: str(pushee.id),
    title: title ?? str(alert.title),
    body: body ?? str(alert.body),
    imageUrl: str(pushee.image),
    data,
    actions: parseActions(pushee.actions),
    launchUrl: safeLaunchUrl(pushee.url),
    silent: Number(aps['content-available']) === 1 && aps.alert === undefined,
  };
}

/**
 * Android FCM `data` map: all values are strings; `pushee_id`, `pushee_image`, `pushee_actions`
 * (a JSON string) and the other `pushee_*` options are Pushee's; every other key is the customer's
 * (contract, "Android (FCM HTTP v1)"). `pushee_url` is kept in `data` too (as well as in
 * `launchUrl`). Intent extras of a background tap may also carry FCM's own `google.*` / `gcm.*`
 * keys; they are dropped.
 */
export function parseAndroidPayload(dataMap: Record<string, unknown>, title: string | null = null, body: string | null = null): PusheeNotification {
  const data: Record<string, string> = {};
  for (const [key, value] of Object.entries(dataMap)) {
    if ((key.startsWith('pushee') && key !== 'pushee_url') || key.startsWith('google.') || key.startsWith('gcm.') || key === 'from' || key === 'collapse_key') continue;
    if (value === null || value === undefined) continue;
    data[key] = stringify(value);
  }
  return {
    notificationId: str(dataMap.pushee_id),
    title,
    body,
    imageUrl: str(dataMap.pushee_image),
    data,
    actions: parseActions(dataMap.pushee_actions),
    launchUrl: safeLaunchUrl(dataMap.pushee_url),
    silent: dataMap.pushee_silent === 'true',
  };
}

export function parsePayload(platform: 'ios' | 'android', payload: Record<string, unknown>, title: string | null, body: string | null): PusheeNotification {
  return platform === 'ios' ? parseIosPayload(payload, title, body) : parseAndroidPayload(payload, title, body);
}
