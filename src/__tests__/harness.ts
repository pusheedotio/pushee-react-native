import { PusheeClient } from '../client';
import type { FetchLike } from '../http';
import { createLogger } from '../log';
import type {
  ExtensionCredentials,
  NativeBufferedEvent,
  NativeDeviceInfo,
  NativePermissionStatus,
  PusheeNativeEvents,
  PusheeNativeModule,
} from '../native';
import type { KeyValueStore } from '../storage';
import type { PusheeInitOptions, PusheeLogLevel } from '../types';

export const IOS_TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
export const ANDROID_TOKEN = 'fcm-token-example:APA91bH-example_registration.token';
export const APP_KEY = 'pk_test_app_key_0123456789';

export class FakeNative implements PusheeNativeModule {
  device: NativeDeviceInfo;
  permission: NativePermissionStatus = 'granted';
  token: string | null;
  pending: NativeBufferedEvent[] = [];
  deletedTokens = 0;
  nextTokenAfterDelete: string | null = null;
  shared: ExtensionCredentials[] = [];
  liveActivitySetups = 0;
  /** What `setupDefaultLiveActivities` rejects with on iOS (e.g. an older iOS version). */
  liveActivityError: Error | null = null;
  /** Every `setExtensionSendingBlocked` value, in order. */
  sendingBlocked: boolean[] = [];
  private listeners = new Map<string, Set<(e: unknown) => void>>();

  constructor(platform: 'ios' | 'android' = 'ios') {
    this.device = {
      platform,
      appIdentifier: 'com.acme.app',
      timezone: 'Europe/Berlin',
      language: 'de-DE',
      country: 'DE',
      apnsEnvironment: platform === 'ios' ? 'sandbox' : null,
    };
    this.token = platform === 'ios' ? IOS_TOKEN : ANDROID_TOKEN;
  }

  async getDeviceInfo() {
    return { ...this.device };
  }
  async getPermissionStatus() {
    return this.permission;
  }
  async requestPermission() {
    if (this.permission === 'notDetermined') this.permission = 'granted';
    return this.permission;
  }
  async getPushToken() {
    return this.token;
  }
  async deletePushToken() {
    this.deletedTokens += 1;
    this.token = this.nextTokenAfterDelete;
  }
  async setExtensionCredentials(c: ExtensionCredentials) {
    this.shared.push(c);
  }
  async setupDefaultLiveActivities() {
    if (this.device.platform !== 'ios') {
      throw Object.assign(new Error('Live Activities are only available on iOS'), { code: 'unsupported_platform' });
    }
    if (this.liveActivityError !== null) throw this.liveActivityError;
    this.liveActivitySetups += 1;
  }

  /** Every `setBadgeCount` value, in order. */
  badgeCounts: number[] = [];
  async setBadgeCount(count: number) {
    this.badgeCounts.push(count);
  }

  async setExtensionSendingBlocked(blocked: boolean) {
    this.sendingBlocked.push(blocked);
  }
  async takePendingEvents() {
    const p = this.pending;
    this.pending = [];
    return p;
  }
  addListener<K extends keyof PusheeNativeEvents>(eventName: K, listener: PusheeNativeEvents[K]) {
    const set = this.listeners.get(eventName) ?? new Set();
    set.add(listener as (e: unknown) => void);
    this.listeners.set(eventName, set);
    return { remove: () => set.delete(listener as (e: unknown) => void) };
  }
  emit<K extends keyof PusheeNativeEvents>(eventName: K, payload: Parameters<PusheeNativeEvents[K]>[0]) {
    this.listeners.get(eventName)?.forEach((l) => l(payload));
  }
}

export interface RecordedRequest {
  method: string;
  url: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

export type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | 'network-error';
type Handler = (req: RecordedRequest) => Reply | undefined;

/** A scripted Pushee server: replies are taken from per-route queues, then from the default handler. */
export class FakeServer {
  requests: RecordedRequest[] = [];
  private scripted: { match: (r: RecordedRequest) => boolean; reply: Reply }[] = [];
  subscriberId = '01jc5x3k9m2v7n4q8r6t0y1zab';
  identity = { required: false, verified: false };

  fallback: Handler = (req) => {
    if (req.path === '/api/v1/sdk/devices') return { status: 201, body: { id: this.subscriberId, identity: { ...this.identity } } };
    if (req.path.endsWith('/identity')) {
      const b = req.body as { external_id: string | null; identity_hash?: string };
      return { status: 200, body: { id: this.subscriberId, external_id: b.external_id, identity_verified: b.identity_hash !== undefined && b.external_id !== null } };
    }
    if (req.path.endsWith('/tags')) {
      const tags = Object.fromEntries(
        Object.entries((req.body as { tags: Record<string, unknown> }).tags)
          .filter(([, v]) => v !== null && String(v).trim() !== '')
          .map(([k, v]) => [k, String(v)])
          .sort(([a], [b]) => (a < b ? -1 : 1)),
      );
      return { status: 200, body: { tags } };
    }
    if (req.path === '/api/v1/sdk/events') return { status: 204 };
    if (/^\/api\/v1\/sdk\/devices\/[^/]+\/events$/.test(req.path)) {
      return { status: 200, body: { accepted: (req.body as { events: unknown[] }).events.length } };
    }
    if (req.path.includes('/live-activities/') || req.path.endsWith('/push-to-start')) {
      return req.method === 'DELETE' ? { status: 204 } : { status: 201, body: { status: 'active' } };
    }
    return { status: 404, body: { message: 'Not found.' } };
  };

