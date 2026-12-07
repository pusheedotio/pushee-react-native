/** In-app messages over HTTP: the GET with ETags, 401 recovery, fallbacks, and events through the retry queue (contract, "In-app messages"). */
import { find, loadContractExamples } from './contract/parser';
import { APP_KEY, rig } from './harness';
import { IN_APP_LIST } from './inapp-fixtures';
import { InAppController, type PresentedMessage } from '../inAppMessages/controller';
import { createLogger } from '../log';

const contract = loadContractExamples();
const LIST_PATH = /\/in-app-messages(\?|$)/;
const EVENTS_PATH = /\/in-app-messages\/[^/]+\/events$/;
const NO_ETAG = { etag: null, etagSubscriberId: null, language: 'de-AT' };

function fill(value: unknown, vars: Record<string, string>): unknown {
  return JSON.parse(JSON.stringify(value).replace(/\{\{(\w+)\}\}/g, (m, name: string) => vars[name] ?? m));
}

describe('GET /api/v1/sdk/devices/{id}/in-app-messages', () => {
  it('sends the contract\'s request with the device secret and returns body and ETag', async () => {
    const example = find(contract, 'GET', '/api/v1/sdk/devices/{{subscriber_id}}/in-app-messages', 200);
    const r = rig('ios');
    await r.init();
    r.server.once(LIST_PATH, { status: 200, body: IN_APP_LIST, headers: { ETag: '"abc"' } });
    const outcome = await r.client.fetchInAppMessages(NO_ETAG);

    const [req] = r.server.of(LIST_PATH);
    expect(req.method).toBe('GET');
    expect(req.path).toBe(fill(example.path, { subscriber_id: r.server.subscriberId }));
    expect(req.headers['X-Pushee-App-Key']).toBe(APP_KEY);
    expect(req.headers['X-Pushee-Device-Secret']).toBe(r.store.items.get('pushee_device_secret'));
    expect(req.headers['If-None-Match']).toBeUndefined();
    expect(req.body).toBeUndefined();
    expect(outcome).toEqual({ kind: 'ok', body: IN_APP_LIST, etag: '"abc"', subscriberId: r.server.subscriberId });
  });

  it('sends If-None-Match only for the same subscriber and treats 304 as success', async () => {
    const r = rig('ios');
    await r.init();
    r.server.once(LIST_PATH, { status: 304 });
    expect(await r.client.fetchInAppMessages({ etag: '"abc"', etagSubscriberId: r.server.subscriberId, language: null })).toEqual({
      kind: 'not_modified',
      subscriberId: r.server.subscriberId,
    });
    r.server.once(LIST_PATH, { status: 200, body: { messages: [] } });
    await r.client.fetchInAppMessages({ etag: '"abc"', etagSubscriberId: 'someone-else', language: null });
    const [first, second] = r.server.of(LIST_PATH);
    expect(first.headers['If-None-Match']).toBe('"abc"');
    expect(first.path).toBe(`/api/v1/sdk/devices/${r.server.subscriberId}/in-app-messages`);
    expect(second.headers['If-None-Match']).toBeUndefined();
  });

  it('registers again after a 401 and retries once; a second 401 falls back to the cache', async () => {
    const r = rig('ios');
    await r.init();
    r.server.once(LIST_PATH, { status: 401, body: contract.examples.unauthenticated }).once(LIST_PATH, { status: 200, body: { messages: [] } });
    expect((await r.client.fetchInAppMessages(NO_ETAG)).kind).toBe('ok');
    expect(r.server.of('/api/v1/sdk/devices')).toHaveLength(2);
    expect(r.server.of(LIST_PATH)).toHaveLength(2);

    r.server.once(LIST_PATH, { status: 401 }).once(LIST_PATH, { status: 401 });
    expect(await r.client.fetchInAppMessages(NO_ETAG)).toEqual({ kind: 'unavailable', retryAfterSeconds: null });
    expect(r.server.of(LIST_PATH)).toHaveLength(4);
    expect(r.server.of('/api/v1/sdk/devices')).toHaveLength(3);
  });

  it('answers network errors, 5xx and 429 with "use the cache" and never schedules a retry', async () => {
    const r = rig('ios');
    await r.init();
    r.server.once(LIST_PATH, 'network-error').once(LIST_PATH, { status: 503 }).once(LIST_PATH, { status: 429, headers: { 'Retry-After': '120' } }).once(LIST_PATH, { status: 404 });
    expect(await r.client.fetchInAppMessages(NO_ETAG)).toEqual({ kind: 'unavailable', retryAfterSeconds: null });
    expect(await r.client.fetchInAppMessages(NO_ETAG)).toEqual({ kind: 'unavailable', retryAfterSeconds: null });
    expect(await r.client.fetchInAppMessages(NO_ETAG)).toEqual({ kind: 'unavailable', retryAfterSeconds: 120 });
    expect(await r.client.fetchInAppMessages(NO_ETAG)).toEqual({ kind: 'unavailable', retryAfterSeconds: null });
    expect(r.clock.timers).toHaveLength(0);
  });

  it('says "not registered" before the device has a subscriber id', async () => {
    const r = rig('ios');
    r.native.token = null;
    await r.init();
    expect(await r.client.fetchInAppMessages(NO_ETAG)).toEqual({ kind: 'unavailable', retryAfterSeconds: null, notRegistered: true });
    expect(r.server.of(LIST_PATH)).toHaveLength(0);
  });
});

