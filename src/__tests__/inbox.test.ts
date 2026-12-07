/** Message Center (inbox): `Pushee.inbox.*` against the contract, retries, 401, the unread count, and the store behind the UI. */
import { type Exchange, loadContractExamples } from './contract/parser';
import { APP_KEY, type RecordedRequest, rig } from './harness';
import { INBOX_MAX_ATTEMPTS, INBOX_REGISTRATION_WAIT_MS } from '../client';
import { PusheeError } from '../errors';
import { formatRelativeTime, parseInboxMessage } from '../inbox';
import { type InboxApi, InboxStore } from '../inbox-store';
import type { PusheeInboxListOptions, PusheeInboxMessage, PusheeInboxPage } from '../types';

const contract = loadContractExamples();
const UNAUTH = contract.examples.unauthenticated;
const VARS = {
  subscriber_id: '01jc5x3k9m2v7n4q8r6t0y1zab',
  inbox_message_id: '01jd0000000000000000000001',
  older_inbox_message_id: '01jd0000000000000000000000',
  inbox_notification_id: '01jc0000000000000000000009',
  welcome_notification_id: '01jc0000000000000000000001',
  inbox_cursor: 'eyJjIjoiMjAyNi0xMi0wNiJ9',
};
const INBOX = /^\/api\/v1\/sdk\/devices\/[^/]+\/inbox/;

function fill(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(/\{\{(\w+)\}\}/g, (_, k: string) => (VARS as Record<string, string>)[k] ?? `{{${k}}}`);
  if (Array.isArray(value)) return value.map(fill);
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v)]));
  return value;
}

const inboxExchanges = contract.exchanges.filter((e) => e.path.includes('/inbox'));
const exchange = (method: string, suffix: RegExp, status: number): Exchange => {
  const hit = inboxExchanges.find((e) => e.method === method && suffix.test(e.path) && e.status === status);
  if (hit === undefined) throw new Error(`No contract inbox example ${method} ${suffix} ${status}`);
  return hit;
};

/** A rig whose server answers the contract's inbox example for the request, by method and path. */
async function inboxRig() {
  const r = rig('ios');
  r.server.subscriberId = VARS.subscriber_id;
  const base = r.server.fallback;
  r.server.fallback = (req: RecordedRequest) => {
    const hit = inboxExchanges.find((e) => e.method === req.method && fill(e.path) === req.path && e.status < 400);
    if (hit !== undefined) return { status: hit.status, body: hit.response === null ? undefined : fill(hit.response) };
    return base(req);
  };
  await r.init();
  return r;
}

const wire = (m: Record<string, unknown>): PusheeInboxMessage => parseInboxMessage(m)!;

describe('the contract fixture has the inbox', () => {
  it('lists every inbox route', () => {
    const routes = new Set(inboxExchanges.map((e) => `${e.method} ${e.path.replace(/\?.*$/, '')}`));
    expect(routes).toEqual(
      new Set([
        'GET /api/v1/sdk/devices/{{subscriber_id}}/inbox',
        'GET /api/v1/sdk/devices/{{subscriber_id}}/inbox/unread-count',
        'POST /api/v1/sdk/devices/{{subscriber_id}}/inbox/{{inbox_message_id}}/read',
        'POST /api/v1/sdk/devices/{{subscriber_id}}/inbox/{{inbox_message_id}}/unread',
        'POST /api/v1/sdk/devices/{{subscriber_id}}/inbox/read-all',
        'DELETE /api/v1/sdk/devices/{{subscriber_id}}/inbox/{{older_inbox_message_id}}',
      ]),
    );
  });
});

