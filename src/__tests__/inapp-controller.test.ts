/** The in-app messages client algorithm: sessions, fetch limits, cache, evaluation points, showing (docs/in-app-messages.md). */
import { Clock, MemoryStore } from './harness';
import { rawMessage } from './inapp-fixtures';
import {
  FETCH_INTERVAL_MS,
  type InAppApi,
  InAppController,
  type InAppEventType,
  type InAppFetchOutcome,
  type PresentedMessage,
  REGISTRATION_WAIT_MS,
  SESSION_TIMEOUT_MS,
} from '../inAppMessages/controller';
import { createLogger } from '../log';
import type { InAppClickEvent } from '../inAppMessages/types';

const SUBSCRIBER = 'sub-1';
const always = { type: 'every_session', hours: null, max_times: null };
const hourly = { type: 'interval', hours: 1, max_times: null };

class FakeApi implements InAppApi {
  replies: (InAppFetchOutcome | Error)[] = [];
  body: unknown = { messages: [] };
  fetches: { etag: string | null; etagSubscriberId: string | null; language: string | null }[] = [];
  events: [string, InAppEventType, string | null][] = [];
  tags: [string, unknown][] = [];
  permissionRequests = 0;
  private registered = new Set<() => void>();

  async fetch(request: { etag: string | null; etagSubscriberId: string | null; language: string | null }): Promise<InAppFetchOutcome> {
    this.fetches.push(request);
    const reply = this.replies.shift() ?? { kind: 'ok', body: this.body, etag: '"v1"', subscriberId: SUBSCRIBER };
    if (reply instanceof Error) throw reply;
    return reply;
  }
  sendEvent(messageId: string, type: InAppEventType, buttonId: string | null) {
    this.events.push([messageId, type, buttonId]);
  }
  async setTag(key: string, value: unknown) {
    this.tags.push([key, value]);
  }
  async requestPermission() {
    this.permissionRequests += 1;
  }
  language() {
    return 'de-AT';
  }
  onRegistered(listener: () => void) {
    this.registered.add(listener);
    return { remove: () => this.registered.delete(listener) };
  }
  register() {
    this.registered.forEach((l) => l());
  }
}

class FakeLifecycle {
  foreground = true;
  private listeners = new Set<(fg: boolean) => void>();
  isForeground = () => this.foreground;
  subscribe = (l: (fg: boolean) => void) => {
    this.listeners.add(l);
    return { remove: () => this.listeners.delete(l) };
  };
  set(fg: boolean) {
    this.foreground = fg;
    this.listeners.forEach((l) => l(fg));
  }
}

class FakePresenter {
  shown: PresentedMessage[] = [];
  current: PresentedMessage | null = null;
  present = (p: PresentedMessage) => {
    this.shown.push(p);
    this.current = p;
  };
  dismiss = () => {
    this.current = null;
  };
  ids() {
    return this.shown.map((p) => p.message.id);
  }
}

function setup(messages: unknown[] = [], options: { store?: MemoryStore; clock?: Clock; presenter?: boolean; foreground?: boolean } = {}) {
  const api = new FakeApi();
  api.body = { messages };
  const lifecycle = new FakeLifecycle();
  lifecycle.foreground = options.foreground ?? true;
  const store = options.store ?? new MemoryStore();
  const clock = options.clock ?? new Clock();
  const opened: string[] = [];
  const controller = new InAppController({
    api,
    store,
    lifecycle,
    openUrl: async (url) => {
      opened.push(url);
    },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    logger: createLogger('silent'),
  });
  const presenter = new FakePresenter();
  if (options.presenter !== false) controller.attachPresenter(presenter);
  const settle = async () => {
    for (let i = 0; i < 3; i++) {
      await controller.idle();
      await new Promise((r) => setImmediate(r));
    }
  };
  return { api, lifecycle, store, clock, controller, presenter, opened, settle };
}

const onStart = (id: string, extra: Record<string, unknown> = {}, content: Record<string, unknown> = {}) =>
  rawMessage({ id, triggers: [{ type: 'session_start' }], frequency: always, ...extra }, content);

