/** In-app messages: lenient decoding, the evaluator and chunked storage (docs/in-app-messages.md). */
import { MemoryStore } from './harness';
import { IN_APP_LIST as LIST, rawMessage } from './inapp-fixtures';
import { decodeMessage, decodeMessageList } from '../inAppMessages/decode';
import { type EvaluationContext, conditionHolds, frequencyAllows, selectMessage, triggerString } from '../inAppMessages/evaluator';
import { CHUNK_SIZE, IAM_KEYS, loadCache, loadState, readChunked, saveCache, saveState, writeChunked } from '../inAppMessages/storage';
import type { InAppCondition, InAppMessage, InAppTriggerValue } from '../inAppMessages/types';

function message(overrides: Partial<InAppMessage> = {}): InAppMessage {
  return { ...decodeMessage(rawMessage())!, triggers: [], frequency: { type: 'every_session', hours: null, maxTimes: null }, ...overrides };
}

function ctx(overrides: Partial<EvaluationContext> = {}, triggers: Record<string, InAppTriggerValue> = {}): EvaluationContext {
  return { now: 1_000_000, moment: null, triggers: new Map(Object.entries(triggers)), sessionStartedAt: 0, session: 1, local: {}, ...overrides };
}

describe('decoding', () => {
  it('decodes the contract example', () => {
    const decoded = decodeMessageList(LIST)!;
    expect(decoded.messages).toHaveLength(1);
    const m = decoded.messages[0];
    expect(m).toMatchObject({
      id: '{{in_app_message_id}}',
      priority: 10,
      triggers: [{ type: 'session_start' }, { type: 'trigger', key: 'level', op: 'gt', value: 4 }],
      frequency: { type: 'interval', hours: 24, maxTimes: 3 },
      startsAt: null,
      endsAt: null,
      serverShownCount: 0,
      serverLastShownAt: null,
    });
    expect(m.content).toMatchObject({ layout: 'modal', title: 'Jetzt Pro', imageUrl: 'https://cdn.example.com/pro.png', closeButton: true, darkColors: null });
    expect(m.content.colors).toEqual({ background: '#FFFFFF', text: '#111827', buttonBackground: '#4F46E5', buttonText: '#FFFFFF', overlay: '#00000080' });
    expect(m.content.buttons.map((b) => [b.id, b.style, b.action.type])).toEqual([
      ['upgrade', 'primary', 'deep_link'],
      ['later', 'secondary', 'dismiss'],
    ]);
  });

  it.each([
    ['an unknown layout', rawMessage({}, { layout: 'carousel' })],
    ['an unknown trigger type', rawMessage({ triggers: [{ type: 'location', radius: 5 }] })],
    ['an unknown trigger op', rawMessage({ triggers: [{ type: 'trigger', key: 'a', op: 'contains', value: 'x' }] })],
    ['an unknown frequency type', rawMessage({ frequency: { type: 'weekly', hours: null, max_times: null } })],
    ['an unknown action type', rawMessage({}, { buttons: [{ id: 'x', label: 'X', style: 'primary', action: { type: 'share' } }] })],
    ['a javascript: deep link', rawMessage({}, { buttons: [{ id: 'x', label: 'X', action: { type: 'deep_link', url: 'javascript:alert(1)' } }] })],
    ['an open_url that is not http(s)', rawMessage({}, { buttons: [{ id: 'x', label: 'X', action: { type: 'open_url', url: 'myapp://x' } }] })],
    ['no title, body or image', rawMessage({}, { title: null, body: null, image_url: null })],
    ['no id', rawMessage({ id: null })],
    ['a malformed starts_at', rawMessage({ starts_at: 'soon' })],
  ])('skips a message with %s and keeps the rest', (_, bad) => {
    const decoded = decodeMessageList({ messages: [bad, rawMessage({ id: 'ok' }), 'garbage', null] })!;
    expect(decoded.messages.map((m) => m.id)).toEqual(['ok']);
    expect(decoded.raw).toHaveLength(1);
  });

  it('fills missing or invalid colors with defaults, drops non-https images and keeps dark colors', () => {
    const m = decodeMessage(rawMessage({}, { colors: { background: 'red', text: '#000000' }, dark_colors: { background: '#111111' }, image_url: 'http://x/y.png' }))!;
    expect(m.content.colors.background).toBe('#FFFFFF');
    expect(m.content.colors.text).toBe('#000000');
    expect(m.content.darkColors?.background).toBe('#111111');
    expect(m.content.darkColors?.overlay).toBe('#00000080');
    expect(m.content.imageUrl).toBeNull();
  });

  it('reads the server state and the schedule', () => {
    const m = decodeMessage(rawMessage({ starts_at: '2026-01-01T00:00:00Z', ends_at: '2026-02-01T00:00:00+00:00', state: { shown_count: 2, last_shown_at: '2026-01-05T10:00:00Z' } }))!;
    expect(m.startsAt).toBe(Date.parse('2026-01-01T00:00:00Z'));
    expect(m.endsAt).toBe(Date.parse('2026-02-01T00:00:00Z'));
    expect(m.serverShownCount).toBe(2);
    expect(m.serverLastShownAt).toBe(Date.parse('2026-01-05T10:00:00Z'));
  });

  it('rejects a body without a message list', () => {
    expect(decodeMessageList(null)).toBeNull();
    expect(decodeMessageList({ data: [] })).toBeNull();
    expect(decodeMessageList({ messages: [] })).toEqual({ messages: [], raw: [] });
  });
});