describe('Pushee.inbox wire format', () => {
  it('lists a page exactly as the contract shows it, with the device headers', async () => {
    const r = await inboxRig();
    const ex = exchange('GET', /inbox\?limit=1$/, 200);
    const page = await r.client.inboxList({ limit: 1 });

    const [req] = r.server.of(INBOX);
    expect(req.method).toBe('GET');
    expect(req.url).toBe('https://pushee.io' + fill(ex.path));
    expect(req.body).toBeUndefined();
    expect(req.headers).toMatchObject({ Accept: 'application/json', 'X-Pushee-App-Key': APP_KEY, 'X-Pushee-Device-Secret': r.store.items.get('pushee_device_secret') });

    const response = fill(ex.response) as { data: Record<string, unknown>[]; next_cursor: string; unread_count: number };
    expect(page).toEqual({
      messages: [
        {
          id: VARS.inbox_message_id,
          notificationId: VARS.inbox_notification_id,
          title: 'Your order shipped',
          body: 'Arrives Tuesday',
          imageUrl: null,
          data: { deep_link: 'acme://orders/42' },
          read: false,
          readAt: null,
          createdAt: '2026-12-06T09:30:00+00:00',
        },
      ],
      nextCursor: response.next_cursor,
      unreadCount: response.unread_count,
    });
  });

  it('pages with the opaque cursor and stops at next_cursor null', async () => {
    const r = await inboxRig();
    const first = await r.client.inboxList({ limit: 1 });
    const second = await r.client.inboxList({ limit: 1, cursor: first.nextCursor });

    expect(r.server.of(INBOX)[1].path).toBe(fill(exchange('GET', /cursor=/, 200).path));
    expect(second.messages.map((m) => m.id)).toEqual([VARS.older_inbox_message_id]);
    expect(second.messages[0]).toMatchObject({ body: null, data: null, notificationId: VARS.welcome_notification_id });
    expect(second.nextCursor).toBeNull();
  });

  it('URL-encodes the cursor, sends the default limit and unread=1', async () => {
    const r = await inboxRig();
    r.server.once(INBOX, { status: 200, body: { data: [], next_cursor: null, unread_count: 0 } });
    r.server.once(INBOX, { status: 200, body: { data: [], next_cursor: null, unread_count: 0 } });
    await r.client.inboxList({ cursor: 'a+b/c=', unreadOnly: true });
    await r.client.inboxList();
    expect(r.server.of(INBOX).map((q) => q.path.replace(/^.*\/inbox/, ''))).toEqual(['?limit=20&cursor=a%2Bb%2Fc%3D&unread=1', '?limit=20']);
  });

  it('marks read and unread, reads the count, marks all read and deletes per the contract', async () => {
    const r = await inboxRig();
    const read = await r.client.inboxMarkRead(VARS.inbox_message_id);
    expect(read).toEqual(wire(fill(exchange('POST', /\/read$/, 200).response) as Record<string, unknown>));
    expect(read).toMatchObject({ read: true, readAt: '2026-12-06T09:31:00+00:00' });

    await expect(r.client.inboxUnreadCount()).resolves.toBe(1);
    await expect(r.client.inboxMarkUnread(VARS.inbox_message_id)).resolves.toMatchObject({ read: false, readAt: null });
    await expect(r.client.inboxMarkAllRead()).resolves.toBeUndefined();
    await expect(r.client.inboxDelete(VARS.older_inbox_message_id)).resolves.toBeUndefined();

    expect(r.server.of(INBOX).map((q) => `${q.method} ${q.path}`)).toEqual(
      [
        exchange('POST', /\/read$/, 200),
        exchange('GET', /unread-count$/, 200),
        exchange('POST', /\/unread$/, 200),
        exchange('POST', /read-all$/, 200),
        exchange('DELETE', /inbox\/\{\{older_inbox_message_id\}\}$/, 204),
      ].map((e) => `${e.method} ${fill(e.path)}`),
    );
    expect(r.server.of(INBOX).every((q) => q.body === undefined)).toBe(true);
    expect(r.client.getInboxUnreadCount()).toBe(0);
  });

  it('treats a 404 on delete as success (already gone) but rejects a 404 on read', async () => {
    const r = await inboxRig();
    const gone = exchange('DELETE', /older_inbox_message_id/, 404);
    r.server.once(INBOX, { status: gone.status, body: gone.response });
    await expect(r.client.inboxDelete(VARS.older_inbox_message_id)).resolves.toBeUndefined();

    r.server.once(INBOX, { status: 404, body: { message: 'Not found.' } });
    await expect(r.client.inboxMarkRead('01jdunknown')).rejects.toMatchObject({ code: 'request_failed', status: 404 });
  });

  it('rejects a 422 with its field names and does not retry it', async () => {
    const r = await inboxRig();
    const invalid = exchange('GET', /limit=100$/, 422);
    r.server.once(INBOX, { status: 422, body: invalid.response });
    // The SDK refuses limit=100 itself; a 422 for another reason (an expired cursor) still surfaces.
    await expect(r.client.inboxList({ cursor: 'stale' })).rejects.toMatchObject({ code: 'request_failed', status: 422, fields: ['limit'] });
    expect(r.server.of(INBOX)).toHaveLength(1);
  });

  it('checks arguments locally and sends nothing for invalid ones', async () => {
    const r = await inboxRig();
    for (const options of [{ limit: 0 }, { limit: 51 }, { limit: 1.5 }, { cursor: '' }] as PusheeInboxListOptions[]) {
      await expect(r.client.inboxList(options)).rejects.toMatchObject({ code: 'invalid_argument' });
    }
    await expect(r.client.inboxMarkRead('')).rejects.toMatchObject({ code: 'invalid_argument' });
    await expect(r.client.inboxDelete('x'.repeat(65))).rejects.toMatchObject({ code: 'invalid_argument' });
    expect(r.server.of(INBOX)).toHaveLength(0);
  });

  it('URL-encodes message ids', async () => {
    const r = await inboxRig();
    r.server.once(INBOX, { status: 204 });
    await r.client.inboxDelete('a/b?c');
    expect(r.server.of(INBOX)[0].path).toBe(`/api/v1/sdk/devices/${VARS.subscriber_id}/inbox/a%2Fb%3Fc`);
  });

  it('drops malformed entries and http image URLs from a page', async () => {
    const r = await inboxRig();
    const ok = { id: 'm1', notification: 'n1', title: 'Hi', body: null, image_url: 'http://insecure.example.com/a.png', data: null, read: true, read_at: null, created_at: '2026-12-06T09:30:00+00:00' };
    r.server.once(INBOX, { status: 200, body: { data: [ok, { id: 'm2' }, 'junk', { ...ok, id: 'm3', image_url: 'https://cdn.example.com/a.png' }], next_cursor: null, unread_count: 0 } });
    const page = await r.client.inboxList();
    expect(page.messages.map((m) => [m.id, m.imageUrl])).toEqual([
      ['m1', null],
      ['m3', 'https://cdn.example.com/a.png'],
    ]);
  });

  it('rejects before init', async () => {
    const r = rig('ios');
    await expect(r.client.inboxList()).rejects.toMatchObject({ code: 'not_initialized' });
    await expect(r.client.inboxUnreadCount()).rejects.toMatchObject({ code: 'not_initialized' });
  });
});