describe('sessions and fetching', () => {
  it('fetches at session start with the device language and shows a session_start message', async () => {
    const t = setup([onStart('a')]);
    await t.controller.start();
    await t.settle();
    expect(t.api.fetches).toEqual([{ etag: null, etagSubscriberId: null, language: 'de-AT' }]);
    expect(t.presenter.ids()).toEqual(['a']);
    expect(t.api.events).toEqual([['a', 'impression', null]]);
  });

  it('starts a new session only after 30 minutes in the background, fetching at most once a minute', async () => {
    const t = setup([onStart('a')]);
    await t.controller.start();
    await t.settle();
    t.presenter.current!.onDismiss();

    t.lifecycle.set(false);
    t.clock.advance(SESSION_TIMEOUT_MS - 1);
    t.lifecycle.set(true);
    await t.settle();
    expect(t.api.fetches).toHaveLength(1);
    expect(t.presenter.ids()).toEqual(['a']);

    t.lifecycle.set(false);
    t.clock.advance(SESSION_TIMEOUT_MS);
    t.lifecycle.set(true);
    await t.settle();
    expect(t.api.fetches).toHaveLength(2);
    expect(t.api.fetches[1].etag).toBe('"v1"');
    expect(t.api.fetches[1].etagSubscriberId).toBe(SUBSCRIBER);
    expect(t.presenter.ids()).toEqual(['a', 'a']);
  });

  it('does not fetch twice within a minute even across sessions', async () => {
    const t = setup([]);
    await t.controller.start();
    await t.settle();
    // A new session (forced through the private timeout) less than a minute later uses the cache.
    t.lifecycle.set(false);
    (t.controller as unknown as { backgroundSince: number }).backgroundSince = t.clock.now() - SESSION_TIMEOUT_MS;
    t.clock.advance(FETCH_INTERVAL_MS - 1);
    t.lifecycle.set(true);
    await t.settle();
    expect(t.api.fetches).toHaveLength(1);
  });

  it('keeps the list on 304 and uses the cache across restarts when the network fails', async () => {
    const store = new MemoryStore();
    const first = setup([onStart('a')], { store });
    await first.controller.start();
    await first.settle();
    first.controller.destroy();

    const second = setup([], { store, clock: first.clock });
    second.api.replies.push({ kind: 'unavailable', retryAfterSeconds: null });
    await second.controller.start();
    await second.settle();
    expect(second.presenter.ids()).toEqual(['a']);
    second.controller.destroy();

    first.clock.advance(FETCH_INTERVAL_MS);
    const third = setup([], { store, clock: first.clock });
    third.api.replies.push({ kind: 'not_modified', subscriberId: SUBSCRIBER });
    await third.controller.start();
    await third.settle();
    expect(third.api.fetches[0].etag).toBe('"v1"');
    expect(third.presenter.ids()).toEqual(['a']);
  });

  it('falls back to the cache when fetch throws, and waits Retry-After after a 429', async () => {
    const t = setup([onStart('a')]);
    t.api.replies.push({ kind: 'unavailable', retryAfterSeconds: 300 });
    await t.controller.start();
    await t.settle();
    expect(t.presenter.ids()).toEqual([]);

    // A new session two minutes later: still inside Retry-After, no request.
    t.lifecycle.set(false);
    t.clock.advance(SESSION_TIMEOUT_MS);
    (t.controller as unknown as { fetchNotBefore: number }).fetchNotBefore = t.clock.now() + 1000;
    t.lifecycle.set(true);
    await t.settle();
    expect(t.api.fetches).toHaveLength(1);
  });

  it('waits for the first registration before the first evaluation, then fetches', async () => {
    const t = setup([onStart('a')]);
    t.api.replies.push({ kind: 'unavailable', retryAfterSeconds: null, notRegistered: true });
    await t.controller.start();
    await t.settle();
    expect(t.presenter.ids()).toEqual([]);
    t.api.register();
    await t.settle();
    expect(t.api.fetches).toHaveLength(2);
    expect(t.presenter.ids()).toEqual(['a']);
  });

  it('evaluates from the cache when registration does not come in time', async () => {
    const store = new MemoryStore();
    const first = setup([onStart('a')], { store });
    await first.controller.start();
    await first.settle();
    first.controller.destroy();

    const t = setup([], { store, clock: first.clock });
    t.api.replies.push({ kind: 'unavailable', retryAfterSeconds: null, notRegistered: true });
    await t.controller.start();
    await t.settle();
    expect(t.presenter.ids()).toEqual([]);
    t.clock.advance(REGISTRATION_WAIT_MS);
    expect(t.presenter.ids()).toEqual(['a']);
  });

  it('runs the session-start evaluation when the host mounts late', async () => {
    const t = setup([onStart('a')], { presenter: false });
    await t.controller.start();
    await t.settle();
    expect(t.api.events).toEqual([]);
    t.controller.attachPresenter(t.presenter);
    expect(t.presenter.ids()).toEqual(['a']);
  });
});

