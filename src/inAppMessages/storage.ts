import type { KeyValueStore } from '../storage';
import type { LocalMessageState } from './types';

/**
 * Persistence of the cached message list and the per-message state. expo-secure-store refuses
 * values above about 2 KB, so a value is split into chunks of plain ASCII (non-ASCII characters are
 * written as JSON `\uXXXX` escapes, so one character is one byte). Chunks go to the slot the current
 * header does not point at, then the header switches slots: a write that fails halfway leaves the
 * previous value readable.
 */

export const IAM_KEYS = {
  cache: 'pushee_iam_cache',
  state: 'pushee_iam_state',
} as const;

export const CHUNK_SIZE = 1800;
/** About 57 KB: the server sends at most 50 messages; a larger list is cut by priority. */
export const MAX_CACHE_CHUNKS = 32;
export const MAX_STATE_CHUNKS = 8;
/** Per-message state entries kept (most recently shown first). */
export const MAX_STATE_ENTRIES = 200;

interface Header {
  slot: 0 | 1;
  chunks: number;
}

export function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(/[\u007f-￿]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

function chunkKey(key: string, slot: number, index: number): string {
  return `${key}_${slot}_${index}`;
}

async function readHeader(store: KeyValueStore, key: string): Promise<Header | null> {
  const text = await store.get(key);
  if (text === null) return null;
  const parsed = JSON.parse(text) as Partial<Header>;
  if ((parsed.slot !== 0 && parsed.slot !== 1) || typeof parsed.chunks !== 'number' || parsed.chunks < 0) return null;
  return { slot: parsed.slot, chunks: parsed.chunks };
}

/** The stored text, or `null` when missing or unreadable. */
export async function readChunked(store: KeyValueStore, key: string): Promise<string | null> {
  try {
    const header = await readHeader(store, key);
    if (header === null) return null;
    let text = '';
    for (let i = 0; i < header.chunks; i++) {
      const part = await store.get(chunkKey(key, header.slot, i));
      if (part === null) return null;
      text += part;
    }
    return text;
  } catch {
    return null;
  }
}

/** Writes `text` (ASCII) in chunks. Returns false when it does not fit or storage failed. */
export async function writeChunked(store: KeyValueStore, key: string, text: string, maxChunks: number): Promise<boolean> {
  const count = Math.ceil(text.length / CHUNK_SIZE);
  if (count > maxChunks) return false;
  try {
    let previous: Header | null = null;
    try {
      previous = await readHeader(store, key);
    } catch {
      previous = null;
    }
    const slot: 0 | 1 = previous?.slot === 0 ? 1 : 0;
    for (let i = 0; i < count; i++) {
      await store.set(chunkKey(key, slot, i), text.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE));
    }
    await store.set(key, JSON.stringify({ slot, chunks: count }));
    if (previous !== null) {
      for (let i = 0; i < previous.chunks; i++) await store.delete(chunkKey(key, previous.slot, i)).catch(() => undefined);
    }
    // Leftovers of an earlier, longer value in the slot just written.
    for (let i = count; i < maxChunks; i++) {
      if ((await store.get(chunkKey(key, slot, i)).catch(() => null)) === null) break;
      await store.delete(chunkKey(key, slot, i)).catch(() => undefined);
    }
    return true;
  } catch {
    return false;
  }
}

export interface CachedList {
  etag: string | null;
  subscriberId: string | null;
  /** Raw message JSON as the server sent it (displayable messages only). */
  messages: unknown[];
}

export async function loadCache(store: KeyValueStore): Promise<CachedList | null> {
  const text = await readChunked(store, IAM_KEYS.cache);
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text) as Partial<CachedList>;
    if (!Array.isArray(parsed.messages)) return null;
    return {
      etag: typeof parsed.etag === 'string' ? parsed.etag : null,
      subscriberId: typeof parsed.subscriberId === 'string' ? parsed.subscriberId : null,
      messages: parsed.messages,
    };
  } catch {
    return null;
  }
}

/**
 * Saves the list. When it does not fit, the lowest-priority messages (the end of the list, which the
 * server sorts by priority) are left out and the ETag is dropped, so the next fetch gets the full
 * list again instead of a 304 for the truncated one.
 */
export async function saveCache(store: KeyValueStore, cache: CachedList): Promise<boolean> {
  let messages = cache.messages;
  let etag = cache.etag;
  for (;;) {
    const text = asciiJson({ etag, subscriberId: cache.subscriberId, messages });
    if (Math.ceil(text.length / CHUNK_SIZE) <= MAX_CACHE_CHUNKS) return writeChunked(store, IAM_KEYS.cache, text, MAX_CACHE_CHUNKS);
    if (messages.length === 0) return false;
    messages = messages.slice(0, -1);
    etag = null;
  }
}

export interface PersistedState {
  /** Sessions started on this device so far (the current session's number). */
  sessions: number;
  messages: Record<string, LocalMessageState>;
}

export async function loadState(store: KeyValueStore): Promise<PersistedState> {
  const empty: PersistedState = { sessions: 0, messages: {} };
  const text = await readChunked(store, IAM_KEYS.state);
  if (text === null) return empty;
  try {
    const parsed = JSON.parse(text) as { s?: unknown; m?: Record<string, unknown> };
    const messages: Record<string, LocalMessageState> = {};
    for (const [id, entry] of Object.entries(parsed.m ?? {})) {
      if (!Array.isArray(entry) || entry.length !== 3) continue;
      const [count, last, session] = entry as unknown[];
      if (typeof count !== 'number' || typeof session !== 'number' || (last !== null && typeof last !== 'number')) continue;
      messages[id] = { count, last: last as number | null, session };
    }
    return { sessions: typeof parsed.s === 'number' ? parsed.s : 0, messages };
  } catch {
    return empty;
  }
}

/** Saves the state compactly (`[count, last, session]` per id), keeping the most recently shown entries. */
export async function saveState(store: KeyValueStore, state: PersistedState): Promise<boolean> {
  const entries = Object.entries(state.messages)
    .sort(([, a], [, b]) => (b.last ?? 0) - (a.last ?? 0))
    .slice(0, MAX_STATE_ENTRIES);
  for (let keep = entries.length; ; keep = Math.floor(keep / 2)) {
    const m = Object.fromEntries(entries.slice(0, keep).map(([id, s]) => [id, [s.count, s.last, s.session]]));
    const text = asciiJson({ s: state.sessions, m });
    if (Math.ceil(text.length / CHUNK_SIZE) <= MAX_STATE_CHUNKS || keep === 0) return writeChunked(store, IAM_KEYS.state, text, MAX_STATE_CHUNKS);
  }
}