describe('inbox retries and 401', () => {
  it('retries a 5xx with backoff and resolves', async () => {
    const r = await inboxRig();
    r.server.once(INBOX, { status: 503 });
    const p = r.client.inboxUnreadCount();
    await r.settle();
    expect(r.server.of(INBOX)).toHaveLength(1);
    expect(r.clock.fireNext()).toBe(1_000); // attempt 0 with random() = 1: the full second
    await expect(p).resolves.toBe(1);
    expect(r.server.of(INBOX)).toHaveLength(2);
  });

  it('honours Retry-After on a 429', async () => {
    const r = await inboxRig();
    const limited = contract.examples['rate-limited'];
    r.server.once(INBOX, { status: 429, body: limited, headers: { 'Retry-After': '3' } });
    const p = r.client.inboxUnreadCount();
    await r.settle();
    expect(r.clock.fireNext()).toBe(3_000 + 1_000);
    await expect(p).resolves.toBe(1);
  });

  it(`gives up after ${INBOX_MAX_ATTEMPTS} attempts on network errors`, async () => {
    const r = await inboxRig();
    for (let i = 0; i < INBOX_MAX_ATTEMPTS; i++) r.server.once(INBOX, 'network-error');
    const p = r.client.inboxList();
    const outcome = expect(p).rejects.toMatchObject({ code: 'request_failed', status: null });
    for (let i = 1; i < INBOX_MAX_ATTEMPTS; i++) {
      await r.settle();
      r.clock.fireNext();
    }
    await outcome;
    expect(r.server.of(INBOX)).toHaveLength(INBOX_MAX_ATTEMPTS);
    expect(r.clock.timers).toHaveLength(0);
  });

  it('rejects at once when Retry-After is too long for a screen to wait', async () => {
    const r = await inboxRig();
    r.server.once(INBOX, { status: 429, headers: { 'Retry-After': '120' } });
    await expect(r.client.inboxList()).rejects.toMatchObject({ code: 'request_failed', status: 429 });
    expect(r.server.of(INBOX)).toHaveLength(1);
  });

  it('registers again once after a 401 and repeats the call', async () => {
    const r = await inboxRig();
    r.server.once(INBOX, { status: 401, body: UNAUTH });
    await expect(r.client.inboxUnreadCount()).resolves.toBe(1);
    expect(r.server.of('/api/v1/sdk/devices')).toHaveLength(2);
    expect(r.server.of(INBOX)).toHaveLength(2);
    expect(r.logs.some((l) => l.level === 'warn' && l.message.includes('401 to an inbox call'))).toBe(true);
  });

  it('gives up on a second 401', async () => {
    const r = await inboxRig();
    r.server.once(INBOX, { status: 401, body: UNAUTH }).once(INBOX, { status: 401, body: UNAUTH });
    await expect(r.client.inboxMarkAllRead()).rejects.toMatchObject({ code: 'unauthenticated', status: 401 });
    expect(r.server.of('/api/v1/sdk/devices')).toHaveLength(2);
    expect(r.server.of(INBOX)).toHaveLength(2);
  });

  it('waits for the first registration, then calls with the new subscriber id', async () => {
    const r = rig('ios');
    r.native.token = null;
    await r.init();
    const p = r.client.inboxUnreadCount();
    r.server.once(INBOX, { status: 200, body: { unread_count: 4 } });
    await r.settle();
    expect(r.server.of(INBOX)).toHaveLength(0);
    r.native.emit('onPushToken', { token: 'b'.repeat(64) });
    await expect(p).resolves.toBe(4);
    expect(r.server.of(INBOX)[0].path).toBe(`/api/v1/sdk/devices/${r.server.subscriberId}/inbox/unread-count`);
  });

  it('rejects with not_registered when no registration arrives in time', async () => {
    const r = rig('ios');
    r.native.token = null;
    await r.init();
    const p = r.client.inboxList();
    await r.settle();
    r.clock.advance(INBOX_REGISTRATION_WAIT_MS);
    await expect(p).rejects.toMatchObject({ code: 'not_registered' });
  });

  it('rejects at once when registration failed for good', async () => {
    const r = rig('ios');
    r.server.once('/api/v1/sdk/devices', { status: 404, body: { message: 'Not found.' } });
    await r.init();
    await expect(r.client.inboxList()).rejects.toMatchObject({ code: 'request_failed', status: 404 });
    expect(r.server.of(INBOX)).toHaveLength(0);
  });

  it('never logs the device secret, message ids or message content', async () => {
    const r = await inboxRig();
    await r.client.inboxList({ limit: 1 });
    r.server.once(INBOX, { status: 422, body: { message: 'Your order shipped', errors: { cursor: ['bad'] } } });
    await r.client.inboxList({ cursor: 'zzz' }).catch(() => undefined);
    r.server.once(INBOX, { status: 401, body: UNAUTH }).once(INBOX, { status: 401, body: UNAUTH });
    await r.client.inboxMarkRead(VARS.inbox_message_id).catch(() => undefined);
    const text = r.logs.map((l) => l.message).join('\n');
    expect(text).not.toContain(r.store.items.get('pushee_device_secret')!);
    expect(text).not.toContain(VARS.inbox_message_id);
    expect(text).not.toContain('Your order shipped');
    expect(text).toContain('fields: cursor');
  });
});