describe('triggers', () => {
  const holds = (condition: InAppCondition, triggers: Record<string, InAppTriggerValue>) => conditionHolds(condition, ctx({}, triggers));
  const t = (op: 'eq' | 'neq' | 'gt' | 'lt' | 'exists', value: InAppTriggerValue | null = null): InAppCondition => ({ type: 'trigger', key: 'level', op, value });

  it('normalises numbers and booleans to strings for eq / neq', () => {
    expect(triggerString(7)).toBe('7');
    expect(triggerString(7.0)).toBe('7');
    expect(triggerString(7.5)).toBe('7.5');
    expect(triggerString(true)).toBe('true');
    expect(holds(t('eq', '7'), { level: 7 })).toBe(true);
    expect(holds(t('eq', 7), { level: '7' })).toBe(true);
    expect(holds(t('eq', 'true'), { level: true })).toBe(true);
    expect(holds(t('eq', '7.0'), { level: 7 })).toBe(false);
    expect(holds(t('eq', '7'), {})).toBe(false);
    expect(holds(t('neq', '7'), { level: 8 })).toBe(true);
    expect(holds(t('neq', '7'), { level: 7 })).toBe(false);
    expect(holds(t('neq', '7'), {})).toBe(true);
  });

  it('compares gt / lt numerically; non-numbers never match', () => {
    expect(holds(t('gt', 4), { level: 5 })).toBe(true);
    expect(holds(t('gt', 4), { level: '10' })).toBe(true);
    expect(holds(t('gt', '4.5'), { level: 4.6 })).toBe(true);
    expect(holds(t('lt', 4), { level: '-1' })).toBe(true);
    expect(holds(t('gt', 4), { level: 4 })).toBe(false);
    expect(holds(t('gt', 4), { level: 'ten' })).toBe(false);
    expect(holds(t('gt', 4), { level: '1e3' })).toBe(false);
    expect(holds(t('lt', 4), { level: true })).toBe(false);
    expect(holds(t('gt', 'x'), { level: 5 })).toBe(false);
    expect(holds(t('gt', 4), {})).toBe(false);
  });

  it('exists holds when the key is set', () => {
    expect(holds(t('exists'), { level: false })).toBe(true);
    expect(holds(t('exists'), {})).toBe(false);
  });

  it('moments hold only during their own evaluation; session_time after its threshold', () => {
    expect(conditionHolds({ type: 'session_start' }, ctx({ moment: { type: 'session_start' } }))).toBe(true);
    expect(conditionHolds({ type: 'session_start' }, ctx())).toBe(false);
    expect(conditionHolds({ type: 'event', name: 'checkout' }, ctx({ moment: { type: 'event', name: 'checkout' } }))).toBe(true);
    expect(conditionHolds({ type: 'event', name: 'checkout' }, ctx({ moment: { type: 'event', name: 'Checkout' } }))).toBe(false);
    expect(conditionHolds({ type: 'session_time', seconds: 30 }, ctx({ now: 29_999, sessionStartedAt: 0 }))).toBe(false);
    expect(conditionHolds({ type: 'session_time', seconds: 30 }, ctx({ now: 30_000, sessionStartedAt: 0 }))).toBe(true);
  });
});

describe('frequency', () => {
  const H = 3_600_000;
  const freq = (type: 'once' | 'every_session' | 'interval', hours: number | null = null, maxTimes: number | null = null) => message({ frequency: { type, hours, maxTimes } });

  it('once: never again after a local or a server impression', () => {
    expect(frequencyAllows(freq('once'), undefined, 1, 0)).toBe(true);
    expect(frequencyAllows(freq('once'), { count: 1, last: 0, session: 1 }, 2, 0)).toBe(false);
    expect(frequencyAllows({ ...freq('once'), serverShownCount: 1 }, undefined, 1, 0)).toBe(false);
  });

  it('every_session: once per session, capped by max(local, server)', () => {
    expect(frequencyAllows(freq('every_session'), { count: 1, last: 0, session: 3 }, 3, 0)).toBe(false);
    expect(frequencyAllows(freq('every_session'), { count: 1, last: 0, session: 3 }, 4, 0)).toBe(true);
    expect(frequencyAllows(freq('every_session', null, 2), { count: 1, last: 0, session: 3 }, 4, 0)).toBe(true);
    expect(frequencyAllows({ ...freq('every_session', null, 2), serverShownCount: 2 }, { count: 1, last: 0, session: 3 }, 4, 0)).toBe(false);
  });

  it('interval: after `hours` since the later of the local and the server time', () => {
    const m = freq('interval', 24, 3);
    expect(frequencyAllows(m, undefined, 1, 0)).toBe(true);
    expect(frequencyAllows(m, { count: 1, last: 0, session: 1 }, 1, 24 * H - 1)).toBe(false);
    expect(frequencyAllows(m, { count: 1, last: 0, session: 1 }, 1, 24 * H)).toBe(true);
    expect(frequencyAllows({ ...m, serverLastShownAt: 10 * H }, { count: 1, last: 0, session: 1 }, 1, 24 * H)).toBe(false);
    expect(frequencyAllows({ ...m, serverShownCount: 3 }, { count: 1, last: 0, session: 1 }, 1, 100 * H)).toBe(false);
  });
});

