/**
 * The SDK's requests compared with the example blocks of docs/sdk-contract.md (via the synced
 * fixture): same method, path, headers, and the same JSON keys and values.
 */
import { find, loadContractExamples } from './contract/parser';
import { ANDROID_TOKEN, APP_KEY, FakeNative, rig } from './harness';
import { parseAndroidPayload, parseIosPayload } from '../payload';
import { SDK_VERSION } from '../version';

const contract = loadContractExamples();
const SUBSCRIBER = '01jc5x3k9m2v7n4q8r6t0y1zab';
const DEVICE_ID = '3f2b8c1e-9a47-4d6e-b1c5-7e0a2d94f8aa';

/** Replaces `{{placeholders}}` the way the server's contract test does. */
function fill(value: unknown, vars: Record<string, string>): unknown {
  return JSON.parse(JSON.stringify(value).replace(/\{\{(\w+)\}\}/g, (m, name: string) => vars[name] ?? m));
}

const DOCUMENTED_REGISTRATION_FIELDS = [
  'device_secret',
  'platform',
  'app_identifier',
  'token',
  'device_id',
  'sdk_version',
  'apns_environment',
  'notifications_enabled',
  'timezone',
  'language',
  'country',
  'app_version',
  'os_version',
  'device_model',
];

function iosRig() {
  const r = rig('ios');
  // A fixed device id so the body can equal the contract example byte for byte.
  (r.client as unknown as { randomUUID: () => string }).randomUUID = () => DEVICE_ID;
  return r;
}