describe('the observable unread count', () => {
  it('tells listeners the count from lists, reads and read-all, and refreshes after a read', async () => {
    const r = await inboxRig();
    const seen: number[] = [];
    r.client.addInboxUnreadCountListener((n) => seen.push(n));
    await r.client.inboxList({ limit: 1 });
    expect(seen).toEqual([2]);

    await r.client.inboxMarkRead(VARS.inbox_message_id);
    await r.settle();
    expect(r.server.of(/\/unread-count$/)).toHaveLength(1);
    expect(seen).toEqual([2, 1]);

    await r.client.inboxMarkAllRead();
    expect(seen).toEqual([2, 1, 0]);
  });

  it('sends the current value to a new listener and stops after remove()', async () => {
    const r = await inboxRig();
    await r.client.inboxUnreadCount();
    const seen: number[] = [];
    const sub = r.client.addInboxUnreadCountListener((n) => seen.push(n));
    expect(seen).toEqual([1]);
    sub.remove();
    await r.client.inboxMarkAllRead();
    expect(seen).toEqual([1]);
  });

  it('refreshes on foreground and when a Pushee push arrives, only while someone listens', async () => {
    const r = await inboxRig();
    r.native.emit('onForeground', {} as never);
    await r.settle();
    expect(r.server.of(/\/unread-count$/)).toHaveLength(0);

    r.client.addInboxUnreadCountListener(() => undefined);
    r.native.emit('onForeground', {} as never);
    await r.settle();
    expect(r.server.of(/\/unread-count$/)).toHaveLength(1);

    r.native.emit('onNotificationReceived', { payload: contract.examples['payload-ios'] as Record<string, unknown> } as never);
    await r.settle();
    expect(r.server.of(/\/unread-count$/)).toHaveLength(2);

    r.native.emit('onNotificationReceived', { payload: { aps: { alert: 'not from Pushee' } } } as never);
    await r.settle();
    expect(r.server.of(/\/unread-count$/)).toHaveLength(2);
  });

  it('coalesces refreshes that overlap', async () => {
    const r = await inboxRig();
    r.client.addInboxUnreadCountListener(() => undefined);
    r.client.refreshUnreadCount();
    r.client.refreshUnreadCount();
    r.client.refreshUnreadCount();
    await r.settle();
    expect(r.server.of(/\/unread-count$/)).toHaveLength(2);
  });
});