  /** Queue a one-off reply for requests whose path matches. */
  once(path: string | RegExp, reply: Reply): this {
    const match = (r: RecordedRequest) => (typeof path === 'string' ? r.path === path : path.test(r.path));
    this.scripted.push({ match, reply });
    return this;
  }

  of(path: string | RegExp): RecordedRequest[] {
    return this.requests.filter((r) => (typeof path === 'string' ? r.path === path : path.test(r.path)));
  }

  fetch: FetchLike = async (url, init) => {
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    const req: RecordedRequest = {
      method: init.method,
      url,
      path,
      headers: init.headers,
      body: init.body === undefined ? undefined : JSON.parse(init.body),
    };
    this.requests.push(req);
    const i = this.scripted.findIndex((s) => s.match(req));
    const reply = i >= 0 ? this.scripted.splice(i, 1)[0].reply : this.fallback(req)!;
    if (reply === 'network-error') throw new TypeError('Network request failed');
    const text = reply.body === undefined ? '' : JSON.stringify(reply.body);
    const headers = Object.fromEntries(Object.entries(reply.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    return { status: reply.status, headers: { get: (n: string) => headers[n.toLowerCase()] ?? null }, text: async () => text };
  };
}

export class MemoryStore implements KeyValueStore {
  items = new Map<string, string>();
  failReads = false;
  failWrites = false;
  writes: string[] = [];
  async get(key: string) {
    if (this.failReads) throw new Error('keychain locked');
    return this.items.get(key) ?? null;
  }
  async set(key: string, value: string) {
    if (this.failWrites) throw new Error('keychain full');
    this.writes.push(key);
    this.items.set(key, value);
  }
  async delete(key: string) {
    this.items.delete(key);
  }
}

export class Clock {
  t = 1_700_000_000_000;
  timers: { at: number; fn: () => void; ms: number }[] = [];
  now = () => this.t;
  setTimer = (fn: () => void, ms: number) => {
    const timer = { at: this.t + ms, fn, ms };
    this.timers.push(timer);
    return timer;
  };
  clearTimer = (h: unknown) => {
    this.timers = this.timers.filter((t) => t !== h);
  };
  /** Moves time forward and fires due timers. */
  advance(ms: number) {
    this.t += ms;
    const due = this.timers.filter((t) => t.at <= this.t);
    this.timers = this.timers.filter((t) => t.at > this.t);
    due.forEach((t) => t.fn());
  }
  /** Fires the next timer, whatever its delay; returns its delay. */
  fireNext(): number {
    const next = [...this.timers].sort((a, b) => a.at - b.at)[0];
    if (next === undefined) throw new Error('no timer pending');
    this.advance(next.at - this.t);
    return next.ms;
  }
}

export interface Rig {
  client: PusheeClient;
  native: FakeNative;
  server: FakeServer;
  store: MemoryStore;
  clock: Clock;
  logs: { level: string; message: string }[];
  /** URLs the client asked to open (`Linking.openURL` in the app). */
  openedUrls: string[];
  init(options?: Partial<PusheeInitOptions>): Promise<void>;
  settle(): Promise<void>;
}

export function rig(platform: 'ios' | 'android' = 'ios', shared?: { store?: MemoryStore; server?: FakeServer; clock?: Clock; native?: FakeNative }): Rig {
  const native = shared?.native ?? new FakeNative(platform);
  const server = shared?.server ?? new FakeServer();
  const store = shared?.store ?? new MemoryStore();
  const clock = shared?.clock ?? new Clock();
  const logs: { level: string; message: string }[] = [];
  const logger = createLogger('debug' as PusheeLogLevel, (level, message) => logs.push({ level, message }));
  const openedUrls: string[] = [];
  const client = new PusheeClient({
    native,
    fetch: server.fetch,
    store,
    now: clock.now,
    random: () => 1,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    logger,
    openUrl: async (url: string) => {
      openedUrls.push(url);
    },
  });
  const settle = async () => {
    for (let i = 0; i < 5; i++) {
      await client.flush();
      await new Promise((r) => setImmediate(r));
    }
  };
  return {
    client,
    native,
    server,
    store,
    clock,
    logs,
    openedUrls,
    settle,
    async init(options = {}) {
      await client.init({ appKey: APP_KEY, logLevel: 'debug', ...options });
      await settle();
    },
  };
}