describe('POST /api/v1/sdk/devices/{id}/in-app-messages/{message}/events', () => {
  it('sends the contract\'s click body; impression and dismiss without button_id', async () => {
    const example = find(contract, 'POST', '/api/v1/sdk/devices/{{subscriber_id}}/in-app-messages/', 204);
    const r = rig('ios');
    await r.init();
    r.server.fallback = ((original) => (req) => (EVENTS_PATH.test(req.path) ? { status: 204 } : original(req)))(r.server.fallback);
    r.client.trackInAppEvent('msg_1', 'click', 'upgrade');
    r.client.trackInAppEvent('msg_1', 'impression', 'ignored');
    r.client.trackInAppEvent('msg_1', 'dismiss');
    await r.settle();

    const sent = r.server.of(EVENTS_PATH);
    expect(sent.map((s) => s.method)).toEqual(['POST', 'POST', 'POST']);
    expect(sent[0].path).toBe(fill(example.path, { subscriber_id: r.server.subscriberId, in_app_message_id: 'msg_1' }));
    expect(sent[0].body).toEqual(example.request);
    expect(sent[1].body).toEqual({ type: 'impression' });
    expect(sent[2].body).toEqual({ type: 'dismiss' });
    expect(sent[0].headers['X-Pushee-Device-Secret']).toBe(r.store.items.get('pushee_device_secret'));
  });

  it('retries events through the queue after network errors', async () => {
    const r = rig('ios');
    await r.init();
    r.server.once(EVENTS_PATH, 'network-error').once(EVENTS_PATH, { status: 204 });
    r.client.trackInAppEvent('msg_1', 'impression');
    await r.settle();
    expect(r.server.of(EVENTS_PATH)).toHaveLength(1);
    r.clock.fireNext();
    await r.settle();
    expect(r.server.of(EVENTS_PATH)).toHaveLength(2);
  });
});

describe('controller on the real client', () => {
  it('fetches the contract list at session start, shows it and reports the impression', async () => {
    const r = rig('ios');
    await r.init();
    const list = fill(IN_APP_LIST, { in_app_message_id: 'msg_1' }) as { messages: { triggers: unknown[] }[] };
    list.messages[0].triggers = [{ type: 'session_start' }];
    r.server.once(LIST_PATH, { status: 200, body: list, headers: { ETag: '"v1"' } }).once(EVENTS_PATH, { status: 204 });

    const shown: PresentedMessage[] = [];
    const controller = new InAppController({
      api: {
        fetch: (request) => r.client.fetchInAppMessages(request),
        sendEvent: (id, type, buttonId) => r.client.trackInAppEvent(id, type, buttonId),
        setTag: (key, value) => r.client.setTags({ [key]: value }),
        requestPermission: () => r.client.requestPermission(),
        language: () => r.client.getLanguage(),
        onRegistered: (l) => r.client.addRegisteredListener(l),
      },
      store: r.store,
      lifecycle: { isForeground: () => true, subscribe: () => ({ remove: () => undefined }) },
      openUrl: async () => undefined,
      now: r.clock.now,
      setTimer: r.clock.setTimer,
      clearTimer: r.clock.clearTimer,
      logger: createLogger('silent'),
    });
    controller.attachPresenter({ present: (p) => shown.push(p), dismiss: () => undefined });
    await controller.start();
    await controller.idle();
    await r.settle();

    expect(r.server.of(LIST_PATH)[0].path).toBe(`/api/v1/sdk/devices/${r.server.subscriberId}/in-app-messages?language=de-DE`);
    expect(shown.map((p) => p.message.id)).toEqual(['msg_1']);
    expect(r.server.of(EVENTS_PATH).map((s) => s.body)).toEqual([{ type: 'impression' }]);
    expect(r.store.items.get('pushee_iam_cache')).toBeDefined();
    controller.destroy();
  });
});