// -------------------------------------------------------------------------------------------------
// InboxStore (useInbox / <PusheeInbox />)
// -------------------------------------------------------------------------------------------------

function message(n: number, read = false): PusheeInboxMessage {
  return { id: `m${n}`, notificationId: `n${n}`, title: `Title ${n}`, body: null, imageUrl: null, data: null, read, readAt: read ? '2026-12-06T10:00:00+00:00' : null, createdAt: '2026-12-06T09:00:00+00:00' };
}

/** An inbox of `total` messages (newest first) served in pages, with controllable failures. */
class FakeInbox implements InboxApi {
  messages: PusheeInboxMessage[];
  calls: string[] = [];
  fail: PusheeError | null = null;
  gate: Promise<void> | null = null;
  constructor(total: number) {
    this.messages = Array.from({ length: total }, (_, i) => message(total - i));
  }
  private async run<T>(what: string, fn: () => T): Promise<T> {
    this.calls.push(what);
    if (this.gate !== null) await this.gate;
    if (this.fail !== null) throw this.fail;
    return fn();
  }
  list(o: PusheeInboxListOptions = {}): Promise<PusheeInboxPage> {
    return this.run(`list ${o.cursor ?? '-'} ${o.limit}`, () => {
      const start = o.cursor !== undefined && o.cursor !== null ? Number(o.cursor) : 0;
      const limit = o.limit ?? 20;
      const pool = o.unreadOnly === true ? this.messages.filter((m) => !m.read) : this.messages;
      const slice = pool.slice(start, start + limit);
      return { messages: slice, nextCursor: start + limit < pool.length ? String(start + limit) : null, unreadCount: this.messages.filter((m) => !m.read).length };
    });
  }
  markRead(id: string) {
    return this.run(`read ${id}`, () => this.set(id, true));
  }
  markUnread(id: string) {
    return this.run(`unread ${id}`, () => this.set(id, false));
  }
  markAllRead() {
    return this.run('read-all', () => {
      this.messages = this.messages.map((m) => ({ ...m, read: true }));
    });
  }
  delete(id: string) {
    return this.run(`delete ${id}`, () => {
      this.messages = this.messages.filter((m) => m.id !== id);
    });
  }
  private set(id: string, read: boolean): PusheeInboxMessage {
    const m = this.messages.find((x) => x.id === id);
    if (m === undefined) throw new PusheeError('request_failed', 'Request failed with 404.', 404);
    const updated = { ...m, read, readAt: read ? '2026-12-06T11:00:00+00:00' : null };
    this.messages = this.messages.map((x) => (x.id === id ? updated : x));
    return updated;
  }
}

