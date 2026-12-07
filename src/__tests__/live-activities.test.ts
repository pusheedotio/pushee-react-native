/** iOS Live Activities: argument passing, validation, the queue, native observer events and the Android refusal. */
import { rig } from './harness';
import { PusheeError } from '../errors';
import { DEFAULT_LIVE_ACTIVITY_TYPE, normalizeLiveActivityToken, validateLiveActivityId, validateLiveActivityType } from '../liveActivities';

const TOKEN = '80a1b2c3d4e5f60718293a4b5c6d7e8f';
const START_TOKEN = 'ffeeddccbbaa99887766554433221100ffee';

describe('requests', () => {
  it('enter and exit hit the live-activities endpoint with the device secret', async () => {
    const r = rig('ios');
    await r.init();
    await r.client.enterLiveActivity('order:42', 'DeliveryAttributes', TOKEN.toUpperCase());
    await r.client.exitLiveActivity('order:42');

    const sent = r.server.of(/\/live-activities\//);
    const path = `/api/v1/sdk/devices/${r.server.subscriberId}/live-activities/order%3A42`;
    expect(sent.map((s) => [s.method, s.path])).toEqual([
      ['PUT', path],
      ['DELETE', path],
    ]);
    expect(sent[0].body).toEqual({ activity_type: 'DeliveryAttributes', token: TOKEN });
    expect(sent[0].headers['X-Pushee-Device-Secret']).toEqual(expect.any(String));
    expect(sent[1].body).toBeUndefined();
  });

  it('push-to-start set and remove', async () => {
    const r = rig('ios');
    await r.init();
    await r.client.setPushToStartToken('DeliveryAttributes', START_TOKEN);
    await r.client.removePushToStartToken('DeliveryAttributes');

    const sent = r.server.of(/\/push-to-start$/);
    expect(sent.map((s) => s.method)).toEqual(['PUT', 'DELETE']);
    expect(sent[0].path).toBe(`/api/v1/sdk/devices/${r.server.subscriberId}/live-activity-types/DeliveryAttributes/push-to-start`);
    expect(sent[0].body).toEqual({ token: START_TOKEN });
    expect(sent[1].body).toBeUndefined();
  });

  it('waits for registration; a queued change is superseded by a newer one for the same id', async () => {
    const r = rig('ios');
    r.native.token = null;
    await r.init();
    const first = r.client.enterLiveActivity('a1', 'T', TOKEN);
    const other = r.client.enterLiveActivity('a2', 'T', TOKEN);
    const second = r.client.exitLiveActivity('a1');
    await Promise.resolve();
    r.native.emit('onPushToken', { token: 'a'.repeat(64) });
    await Promise.all([first, other, second]);
    expect(r.server.of(/\/live-activities\//).map((s) => `${s.method} ${s.path.split('/').pop()}`)).toEqual(['PUT a2', 'DELETE a1']);
  });

  it('retries 5xx and rejects a 422 with request_failed', async () => {
    const r = rig('ios');
    await r.init();
    r.server.once(/\/live-activities\//, { status: 503 });
    const pending = r.client.enterLiveActivity('a1', 'T', TOKEN);
    await r.settle();
    r.clock.fireNext();
    await pending;
    expect(r.server.of(/\/live-activities\//)).toHaveLength(2);

    r.server.once(/\/live-activities\//, { status: 422, body: { message: 'x', errors: { token: ['x'] } } });
    await expect(r.client.enterLiveActivity('a1', 'T', TOKEN)).rejects.toMatchObject({ code: 'request_failed', status: 422, fields: ['token'] });
  });

  it('never logs a token', async () => {
    const r = rig('ios');
    await r.init();
    await r.client.enterLiveActivity('a1', 'T', TOKEN);
    await r.client.setPushToStartToken('T', START_TOKEN);
    for (const { message } of r.logs) {
      expect(message).not.toContain(TOKEN);
      expect(message).not.toContain(START_TOKEN);
    }
  });
});

describe('validation', () => {
  it('rejects invalid ids, types and tokens before anything is sent', async () => {
    const r = rig('ios');
    await r.init();
    const before = r.server.requests.length;
    const invalid = { code: 'invalid_argument' };
    await expect(r.client.enterLiveActivity('', 'T', TOKEN)).rejects.toMatchObject(invalid);
    await expect(r.client.enterLiveActivity('a'.repeat(129), 'T', TOKEN)).rejects.toMatchObject(invalid);
    await expect(r.client.enterLiveActivity('a b', 'T', TOKEN)).rejects.toMatchObject(invalid);
    await expect(r.client.enterLiveActivity('a1', '1Type', TOKEN)).rejects.toMatchObject(invalid);
    await expect(r.client.enterLiveActivity('a1', 'My-Type', TOKEN)).rejects.toMatchObject(invalid);
    await expect(r.client.enterLiveActivity('a1', 'T', 'abc')).rejects.toMatchObject(invalid);
    await expect(r.client.enterLiveActivity('a1', 'T', `zz${TOKEN}`)).rejects.toMatchObject(invalid);
    await expect(r.client.enterLiveActivity('a1', 'T', 'a'.repeat(401))).rejects.toMatchObject(invalid);
    await expect(r.client.exitLiveActivity('a/b')).rejects.toMatchObject(invalid);
    await expect(r.client.setPushToStartToken('', START_TOKEN)).rejects.toMatchObject(invalid);
    await expect(r.client.setPushToStartToken('T', 'xyz')).rejects.toMatchObject(invalid);
    await expect(r.client.removePushToStartToken('a b')).rejects.toMatchObject(invalid);
    expect(r.server.requests).toHaveLength(before);
  });

  it('accepts the edges and normalises tokens', () => {
    expect(validateLiveActivityId(`A.b_c:d-1${'x'.repeat(119)}`)).toHaveLength(128);
    expect(validateLiveActivityType('_T.x9')).toBe('_T.x9');
    expect(validateLiveActivityType(`T${'a'.repeat(127)}`)).toHaveLength(128);
    expect(() => validateLiveActivityType(`T${'a'.repeat(128)}`)).toThrow(PusheeError);
    expect(normalizeLiveActivityToken(` ${'AB'.repeat(8)} `)).toBe('ab'.repeat(8));
    expect(normalizeLiveActivityToken('a'.repeat(400))).toHaveLength(400);
  });

  it('does not echo the token in the error', () => {
    expect(() => normalizeLiveActivityToken('secret-not-hex')).toThrow(expect.objectContaining({ message: expect.not.stringContaining('secret') }));
  });

  it('rejects before init with not_initialized', async () => {
    const r = rig('ios');
    await expect(r.client.enterLiveActivity('a1', 'T', TOKEN)).rejects.toMatchObject({ code: 'not_initialized' });
  });
});

describe('setupDefaultLiveActivities', () => {
  it('iOS: asks the native layer to observe ActivityKit', async () => {
    const r = rig('ios');
    await r.init();
    await r.client.setupDefaultLiveActivities();
    expect(r.native.liveActivitySetups).toBe(1);
  });

  it('registers what the native observer reports', async () => {
    const r = rig('ios');
    await r.init();
    r.native.emit('onPushToStartToken', { activityType: DEFAULT_LIVE_ACTIVITY_TYPE, token: START_TOKEN });
    r.native.emit('onLiveActivityToken', { activityId: 'order-7', activityType: DEFAULT_LIVE_ACTIVITY_TYPE, token: TOKEN });
    await r.settle();
    r.native.emit('onLiveActivityEnded', { activityId: 'order-7' });
    // Malformed: logged, not thrown.
    r.native.emit('onLiveActivityToken', { activityId: 'x', activityType: DEFAULT_LIVE_ACTIVITY_TYPE, token: 'nope' });
    await r.settle();

    expect(r.server.of(/\/push-to-start$/).map((s) => s.body)).toEqual([{ token: START_TOKEN }]);
    const la = r.server.of(/\/live-activities\//);
    expect(la.map((s) => s.method)).toEqual(['PUT', 'DELETE']);
    expect(la[0].body).toEqual({ activity_type: 'PusheeLiveActivityAttributes', token: TOKEN });
    expect(r.logs.some((l) => l.level === 'warn' && l.message.includes('invalid_argument'))).toBe(true);
  });

  it('maps a native unsupported_platform (old iOS) to PusheeError', async () => {
    const r = rig('ios');
    await r.init();
    r.native.liveActivityError = Object.assign(new Error('Live Activities need iOS 16.1 or later'), { code: 'unsupported_platform' });
    await expect(r.client.setupDefaultLiveActivities()).rejects.toMatchObject({
      name: 'PusheeError',
      code: 'unsupported_platform',
      message: 'Live Activities need iOS 16.1 or later',
    });
  });
});

describe('Android', () => {
  it('rejects every Live Activity call with unsupported_platform and sends nothing', async () => {
    const r = rig('android');
    await r.init();
    const before = r.server.requests.length;
    const unsupported = { code: 'unsupported_platform', message: 'Live Activities are only available on iOS.' };
    await expect(r.client.enterLiveActivity('a1', 'T', TOKEN)).rejects.toMatchObject(unsupported);
    await expect(r.client.exitLiveActivity('a1')).rejects.toMatchObject(unsupported);
    await expect(r.client.setPushToStartToken('T', TOKEN)).rejects.toMatchObject(unsupported);
    await expect(r.client.removePushToStartToken('T')).rejects.toMatchObject(unsupported);
    await expect(r.client.setupDefaultLiveActivities()).rejects.toMatchObject(unsupported);
    expect(r.server.requests).toHaveLength(before);
  });

});