describe('POST /api/v1/sdk/devices', () => {
  it('sends exactly the contract\'s first-registration body on a first iOS launch', async () => {
    const example = find(contract, 'POST', '/api/v1/sdk/devices', 201);
    const r = iosRig();
    r.server.once('/api/v1/sdk/devices', { status: 201, body: fill(example.response, { subscriber_id: SUBSCRIBER }) });
    await r.init();

    const [req] = r.server.of('/api/v1/sdk/devices');
    const secret = r.store.items.get('pushee_device_secret')!;
    expect(req.method).toBe('POST');
    expect(req.url).toBe('https://pushee.io/api/v1/sdk/devices');
    // The contract's example names a version; the SDK sends its own (package.json, units.test.ts).
    expect(req.body).toEqual({ ...(fill(example.request, { device_secret: secret }) as object), sdk_version: SDK_VERSION });
    expect(r.client.getSubscriberId()).toBe(SUBSCRIBER);
  });

  it('sends the app key, JSON headers and no device-secret header on registration', async () => {
    const r = iosRig();
    await r.init();
    const [req] = r.server.of('/api/v1/sdk/devices');
    expect(req.headers).toEqual({ Accept: 'application/json', 'Content-Type': 'application/json', 'X-Pushee-App-Key': APP_KEY });
  });

  it('repeats the registration on the next launch with the same secret, device id and token (200, same id)', async () => {
    const repeat = find(contract, 'POST', '/api/v1/sdk/devices', 200, (e) => (e.request as { token: string }).token.startsWith('a1b2'));
    const first = iosRig();
    await first.init();
    const second = rig('ios', { store: first.store, server: first.server });
    first.server.once('/api/v1/sdk/devices', { status: 200, body: fill(repeat.response, { subscriber_id: SUBSCRIBER }) });
    await second.init();

    const [a, b] = first.server.of('/api/v1/sdk/devices');
    const secret = first.store.items.get('pushee_device_secret')!;
    expect(b.body).toEqual(a.body);
    expect(b.body).toMatchObject(fill(repeat.request, { device_secret: secret }) as object);
    expect(second.client.getSubscriberId()).toBe(SUBSCRIBER);
  });

  it('keeps device_id and secret when the platform issues a new token (relink, 200)', async () => {
    const rotation = find(contract, 'POST', '/api/v1/sdk/devices', 200, (e) => (e.request as { token: string }).token.startsWith('0f9e'));
    const r = iosRig();
    await r.init();
    r.server.once('/api/v1/sdk/devices', { status: 200, body: fill(rotation.response, { subscriber_id: SUBSCRIBER }) });
    const newToken = (rotation.request as { token: string }).token;
    r.native.emit('onPushToken', { token: newToken });
    await r.settle();

    const regs = r.server.of('/api/v1/sdk/devices');
    expect(regs).toHaveLength(2);
    const secret = r.store.items.get('pushee_device_secret')!;
    expect(regs[1].body).toMatchObject(fill(rotation.request, { device_secret: secret }) as object);
  });

  it('registers an Android device with the FCM token and no apns_environment', async () => {
    const example = find(contract, 'POST', '/api/v1/sdk/devices', 201, (e) => (e.request as { platform: string }).platform === 'android');
    const native = new FakeNative('android');
    native.device = { ...native.device, timezone: 'Asia/Calcutta', language: 'en_IN', country: 'in' };
    const r = rig('android', { native });
    (r.client as unknown as { randomUUID: () => string }).randomUUID = () => '8c1d4e7a-2b3f-4a60-9d51-0e6f7a8b9c10';
    r.server.once('/api/v1/sdk/devices', { status: 201, body: fill(example.response, { android_subscriber_id: 'android-sub' }) });
    await r.init();

    const [req] = r.server.of('/api/v1/sdk/devices');
    const secret = r.store.items.get('pushee_device_secret')!;
    expect(req.body).toMatchObject(fill(example.request, { android_device_secret: secret }) as object);
    expect((req.body as Record<string, unknown>).token).toBe(ANDROID_TOKEN);
    expect(req.body).not.toHaveProperty('apns_environment');
    expect(r.client.getSubscriberId()).toBe('android-sub');
  });

  it.each(['ios', 'android'] as const)('sends only documented fields (%s)', async (platform) => {
    const r = rig(platform);
    await r.init();
    const [req] = r.server.of('/api/v1/sdk/devices');
    for (const key of Object.keys(req.body as object)) expect(DOCUMENTED_REGISTRATION_FIELDS).toContain(key);
  });

  it('generates a device secret the contract accepts (32-128 of [A-Za-z0-9_-], >= 8 distinct)', async () => {
    const r = iosRig();
    await r.init();
    const secret = (r.server.of('/api/v1/sdk/devices')[0].body as { device_secret: string }).device_secret;
    expect(secret).toMatch(/^[A-Za-z0-9_-]{32,128}$/);
    expect(new Set(secret).size).toBeGreaterThanOrEqual(8);
    expect(secret).toHaveLength(43);
  });

  it('omits unknown timezone, language and country instead of sending null', async () => {
    const native = new FakeNative('ios');
    native.device = { ...native.device, timezone: null, language: null, country: null };
    const r = rig('ios', { native });
    await r.init();
    const body = r.server.of('/api/v1/sdk/devices')[0].body as Record<string, unknown>;
    expect(body).not.toHaveProperty('timezone');
    expect(body).not.toHaveProperty('language');
    expect(body).not.toHaveProperty('country');
  });

  it('sends app_version, os_version and device_model from the native layer', async () => {
    const ios = new FakeNative('ios');
    ios.device = { ...ios.device, appVersion: '2.4.1', osVersion: '17.4.1', deviceModel: 'iPhone15,2' };
    const r = rig('ios', { native: ios });
    await r.init();
    expect(r.server.of('/api/v1/sdk/devices')[0].body).toMatchObject({ app_version: '2.4.1', os_version: '17.4.1', device_model: 'iPhone15,2' });

    const android = new FakeNative('android');
    android.device = { ...android.device, appVersion: '1.0.0+42', osVersion: '14', deviceModel: 'Pixel 8 (Pro)' };
    const a = rig('android', { native: android });
    await a.init();
    expect(a.server.of('/api/v1/sdk/devices')[0].body).toMatchObject({ app_version: '1.0.0+42', os_version: '14', device_model: 'Pixel 8 (Pro)' });
  });

  it.each([
    [null, null, null],
    ['', '', ''],
    ['  ', ' ', '\n'],
    ['1.0 beta', '17/4', 'Pixel 8\u2122'],
    ['1'.repeat(33), '1'.repeat(33), 'x'.repeat(65)],
    ['1.0\n2', 'v1;rm', 'Pixel\n8'],
  ])('leaves out an empty or invalid app_version %j, os_version %j, device_model %j', async (appVersion, osVersion, deviceModel) => {
    const native = new FakeNative('android');
    native.device = { ...native.device, appVersion, osVersion, deviceModel };
    const r = rig('android', { native });
    await r.init();
    const body = r.server.of('/api/v1/sdk/devices')[0].body as Record<string, unknown>;
    expect(r.client.getSubscriberId()).not.toBeNull();
    expect(body).not.toHaveProperty('app_version');
    expect(body).not.toHaveProperty('os_version');
    expect(body).not.toHaveProperty('device_model');
  });

  it('registers with notifications_enabled false without permission, and true once granted', async () => {
    const r = iosRig();
    r.native.permission = 'notDetermined';
    await r.init();
    expect(r.server.of('/api/v1/sdk/devices')[0].body).toMatchObject({ notifications_enabled: false });
    await expect(r.client.requestPermission()).resolves.toBe(true);
    await r.settle();
    const regs = r.server.of('/api/v1/sdk/devices');
    expect(regs).toHaveLength(2);
    expect(regs[1].body).toMatchObject({ notifications_enabled: true });
  });

  it.each([
    ['provisional', true],
    ['ephemeral', true],
    ['denied', false],
  ] as const)('maps the iOS permission %s to notifications_enabled %s', async (status, expected) => {
    const r = iosRig();
    r.native.permission = status;
    await r.init();
    expect(r.server.of('/api/v1/sdk/devices')[0].body).toMatchObject({ notifications_enabled: expected });
  });

  it('sends apns_environment production when the native layer found no development profile', async () => {
    const native = new FakeNative('ios');
    native.device = { ...native.device, apnsEnvironment: null };
    const r = rig('ios', { native });
    await r.init();
    expect(r.server.of('/api/v1/sdk/devices')[0].body).toMatchObject({ apns_environment: 'production' });
  });
});