describe('InboxStore', () => {
  it('loads the first page, then older pages until the cursor runs out', async () => {
    const api = new FakeInbox(5);
    const store = new InboxStore(api, { pageSize: 2 });
    expect(store.getState().status).toBe('idle');
    const loading = store.refresh();
    expect(store.getState().status).toBe('loading');
    await loading;
    expect(store.getState()).toMatchObject({ status: 'ready', hasMore: true, unreadCount: 5 });
    await store.loadMore();
    await store.loadMore();
    await store.loadMore(); // last page reached: no request
    expect(store.getState().messages.map((m) => m.id)).toEqual(['m5', 'm4', 'm3', 'm2', 'm1']);
    expect(store.getState().hasMore).toBe(false);
    expect(api.calls).toEqual(['list - 2', 'list 2 2', 'list 4 2']);
  });

  it('notifies subscribers and asks for unread messages only when told to', async () => {
    const api = new FakeInbox(3);
    api.messages[0] = { ...api.messages[0], read: true };
    const store = new InboxStore(api, { unreadOnly: true });
    let notified = 0;
    const unsubscribe = store.subscribe(() => (notified += 1));
    await store.refresh();
    expect(store.getState().messages.map((m) => m.id)).toEqual(['m2', 'm1']);
    expect(notified).toBeGreaterThan(0);
    unsubscribe();
  });

  it('does not load more while a load runs, and drops pages that a refresh made stale', async () => {
    const api = new FakeInbox(4);
    const store = new InboxStore(api, { pageSize: 2 });
    await store.refresh();
    let open!: () => void;
    api.gate = new Promise((r) => (open = r));
    const more = store.loadMore();
    void store.loadMore(); // ignored: already loading
    api.messages.unshift(message(9));
    const refresh = store.refresh();
    open();
    api.gate = null;
    await Promise.all([more, refresh]);
    expect(store.getState().messages.map((m) => m.id)).toEqual(['m9', 'm4']);
    expect(api.calls.filter((c) => c.startsWith('list 2'))).toHaveLength(1);
  });

  it('dedupes a message that moved between pages', async () => {
    const api = new FakeInbox(3);
    const store = new InboxStore(api, { pageSize: 2 });
    await store.refresh();
    api.messages.unshift(message(7)); // shifts m3 onto the next page
    await store.loadMore();
    expect(store.getState().messages.map((m) => m.id)).toEqual(['m3', 'm2', 'm1']);
  });

  it('shows the error state on a failed first load and recovers on retry', async () => {
    const api = new FakeInbox(1);
    api.fail = new PusheeError('request_failed', 'Network error.');
    const store = new InboxStore(api);
    await store.refresh();
    expect(store.getState()).toMatchObject({ status: 'error', messages: [] });
    expect(store.getState().error?.code).toBe('request_failed');
    api.fail = null;
    await store.refresh();
    expect(store.getState()).toMatchObject({ status: 'ready', error: null });
  });

  it('keeps the loaded messages when an older page fails', async () => {
    const api = new FakeInbox(3);
    const store = new InboxStore(api, { pageSize: 2 });
    await store.refresh();
    api.fail = new PusheeError('request_failed', 'x');
    await store.loadMore();
    expect(store.getState()).toMatchObject({ status: 'ready', hasMore: true });
    expect(store.getState().messages).toHaveLength(2);
  });

  it('marks read optimistically and keeps the server version', async () => {
    const api = new FakeInbox(2);
    const store = new InboxStore(api);
    await store.refresh();
    let open!: () => void;
    api.gate = new Promise((r) => (open = r));
    const p = store.markRead('m2');
    expect(store.getState().messages[0].read).toBe(true);
    expect(store.getState().unreadCount).toBe(1);
    open();
    api.gate = null;
    await expect(p).resolves.toMatchObject({ id: 'm2', readAt: '2026-12-06T11:00:00+00:00' });
    expect(store.getState().messages[0].readAt).toBe('2026-12-06T11:00:00+00:00');
  });

  it('rolls a failed read back', async () => {
    const api = new FakeInbox(2);
    const store = new InboxStore(api);
    await store.refresh();
    api.fail = new PusheeError('request_failed', 'x', 500);
    await expect(store.markRead('m2')).rejects.toMatchObject({ status: 500 });
    expect(store.getState().messages[0]).toMatchObject({ read: false, readAt: null });
    expect(store.getState().unreadCount).toBe(2);
  });

  it('removes a message the server no longer has (404 on read)', async () => {
    const api = new FakeInbox(2);
    const store = new InboxStore(api);
    await store.refresh();
    api.messages = api.messages.filter((m) => m.id !== 'm2');
    await expect(store.markRead('m2')).resolves.toBeNull();
    expect(store.getState().messages.map((m) => m.id)).toEqual(['m1']);
    expect(store.getState().unreadCount).toBe(1);
  });

  it('marks unread, and marks all read with rollback on failure', async () => {
    const api = new FakeInbox(2);
    api.messages = api.messages.map((m) => ({ ...m, read: true }));
    const store = new InboxStore(api);
    await store.refresh();
    await store.markUnread('m1');
    expect(store.getState().unreadCount).toBe(1);
    api.fail = new PusheeError('request_failed', 'x');
    await expect(store.markAllRead()).rejects.toBeInstanceOf(PusheeError);
    expect(store.getState().messages.find((m) => m.id === 'm1')?.read).toBe(false);
    expect(store.getState().unreadCount).toBe(1);
    api.fail = null;
    await store.markAllRead();
    expect(store.getState().messages.every((m) => m.read)).toBe(true);
    expect(store.getState().unreadCount).toBe(0);
  });

  it('deletes optimistically and puts the message back where it was when the call fails', async () => {
    const api = new FakeInbox(3);
    const store = new InboxStore(api);
    await store.refresh();
    api.fail = new PusheeError('request_failed', 'x');
    await expect(store.delete('m2')).rejects.toBeInstanceOf(PusheeError);
    expect(store.getState().messages.map((m) => m.id)).toEqual(['m3', 'm2', 'm1']);
    expect(store.getState().unreadCount).toBe(3);
    api.fail = null;
    await store.delete('m2');
    expect(store.getState().messages.map((m) => m.id)).toEqual(['m3', 'm1']);
    expect(store.getState().unreadCount).toBe(2);
    await store.delete('unknown'); // not in the list: nothing to do
    expect(api.calls.filter((c) => c.startsWith('delete'))).toEqual(['delete m2', 'delete m2']);
  });

  it('reloads when the unread count changed elsewhere', async () => {
    const api = new FakeInbox(2);
    const store = new InboxStore(api);
    store.syncUnreadCount(5); // not loaded yet: ignored
    await store.refresh();
    store.syncUnreadCount(2); // same: ignored
    expect(api.calls).toEqual(['list - 20']);
    api.messages.unshift(message(3));
    store.syncUnreadCount(3);
    await new Promise((r) => setImmediate(r));
    expect(store.getState().messages.map((m) => m.id)).toEqual(['m3', 'm2', 'm1']);
  });
});

