import {
  DEFAULT_COLORS,
  type InAppAction,
  type InAppButton,
  type InAppColors,
  type InAppCondition,
  type InAppContent,
  type InAppFrequency,
  type InAppLayout,
  type InAppMessage,
} from './types';

/**
 * Lenient decoding of `GET .../in-app-messages`. A message with an unknown layout, trigger type,
 * frequency type or action type (a newer server) or with fields the SDK cannot use is skipped; the
 * rest of the list stays usable (contract). Never throws.
 */

const LAYOUTS: readonly InAppLayout[] = ['modal', 'banner_top', 'banner_bottom', 'fullscreen', 'card'];
const OPS = ['eq', 'neq', 'gt', 'lt', 'exists'] as const;
const HEX = /^#(?:[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$/;
const NAME = /^[A-Za-z0-9_.:-]{1,64}$/;

type Json = Record<string, unknown>;

/** Thrown inside the decoder only; marks the current message as not displayable. */
class Skip extends Error {}

function obj(value: unknown): Json {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Skip();
  return value as Json;
}

function str(value: unknown): string {
  if (typeof value !== 'string' || value === '') throw new Skip();
  return value;
}

function optStr(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function int(value: unknown, fallback: number | null): number | null {
  if (value === null || value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Skip();
  return value;
}

function time(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  if (Number.isNaN(ms)) throw new Skip();
  return ms;
}

function condition(raw: unknown): InAppCondition {
  const c = obj(raw);
  switch (c.type) {
    case 'session_start':
      return { type: 'session_start' };
    case 'event':
      return { type: 'event', name: str(c.name) };
    case 'session_time': {
      const seconds = int(c.seconds, null);
      if (seconds === null || seconds < 0) throw new Skip();
      return { type: 'session_time', seconds };
    }
    case 'trigger': {
      const op = OPS.find((o) => o === c.op);
      if (op === undefined) throw new Skip();
      const v = c.value;
      let value: string | number | boolean | null = null;
      if (op !== 'exists') {
        if (typeof v !== 'string' && typeof v !== 'boolean' && !(typeof v === 'number' && Number.isFinite(v))) throw new Skip();
        value = v;
      }
      return { type: 'trigger', key: str(c.key), op, value };
    }
    default:
      throw new Skip();
  }
}

function frequency(raw: unknown): InAppFrequency {
  const f = obj(raw);
  if (f.type !== 'once' && f.type !== 'every_session' && f.type !== 'interval') throw new Skip();
  const hours = int(f.hours, null);
  const maxTimes = int(f.max_times, null);
  if (f.type === 'interval' && (hours === null || hours <= 0)) throw new Skip();
  return { type: f.type, hours, maxTimes };
}

function colors(raw: unknown): InAppColors | null {
  if (raw === null || raw === undefined || typeof raw !== 'object') return null;
  const c = raw as Json;
  const pick = (key: string, fallback: string) => (typeof c[key] === 'string' && HEX.test(c[key] as string) ? (c[key] as string) : fallback);
  return {
    background: pick('background', DEFAULT_COLORS.background),
    text: pick('text', DEFAULT_COLORS.text),
    buttonBackground: pick('button_background', DEFAULT_COLORS.buttonBackground),
    buttonText: pick('button_text', DEFAULT_COLORS.buttonText),
    overlay: pick('overlay', DEFAULT_COLORS.overlay),
  };
}

/** `open_url`: http(s) only. `deep_link`: any scheme except the ones that run code or read files. */
export function isSafeUrl(type: 'open_url' | 'deep_link', url: string): boolean {
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(url.trim())?.[1]?.toLowerCase();
  if (scheme === undefined) return false;
  if (type === 'open_url') return scheme === 'https' || scheme === 'http';
  return scheme !== 'javascript' && scheme !== 'data' && scheme !== 'file' && scheme !== 'vbscript';
}

function action(raw: unknown): InAppAction {
  const a = obj(raw);
  switch (a.type) {
    case 'dismiss':
    case 'request_push_permission':
      return { type: a.type };
    case 'open_url':
    case 'deep_link': {
      const url = str(a.url);
      if (!isSafeUrl(a.type, url)) throw new Skip();
      return { type: a.type, url };
    }
    case 'set_tag': {
      const v = a.value;
      if (v !== null && v !== undefined && typeof v !== 'string' && typeof v !== 'boolean' && !(typeof v === 'number' && Number.isFinite(v))) throw new Skip();
      return { type: 'set_tag', key: str(a.key), value: (v ?? null) as string | number | boolean | null };
    }
    case 'track_event': {
      const name = str(a.name);
      if (!NAME.test(name)) throw new Skip();
      return { type: 'track_event', name };
    }
    default:
      throw new Skip();
  }
}

function button(raw: unknown): InAppButton {
  const b = obj(raw);
  return { id: str(b.id), label: str(b.label), style: b.style === 'secondary' ? 'secondary' : 'primary', action: action(b.action) };
}

function content(raw: unknown): InAppContent {
  const c = obj(raw);
  const layout = LAYOUTS.find((l) => l === c.layout);
  if (layout === undefined) throw new Skip();
  const image = optStr(c.image_url);
  const buttons = c.buttons === null || c.buttons === undefined ? [] : Array.isArray(c.buttons) ? c.buttons.map(button) : [];
  const decoded: InAppContent = {
    layout,
    title: optStr(c.title),
    body: optStr(c.body),
    imageUrl: image !== null && /^https:\/\//i.test(image) ? image : null,
    colors: colors(c.colors) ?? { ...DEFAULT_COLORS },
    darkColors: colors(c.dark_colors),
    buttons: buttons.slice(0, 3),
    closeButton: typeof c.close_button === 'boolean' ? c.close_button : true,
    dismissAfterSeconds: int(c.dismiss_after_seconds, null),
  };
  if (decoded.title === null && decoded.body === null && decoded.imageUrl === null) throw new Skip();
  if (decoded.dismissAfterSeconds !== null && decoded.dismissAfterSeconds <= 0) decoded.dismissAfterSeconds = null;
  return decoded;
}

/** One message, or `null` when it is not displayable by this SDK version. */
export function decodeMessage(raw: unknown): InAppMessage | null {
  try {
    const m = obj(raw);
    const state = m.state !== null && typeof m.state === 'object' ? (m.state as Json) : {};
    const shown = typeof state.shown_count === 'number' && Number.isFinite(state.shown_count) ? state.shown_count : 0;
    let lastShown: number | null = null;
    try {
      lastShown = time(state.last_shown_at);
    } catch {
      lastShown = null;
    }
    return {
      id: str(m.id),
      priority: int(m.priority, 0) ?? 0,
      triggers: Array.isArray(m.triggers) ? m.triggers.map(condition) : [],
      frequency: frequency(m.frequency),
      startsAt: time(m.starts_at),
      endsAt: time(m.ends_at),
      content: content(m.content),
      serverShownCount: shown,
      serverLastShownAt: lastShown,
    };
  } catch {
    // Skip, or anything unexpected in a server answer: never let one message break the list.
    return null;
  }
}

export interface DecodedList {
  messages: InAppMessage[];
  /** The raw JSON of the displayable messages, in the same order (what the cache stores). */
  raw: unknown[];
}

/** The `messages` list of a 200 body, or `null` when the body is not such a list at all. */
export function decodeMessageList(body: unknown): DecodedList | null {
  if (body === null || typeof body !== 'object' || !Array.isArray((body as Json).messages)) return null;
  return decodeRawMessages((body as { messages: unknown[] }).messages);
}

export function decodeRawMessages(items: unknown[]): DecodedList {
  const messages: InAppMessage[] = [];
  const raw: unknown[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const message = decodeMessage(item);
    if (message === null || seen.has(message.id)) continue;
    seen.add(message.id);
    messages.push(message);
    raw.push(item);
  }
  return { messages, raw };
}