describe('PUT /api/v1/sdk/devices/{id}/identity', () => {
  const examples = contract.exchanges.filter((e) => e.path.endsWith('/identity'));

  it('sends the contract bodies for login without hash, with hash, and logout', async () => {
    const r = iosRig();
    r.server.subscriberId = SUBSCRIBER;
    await r.init();
    const [plain, verified] = examples.filter((e) => e.status === 200);
    const logout = examples.filter((e) => e.status === 200)[2];

    r.server.once(/identity$/, { status: 200, body: fill(plain.response, { subscriber_id: SUBSCRIBER }) });
    await expect(r.client.login('user-42')).resolves.toEqual({ id: SUBSCRIBER, externalId: 'user-42', identityVerified: false });

    const hash = (verified.request as { identity_hash: string }).identity_hash;
    r.server.once(/identity$/, { status: 200, body: fill(verified.response, { subscriber_id: SUBSCRIBER }) });
    await expect(r.client.login('user-42', { identityHash: hash })).resolves.toEqual({ id: SUBSCRIBER, externalId: 'user-42', identityVerified: true });

    r.server.once(/identity$/, { status: 200, body: fill(logout.response, { subscriber_id: SUBSCRIBER }) });
    await r.client.logout();

    const sent = r.server.of(/identity$/);
    expect(sent.map((s) => s.body)).toEqual([plain.request, verified.request, logout.request]);
    for (const s of sent) {
      expect(s.method).toBe('PUT');
      expect(s.path).toBe(fill(plain.path, { subscriber_id: SUBSCRIBER }));
      expect(s.headers['X-Pushee-Device-Secret']).toBe(r.store.items.get('pushee_device_secret'));
      expect(s.headers['X-Pushee-App-Key']).toBe(APP_KEY);
    }
  });

  it('rejects with the field names of a 422 and does not retry it', async () => {
    const wrong = examples.find((e) => e.status === 422 && (e.request as { identity_hash: string }).identity_hash === 'not-a-hash')!;
    const r = iosRig();
    await r.init();
    r.server.once(/identity$/, { status: 422, body: wrong.response });
    // A well-formed hash passes the client check; the server says it is wrong.
    await expect(r.client.login('user-43', { identityHash: 'a'.repeat(64) })).rejects.toMatchObject({ status: 422, fields: ['identity_hash'] });
    await r.settle();
    expect(r.server.of(/identity$/)).toHaveLength(1);
  });

  it('refuses a malformed hash before any request', async () => {
    const r = iosRig();
    await r.init();
    await expect(r.client.login('user-42', { identityHash: 'not-a-hash' })).rejects.toMatchObject({ code: 'invalid_argument' });
    expect(r.server.of(/identity$/)).toHaveLength(0);
  });
});

describe('PUT /api/v1/sdk/devices/{id}/tags', () => {
  const examples = contract.exchanges.filter((e) => e.path.endsWith('/tags'));

  it('sends the contract bodies for set and remove and returns the server\'s tag set', async () => {
    const [set, remove] = examples.filter((e) => e.status === 200);
    const r = iosRig();
    r.server.subscriberId = SUBSCRIBER;
    await r.init();
    r.server.once(/tags$/, { status: 200, body: set.response });
    await expect(r.client.setTags((set.request as { tags: never }).tags)).resolves.toEqual((set.response as { tags: object }).tags);
    r.server.once(/tags$/, { status: 200, body: remove.response });
    await expect(r.client.setTags({ logged_in: null, plan: '   ' })).resolves.toEqual({ level: '7' });

    const sent = r.server.of(/tags$/);
    expect(sent.map((s) => s.body)).toEqual([set.request, remove.request]);
    expect(sent[0].path).toBe(fill(set.path, { subscriber_id: SUBSCRIBER }));
    expect(sent[0].headers['X-Pushee-Device-Secret']).toBe(r.store.items.get('pushee_device_secret'));
  });

  it('removeTags sends null values', async () => {
    const r = iosRig();
    await r.init();
    await r.client.removeTags(['plan', 'logged_in']);
    expect(r.server.of(/tags$/)[0].body).toEqual({ tags: { plan: null, logged_in: null } });
  });

  it('refuses the reserved pushee_ prefix locally, like the server\'s 422', async () => {
    const reserved = examples.find((e) => e.status === 422)!;
    const r = iosRig();
    await r.init();
    await expect(r.client.setTags((reserved.request as { tags: Record<string, string> }).tags)).rejects.toMatchObject({ code: 'invalid_tags' });
    expect(r.server.of(/tags$/)).toHaveLength(0);
  });
});