describe('formatRelativeTime', () => {
  const now = Date.parse('2026-12-07T12:00:00Z');

  it('uses Intl.RelativeTimeFormat', () => {
    expect(formatRelativeTime('2026-12-07T11:59:30Z', now, 'en')).toBe('now');
    expect(formatRelativeTime('2026-12-07T11:55:00Z', now, 'en')).toBe('5 min. ago');
    expect(formatRelativeTime('2026-12-07T09:00:00Z', now, 'en')).toBe('3 hr. ago');
    expect(formatRelativeTime('2026-12-06T09:00:00Z', now, 'en')).toBe('yesterday');
    expect(formatRelativeTime('2026-12-04T09:00:00Z', now, 'de')).toBe('vor 3 Tagen');
  });

  it('shows a date after a week, and nothing for an invalid time', () => {
    expect(formatRelativeTime('2026-11-20T09:00:00Z', now, 'en-US')).toBe('Nov 20');
    expect(formatRelativeTime('2025-11-20T09:00:00Z', now, 'en-US')).toBe('Nov 20, 2025');
    expect(formatRelativeTime('not a date', now)).toBe('');
  });

  it('falls back to a compact form without Intl.RelativeTimeFormat', () => {
    const original = Intl.RelativeTimeFormat;
    try {
      (Intl as { RelativeTimeFormat?: unknown }).RelativeTimeFormat = undefined;
      expect(formatRelativeTime('2026-12-07T11:59:30Z', now)).toBe('now');
      expect(formatRelativeTime('2026-12-07T11:55:00Z', now)).toBe('5m');
      expect(formatRelativeTime('2026-12-07T09:00:00Z', now)).toBe('3h');
      expect(formatRelativeTime('2026-12-05T09:00:00Z', now)).toBe('2d');
    } finally {
      (Intl as { RelativeTimeFormat?: unknown }).RelativeTimeFormat = original;
    }
  });
});