describe('evaluation points', () => {
  it('shows trigger messages when addTrigger makes them true, and event messages on triggerEvent', async () => {
    const t = setup([
      rawMessage({ id: 'lvl', priority: 1, triggers: [{ type: 'trigger', key: 'level', op: 'gt', value: 4 }], frequency: always }),
      rawMessage({ id: 'evt', priority: 2, triggers: [{ type: 'event', name: 'checkout' }], frequency: always }),
    ]);
    await t.controller.start();
    await t.settle();
    expect(t.presenter.ids()).toEqual([]);
    t.controller.addTrigger('level', 3);
    expect(t.presenter.ids()).toEqual([]);
    t.controller.addTrigger('level', '5');
    expect(t.presenter.ids()).toEqual(['lvl']);
    t.presenter.current!.onDismiss();
    t.controller.triggerEvent('checkout');
    expect(t.presenter.ids()).toEqual(['lvl', 'evt']);
    expect(() => t.controller.addTrigger('bad key', 1)).toThrow();
    expect(() => t.controller.addTrigger('k', 'x'.repeat(257))).toThrow();
    expect(() => t.controller.triggerEvent('')).toThrow();
  });

  it('fires session_time timers, and catches up after a timer fired in the background', async () => {
    const t = setup([rawMessage({ id: 'late', triggers: [{ type: 'session_time', seconds: 30 }], frequency: always })]);
    await t.controller.start();
    await t.settle();
    t.clock.advance(29_000);
    expect(t.presenter.ids()).toEqual([]);
    t.clock.advance(1_000);
    expect(t.presenter.ids()).toEqual(['late']);

    const u = setup([rawMessage({ id: 'late', triggers: [{ type: 'session_time', seconds: 30 }], frequency: always })]);
    await u.controller.start();
    await u.settle();
    u.lifecycle.set(false);
    u.clock.advance(30_000);
    expect(u.presenter.ids()).toEqual([]);
    u.lifecycle.set(true);
    expect(u.presenter.ids()).toEqual(['late']);
  });

  it('shows one message at a time, nothing while paused, and does not queue skipped evaluations', async () => {
    const t = setup([rawMessage({ id: 'e', triggers: [{ type: 'event', name: 'go' }], frequency: { type: 'interval', hours: 1, max_times: null } }), rawMessage({ id: 'f', triggers: [{ type: 'event', name: 'go2' }], frequency: always })]);
    await t.controller.start();
    await t.settle();
    t.controller.triggerEvent('go');
    t.controller.triggerEvent('go2');
    expect(t.presenter.ids()).toEqual(['e']);
    t.presenter.current!.onDismiss();
    t.controller.pause();
    t.controller.triggerEvent('go2');
    t.controller.resume();
    expect(t.presenter.ids()).toEqual(['e']);
    t.controller.triggerEvent('go2');
    expect(t.presenter.ids()).toEqual(['e', 'f']);
  });

  it('respects every_session and once across sessions with the local state', async () => {
    const t = setup([onStart('s'), rawMessage({ id: 'o', priority: -1, triggers: [{ type: 'event', name: 'x' }], frequency: { type: 'once', hours: null, max_times: null } })]);
    await t.controller.start();
    await t.settle();
    t.presenter.current!.onDismiss();
    t.controller.triggerEvent('x');
    t.presenter.current!.onDismiss();
    t.controller.triggerEvent('x');
    expect(t.presenter.ids()).toEqual(['s', 'o']);

    t.lifecycle.set(false);
    t.clock.advance(SESSION_TIMEOUT_MS + FETCH_INTERVAL_MS);
    t.lifecycle.set(true);
    await t.settle();
    t.presenter.current!.onDismiss();
    t.controller.triggerEvent('x');
    expect(t.presenter.ids()).toEqual(['s', 'o', 's']);
  });
});