describe('POST /api/v1/sdk/events', () => {
  it('sends the contract body for a tapped action button (clicked + action)', async () => {
    const example = find(contract, 'POST', '/api/v1/sdk/events', 204, (e) => (e.request as { type: string }).type === 'clicked');
    const r = iosRig();
    r.server.subscriberId = SUBSCRIBER;
    await r.init();
    const ios = contract.examples['payload-ios'] as Record<string, unknown>;
    r.native.emit('onNotificationOpened', { payload: ios, title: 'Order shipped', body: null, actionId: 'track' });
    await r.settle();

    const [sent] = r.server.of('/api/v1/sdk/events');
    const notificationId = (ios.pushee as { id: string }).id;
    expect(sent.method).toBe('POST');
    expect(sent.body).toEqual(fill(example.request, { subscriber_id: SUBSCRIBER, notification_id: notificationId }));
    expect(sent.headers['X-Pushee-Device-Secret']).toBe(r.store.items.get('pushee_device_secret'));
  });

  it('reports received for a foreground Android push, using pushee_id', async () => {
    const r = rig('android');
    await r.init();
    const android = contract.examples['payload-android'] as { data: Record<string, string> };
    r.native.emit('onNotificationReceived', { payload: android.data, title: 'Order shipped', body: null, actionId: null });
    await r.settle();
    expect(r.server.of('/api/v1/sdk/events')[0].body).toEqual({ subscriber: r.server.subscriberId, notification: android.data.pushee_id, type: 'received' });
  });

  it('treats 204 with an empty body as success and does not retry', async () => {
    const r = iosRig();
    await r.init();
    await expect(r.client.trackEvent('01ARZ3NDEKTSV4RRFFQ69G5FAV', 'received')).resolves.toBeUndefined();
    await r.settle();
    expect(r.server.of('/api/v1/sdk/events')).toHaveLength(1);
  });

  it('refuses an unknown event type locally (the server answers 422)', async () => {
    const r = iosRig();
    await r.init();
    await expect(r.client.trackEvent('01ARZ3NDEKTSV4RRFFQ69G5FAV', 'seen' as never)).rejects.toMatchObject({ code: 'invalid_argument' });
  });
});

describe('push payloads', () => {
  const expected = {
    notificationId: '01jc5x3k9m2v7n4q8r6t0y1zab',
    title: 'Order shipped',
    body: 'Your order #1042 is on its way.',
    imageUrl: 'https://cdn.example.com/orders/1042.jpg',
    data: { order_id: '1042', deep_link: 'acme://orders/1042' },
    actions: [
      { id: 'track', title: 'Track' },
      { id: 'dismiss', title: 'Dismiss' },
    ],
    launchUrl: null,
    silent: false,
  };

  it('parses the contract\'s iOS payload', () => {
    expect(parseIosPayload(contract.examples['payload-ios'] as Record<string, unknown>)).toEqual(expected);
  });

  it('parses the contract\'s Android payload (data map + notification block)', () => {
    const android = contract.examples['payload-android'] as { data: Record<string, string>; notification: { title: string; body: string } };
    expect(parseAndroidPayload(android.data, android.notification.title, android.notification.body)).toEqual(expected);
  });

  it('drops FCM intent extras from the data of a background tap', () => {
    const android = contract.examples['payload-android'] as { data: Record<string, string> };
    const extras = { ...android.data, 'google.message_id': '0:123', 'gcm.n.e': '1', from: '1234', collapse_key: 'order-1042' };
    expect(parseAndroidPayload(extras).data).toEqual(expected.data);
  });

  it('builds the same notification the payload-input example describes', () => {
    const input = contract.examples['payload-input'] as { title: string; body: string; image_url: string; data: object; actions: object[] };
    expect(expected).toMatchObject({ title: input.title, body: input.body, imageUrl: input.image_url, data: input.data, actions: input.actions });
  });
});