describe('selection', () => {
  it('picks the highest priority, ties to the smallest id (numerically for digit ids)', () => {
    const list = [message({ id: 'b', priority: 5 }), message({ id: 'a', priority: 5 }), message({ id: 'c', priority: 1 })];
    expect(selectMessage(list, ctx())?.id).toBe('a');
    expect(selectMessage([message({ id: '10' }), message({ id: '9' })], ctx())?.id).toBe('9');
    expect(selectMessage([message({ id: 'c', priority: 9 }), ...list], ctx())?.id).toBe('c');
  });

  it('re-checks the schedule window and skips ineligible messages', () => {
    const late = message({ id: 'a', priority: 9, startsAt: 2_000_000 });
    const over = message({ id: 'b', priority: 8, endsAt: 1_000_000 });
    const gated = message({ id: 'c', priority: 7, triggers: [{ type: 'event', name: 'x' }] });
    const fine = message({ id: 'd', priority: 1 });
    expect(selectMessage([late, over, gated, fine], ctx())?.id).toBe('d');
    expect(selectMessage([late, over, gated, fine], ctx({ moment: { type: 'event', name: 'x' } }))?.id).toBe('c');
    expect(selectMessage([late, over], ctx())).toBeNull();
  });
});

describe('storage', () => {
  it('splits values into ASCII chunks expo-secure-store accepts and reads them back', async () => {
    const store = new MemoryStore();
    const text = 'x'.repeat(CHUNK_SIZE * 2 + 5);
    expect(await writeChunked(store, 'k', text, 4)).toBe(true);
    expect(await readChunked(store, 'k')).toBe(text);
    // A shorter value replaces it and the old slot's chunks are removed.
    expect(await writeChunked(store, 'k', 'short', 4)).toBe(true);
    expect(await readChunked(store, 'k')).toBe('short');
    expect([...store.items.keys()].sort()).toEqual(['k', 'k_1_0']);
    expect(await writeChunked(store, 'k', 'x'.repeat(CHUNK_SIZE * 4 + 1), 4)).toBe(false);
    expect(await readChunked(store, 'k')).toBe('short');
  });

  it('keeps the previous value when a write fails halfway', async () => {
    const store = new MemoryStore();
    await writeChunked(store, 'k', 'old', 4);
    store.failWrites = true;
    expect(await writeChunked(store, 'k', 'new', 4)).toBe(false);
    store.failWrites = false;
    expect(await readChunked(store, 'k')).toBe('old');
  });

  it('round-trips a large non-ASCII list with every stored value under 2 KB', async () => {
    const store = new MemoryStore();
    const messages = Array.from({ length: 50 }, (_, i) => rawMessage({ id: `m${i}` }, { body: `Größer 日本語 🎉 ${'ü'.repeat(40)}` }));
    expect(await saveCache(store, { etag: '"abc"', subscriberId: 's1', messages })).toBe(true);
    for (const value of store.items.values()) expect(Buffer.byteLength(value, 'utf8')).toBeLessThanOrEqual(2048);
    const loaded = await loadCache(store);
    expect(loaded?.etag).toBe('"abc"');
    expect(loaded?.messages).toEqual(messages);
  });

  it('cuts a list that does not fit and forgets its ETag', async () => {
    const store = new MemoryStore();
    const messages = Array.from({ length: 50 }, (_, i) => rawMessage({ id: `m${i}` }, { body: 'b'.repeat(1000) + i }));
    expect(await saveCache(store, { etag: '"abc"', subscriberId: 's1', messages })).toBe(true);
    const loaded = (await loadCache(store))!;
    expect(loaded.etag).toBeNull();
    expect(loaded.messages.length).toBeLessThan(50);
    expect(loaded.messages[0]).toEqual(messages[0]);
  });

  it('round-trips the per-message state and survives garbage', async () => {
    const store = new MemoryStore();
    await saveState(store, { sessions: 4, messages: { a: { count: 2, last: 123, session: 4 }, b: { count: 1, last: null, session: 1 } } });
    expect(await loadState(store)).toEqual({ sessions: 4, messages: { a: { count: 2, last: 123, session: 4 }, b: { count: 1, last: null, session: 1 } } });
    store.items.set(IAM_KEYS.state, 'not json');
    expect(await loadState(store)).toEqual({ sessions: 0, messages: {} });
  });
});