describe('showing', () => {
  const buttons = [
    { id: 'web', label: 'Web', style: 'primary', action: { type: 'open_url', url: 'https://example.com' } },
    { id: 'tag', label: 'Tag', style: 'secondary', action: { type: 'set_tag', key: 'plan', value: 'pro' } },
    { id: 'next', label: 'Next', style: 'secondary', action: { type: 'track_event', name: 'step2' } },
  ];

  it('reports click with button_id, calls the listener before the action, performs it and closes', async () => {
    const t = setup([onStart('a', {}, { buttons }), rawMessage({ id: 'b', triggers: [{ type: 'event', name: 'step2' }], frequency: always })]);
    const clicks: InAppClickEvent[] = [];
    t.controller.addClickListener((e) => {
      clicks.push(e);
      expect(t.opened).toEqual([]);
    });
    await t.controller.start();
    await t.settle();
    t.presenter.current!.onButton('web');
    expect(clicks).toEqual([{ messageId: 'a', buttonId: 'web', action: { type: 'open_url', url: 'https://example.com' } }]);
    expect(t.opened).toEqual(['https://example.com']);
    expect(t.presenter.current).toBeNull();
    expect(t.api.events).toEqual([
      ['a', 'impression', null],
      ['a', 'click', 'web'],
    ]);
    // A late tap on the closed message is ignored.
    t.presenter.shown[0].onButton('web');
    t.presenter.shown[0].onDismiss();
    expect(t.api.events).toHaveLength(2);
  });

  it('performs set_tag, track_event, deep_link (handler or Linking) and request_push_permission', async () => {
    // At most three buttons per message.
    const all = [buttons[1], buttons[2], { id: 'deep', label: 'Deep', action: { type: 'deep_link', url: 'myapp://upgrade' } }];
    const t = setup([
      rawMessage({ id: 'a', triggers: [{ type: 'event', name: 'open' }], frequency: hourly }, { buttons: all }),
      rawMessage({ id: 'p', triggers: [{ type: 'event', name: 'perm' }], frequency: always }, { buttons: [{ id: 'ask', label: 'Allow', action: { type: 'request_push_permission' } }] }),
      rawMessage({ id: 'b', triggers: [{ type: 'event', name: 'step2' }], frequency: always }),
    ]);
    await t.controller.start();
    await t.settle();
    const press = (event: string, button: string) => {
      t.clock.advance(3_600_000);
      t.controller.triggerEvent(event);
      t.presenter.current!.onButton(button);
    };
    press('open', 'tag');
    press('open', 'deep');
    const handled: string[] = [];
    t.controller.setDeepLinkHandler((url) => handled.push(url));
    press('open', 'deep');
    press('perm', 'ask');
    press('open', 'next');
    await t.settle();
    expect(t.api.tags).toEqual([['plan', 'pro']]);
    expect(t.opened).toEqual(['myapp://upgrade']);
    expect(handled).toEqual(['myapp://upgrade']);
    expect(t.api.permissionRequests).toBe(1);
    expect(t.presenter.current?.message.id).toBe('b');
  });

  it('dismisses a banner after dismiss_after_seconds and reports dismiss', async () => {
    const t = setup([onStart('ban', {}, { layout: 'banner_top', dismiss_after_seconds: 5 })]);
    await t.controller.start();
    await t.settle();
    t.clock.advance(4_999);
    expect(t.presenter.current).not.toBeNull();
    t.clock.advance(1);
    expect(t.presenter.current).toBeNull();
    expect(t.api.events).toEqual([
      ['ban', 'impression', null],
      ['ban', 'dismiss', null],
    ]);
  });

  it('forgets the message without an event when the host unmounts', async () => {
    const t = setup([], { presenter: false });
    const sub = t.controller.attachPresenter(t.presenter);
    t.api.body = { messages: [onStart('a')] };
    await t.controller.start();
    await t.settle();
    sub.remove();
    expect(t.controller.current()).toBeNull();
    expect(t.api.events).toEqual([['a', 'impression', null]]);
  });
});
