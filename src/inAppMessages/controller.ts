import { PusheeError } from '../errors';
import { createLogger, type Logger } from '../log';
import type { KeyValueStore } from '../storage';
import type { Subscription } from '../types';
import { decodeMessageList, decodeRawMessages } from './decode';
import { type EvaluationMoment, selectMessage, sessionTimeThresholds } from './evaluator';
import { loadCache, loadState, type PersistedState, saveCache, saveState } from './storage';
import type { InAppAction, InAppClickEvent, InAppMessage, InAppTriggerValue } from './types';

/** A session starts on the first foreground of the process, or again after this long in the background. */
export const SESSION_TIMEOUT_MS = 30 * 60_000;
/** At most one fetch a minute. */
export const FETCH_INTERVAL_MS = 60_000;
/** A device that is not registered yet waits this long for its registration before evaluating from cache. */
export const REGISTRATION_WAIT_MS = 10_000;

const NAME = /^[A-Za-z0-9_.:-]{1,64}$/;
const TRIGGER_VALUE_MAX_LENGTH = 256;

export type InAppEventType = 'impression' | 'click' | 'dismiss';

export type InAppFetchOutcome =
  | { kind: 'ok'; body: unknown; etag: string | null; subscriberId: string }
  | { kind: 'not_modified'; subscriberId: string }
  /** Network error, 5xx, 429 (`retryAfterSeconds`), 4xx, or no subscriber id yet (`notRegistered`). */
  | { kind: 'unavailable'; retryAfterSeconds: number | null; notRegistered?: boolean };

/** What the controller needs from the SDK client (networking, queue, tags, permission). */
export interface InAppApi {
  /** `GET .../in-app-messages`; `If-None-Match` only when `etagSubscriberId` is the current subscriber. */
  fetch(request: { etag: string | null; etagSubscriberId: string | null; language: string | null }): Promise<InAppFetchOutcome>;
  /** Through the retry queue; never throws. */
  sendEvent(messageId: string, type: InAppEventType, buttonId: string | null): void;
  setTag(key: string, value: string | number | boolean | null): Promise<unknown>;
  requestPermission(): Promise<unknown>;
  /** The device's current language tag. */
  language(): string | null;
  /** Called after each successful registration. */
  onRegistered(listener: () => void): Subscription;
}

/** Foreground / background, from React Native's AppState in the app. */
export interface AppLifecycle {
  isForeground(): boolean;
  subscribe(listener: (foreground: boolean) => void): Subscription;
}

export interface PresentedMessage {
  message: InAppMessage;
  /** A button was tapped. */
  onButton(buttonId: string): void;
  /** Close button, tap outside a modal, swipe on a banner, Android back. */
  onDismiss(): void;
}

/** The UI (the host component) that puts one message on screen at a time. */
export interface InAppPresenter {
  present(message: PresentedMessage): void;
  dismiss(): void;
}

export interface InAppControllerDeps {
  api: InAppApi;
  store: KeyValueStore;
  lifecycle: AppLifecycle;
  /** Opens a URL outside the app (`open_url`) or through the OS's URL handling (`deep_link`). */
  openUrl(url: string): Promise<unknown>;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  logger?: Logger;
}

/**
 * Sessions, fetching, the cache, evaluation and showing (docs/in-app-messages.md, "What the SDK
 * does"). Knows nothing about React Native: the lifecycle, the URL opener and the presenter are
 * injected, so the whole algorithm runs in unit tests with a fake clock.
 */
export class InAppController {
  private readonly api: InAppApi;
  private readonly store: KeyValueStore;
  private readonly lifecycle: AppLifecycle;
  private readonly openUrl: (url: string) => Promise<unknown>;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly log: Logger;

  private messages: InAppMessage[] = [];
  private rawMessages: unknown[] = [];
  private etag: string | null = null;
  private cacheSubscriberId: string | null = null;
  private state: PersistedState = { sessions: 0, messages: {} };
  private readonly triggers = new Map<string, InAppTriggerValue>();

  private startPromise: Promise<void> | null = null;
  private subscriptions: Subscription[] = [];
  private foreground = false;
  private sessionStartedAt: number | null = null;
  private backgroundSince: number | null = null;
  private sessionTimers: unknown[] = [];
  /** A `session_time` timer fired while the app was in the background. */
  private missedTimer = false;
  private fetchNotBefore = 0;
  private registrationWait: unknown = null;
  /** The session-start evaluation ran before a presenter was attached. */
  private pendingSessionStart = false;

  private paused = false;
  private presenter: InAppPresenter | null = null;
  private showing: { message: InAppMessage; timer: unknown } | null = null;
  private readonly clickListeners = new Set<(event: InAppClickEvent) => void>();
  private deepLinkHandler: ((url: string) => void) | null = null;

  private persistChain: Promise<unknown> = Promise.resolve();
  private readonly inFlight = new Set<Promise<unknown>>();

  constructor(deps: InAppControllerDeps) {
    this.api = deps.api;
    this.store = deps.store;
    this.lifecycle = deps.lifecycle;
    this.openUrl = deps.openUrl;
    this.now = deps.now ?? Date.now;
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    this.log = deps.logger ?? createLogger();
  }

  // ---------------------------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------------------------

  /** Loads the cache and the local state, then follows the app's lifecycle. Idempotent. */
  start(): Promise<void> {
    if (this.startPromise === null) this.startPromise = this.track(this.setUp());
    return this.startPromise;
  }

  /** Sets a local trigger value (memory only) and evaluates. */
  addTrigger(key: string, value: InAppTriggerValue): void {
    if (typeof key !== 'string' || !NAME.test(key)) {
      throw new PusheeError('invalid_argument', 'Trigger keys are 1 to 64 characters from A-Z, a-z, 0-9, _ . : -');
    }
    if (typeof value === 'number' ? !Number.isFinite(value) : typeof value === 'string' ? value.length > TRIGGER_VALUE_MAX_LENGTH : typeof value !== 'boolean') {
      throw new PusheeError('invalid_argument', `Trigger values are strings of at most ${TRIGGER_VALUE_MAX_LENGTH} characters, finite numbers or booleans.`);
    }
    this.triggers.set(key, value);
    this.evaluate(null);
  }

  removeTrigger(key: string): void {
    if (this.triggers.delete(key)) this.evaluate(null);
  }

  clearTriggers(): void {
    if (this.triggers.size === 0) return;
    this.triggers.clear();
    this.evaluate(null);
  }

  /** Reports an app event for `event` triggers. Local only: nothing is sent to the server. */
  triggerEvent(name: string): void {
    if (typeof name !== 'string' || !NAME.test(name)) {
      throw new PusheeError('invalid_argument', 'Event names are 1 to 64 characters from A-Z, a-z, 0-9, _ . : -');
    }
    this.evaluate({ type: 'event', name });
  }

  /** While paused nothing new is shown; evaluations are skipped, not queued. A message on screen stays. */
  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
  }

  /** Called with the message id, button id and action before the SDK performs the action. */
  addClickListener(listener: (event: InAppClickEvent) => void): Subscription {
    this.clickListeners.add(listener);
    return { remove: () => this.clickListeners.delete(listener) };
  }

  /** Handles `deep_link` actions in the app (e.g. with your router) instead of `Linking.openURL`. */
  setDeepLinkHandler(handler: ((url: string) => void) | null): void {
    this.deepLinkHandler = handler;
  }

  /** The host component registers itself here; only one presenter is active. */
  attachPresenter(presenter: InAppPresenter): Subscription {
    if (this.presenter !== null && this.presenter !== presenter) this.closeSilently();
    this.presenter = presenter;
    if (this.pendingSessionStart) {
      this.pendingSessionStart = false;
      this.evaluate({ type: 'session_start' });
    }
    return {
      remove: () => {
        if (this.presenter !== presenter) return;
        this.closeSilently();
        this.presenter = null;
      },
    };
  }

  /** The message on screen, if any (tests, debugging). */
  current(): InAppMessage | null {
    return this.showing?.message ?? null;
  }

  /** Resolves when the work started so far (loading, fetching, persisting) has finished. */
  async idle(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.all([...this.inFlight]);
    await this.persistChain;
  }

  /** Stops following the lifecycle and clears timers (tests). */
  destroy(): void {
    this.subscriptions.forEach((s) => s.remove());
    this.subscriptions = [];
    this.clearSessionTimers();
    if (this.registrationWait !== null) this.clearTimer(this.registrationWait);
    this.registrationWait = null;
    this.closeSilently();
  }

  // ---------------------------------------------------------------------------------------------
  // Lifecycle and sessions
  // ---------------------------------------------------------------------------------------------

  private async setUp(): Promise<void> {
    try {
      this.state = await loadState(this.store);
      const cache = await loadCache(this.store);
      if (cache !== null) {
        const decoded = decodeRawMessages(cache.messages);
        this.messages = decoded.messages;
        this.rawMessages = decoded.raw;
        this.etag = cache.etag;
        this.cacheSubscriberId = cache.subscriberId;
      }
    } catch {
      this.log.warn('Could not read the cached in-app messages.');
    }
    this.subscriptions.push(
      this.lifecycle.subscribe((foreground) => this.onLifecycle(foreground)),
      this.api.onRegistered(() => this.onRegistered()),
    );
    if (this.lifecycle.isForeground()) this.onLifecycle(true);
  }

  private onLifecycle(foreground: boolean): void {
    if (!foreground) {
      if (this.foreground) {
        this.foreground = false;
        this.backgroundSince = this.now();
      }
      return;
    }
    if (this.foreground) return;
    this.foreground = true;
    const isNewSession = this.sessionStartedAt === null || (this.backgroundSince !== null && this.now() - this.backgroundSince >= SESSION_TIMEOUT_MS);
    this.backgroundSince = null;
    if (isNewSession) {
      void this.track(this.startSession());
    } else if (this.missedTimer) {
      this.missedTimer = false;
      this.evaluate(null);
    }
  }

  private async startSession(): Promise<void> {
    this.state.sessions += 1;
    const session = this.state.sessions;
    this.sessionStartedAt = this.now();
    this.missedTimer = false;
    this.pendingSessionStart = false;
    this.persistState();
    this.scheduleSessionTimers();
    this.log.debug(`In-app messages: session ${session} started.`);

    const result = await this.refresh();
    if (this.state.sessions !== session) return; // a newer session took over meanwhile
    if (result === 'not_registered') {
      // A fresh install registers right now: wait a little for it instead of evaluating an empty cache.
      if (this.registrationWait !== null) this.clearTimer(this.registrationWait);
      this.registrationWait = this.setTimer(() => {
        this.registrationWait = null;
        if (this.state.sessions === session) this.evaluate({ type: 'session_start' });
      }, REGISTRATION_WAIT_MS);
      return;
    }
    this.evaluate({ type: 'session_start' });
  }

  private onRegistered(): void {
    if (this.registrationWait === null) return;
    this.clearTimer(this.registrationWait);
    this.registrationWait = null;
    const session = this.state.sessions;
    void this.track(
      this.refresh().then(() => {
        if (this.state.sessions === session) this.evaluate({ type: 'session_start' });
      }),
    );
  }

  private scheduleSessionTimers(): void {
    this.clearSessionTimers();
    const started = this.sessionStartedAt;
    if (started === null) return;
    for (const threshold of sessionTimeThresholds(this.messages)) {
      const remaining = started + threshold - this.now();
      if (remaining <= 0) continue; // already holds at every evaluation from now on
      this.sessionTimers.push(this.setTimer(() => this.onSessionTimer(), remaining));
    }
  }

  private clearSessionTimers(): void {
    this.sessionTimers.forEach((t) => this.clearTimer(t));
    this.sessionTimers = [];
  }

  private onSessionTimer(): void {
    if (!this.foreground) {
      this.missedTimer = true;
      return;
    }
    this.evaluate(null);
  }

  // ---------------------------------------------------------------------------------------------
  // Fetch and cache
  // ---------------------------------------------------------------------------------------------

  private async refresh(): Promise<'done' | 'not_registered'> {
    const now = this.now();
    if (now < this.fetchNotBefore) return 'done'; // fetched less than a minute ago, or Retry-After runs
    this.fetchNotBefore = now + FETCH_INTERVAL_MS;
    let outcome: InAppFetchOutcome;
    try {
      outcome = await this.api.fetch({ etag: this.etag, etagSubscriberId: this.cacheSubscriberId, language: this.api.language() });
    } catch {
      outcome = { kind: 'unavailable', retryAfterSeconds: null };
    }
    switch (outcome.kind) {
      case 'ok': {
        const decoded = decodeMessageList(outcome.body);
        if (decoded === null) {
          this.log.warn('The in-app messages answer had no message list; keeping the cached one.');
          return 'done';
        }
        this.messages = decoded.messages;
        this.rawMessages = decoded.raw;
        this.etag = outcome.etag;
        this.cacheSubscriberId = outcome.subscriberId;
        this.scheduleSessionTimers();
        const cache = { etag: this.etag, subscriberId: this.cacheSubscriberId, messages: this.rawMessages };
        this.persist(() => saveCache(this.store, cache).then((ok) => ok || this.log.warn('Could not store the in-app messages cache.')));
        return 'done';
      }
      case 'not_modified':
        return 'done';
      case 'unavailable':
        if (outcome.notRegistered === true) {
          this.fetchNotBefore = 0; // nothing was sent
          return 'not_registered';
        }
        if (outcome.retryAfterSeconds !== null) this.fetchNotBefore = Math.max(this.fetchNotBefore, now + outcome.retryAfterSeconds * 1000);
        this.log.debug('In-app messages could not be fetched; using the cached list.');
        return 'done';
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Evaluation and showing
  // ---------------------------------------------------------------------------------------------

  private evaluate(moment: EvaluationMoment): void {
    if (this.sessionStartedAt === null || !this.foreground || this.paused || this.showing !== null) return;
    if (this.presenter === null) {
      if (moment?.type === 'session_start') this.pendingSessionStart = true;
      return;
    }
    const message = selectMessage(this.messages, {
      now: this.now(),
      moment,
      triggers: this.triggers,
      sessionStartedAt: this.sessionStartedAt,
      session: this.state.sessions,
      local: this.state.messages,
    });
    if (message !== null) this.show(message, this.presenter);
  }

  private show(message: InAppMessage, presenter: InAppPresenter): void {
    const previous = this.state.messages[message.id];
    this.state.messages[message.id] = { count: (previous?.count ?? 0) + 1, last: this.now(), session: this.state.sessions };
    this.persistState();
    this.api.sendEvent(message.id, 'impression', null);

    const shown: { message: InAppMessage; timer: unknown } = { message, timer: null };
    this.showing = shown;
    const seconds = message.content.dismissAfterSeconds;
    if (seconds !== null && (message.content.layout === 'banner_top' || message.content.layout === 'banner_bottom')) {
      shown.timer = this.setTimer(() => {
        shown.timer = null;
        this.handleDismiss(message.id);
      }, seconds * 1000);
    }
    this.log.debug(`In-app messages: showing ${message.id}.`);
    try {
      presenter.present({ message, onButton: (buttonId) => this.handleButton(message.id, buttonId), onDismiss: () => this.handleDismiss(message.id) });
    } catch {
      this.log.error('The in-app message host threw while presenting a message.');
      this.closeSilently();
    }
  }

  private handleButton(messageId: string, buttonId: string): void {
    if (this.showing?.message.id !== messageId) return; // already closed
    const button = this.showing.message.content.buttons.find((b) => b.id === buttonId);
    if (button === undefined) return;
    this.api.sendEvent(messageId, 'click', buttonId);
    const event: InAppClickEvent = { messageId, buttonId, action: button.action };
    this.clickListeners.forEach((listener) => {
      try {
        listener(event);
      } catch {
        this.log.error('An in-app message click listener threw an error.');
      }
    });
    // Every action closes the message (no extra `dismiss`); closing first lets a `track_event`
    // action show the next message.
    this.close();
    this.perform(button.action);
  }

  private handleDismiss(messageId: string): void {
    if (this.showing?.message.id !== messageId) return;
    this.api.sendEvent(messageId, 'dismiss', null);
    this.close();
  }

  private perform(action: InAppAction): void {
    const failed = (what: string) => () => this.log.warn(`In-app message action ${what} failed.`);
    switch (action.type) {
      case 'dismiss':
        return;
      case 'open_url':
        void this.openUrl(action.url).catch(failed('open_url'));
        return;
      case 'deep_link':
        if (this.deepLinkHandler !== null) {
          try {
            this.deepLinkHandler(action.url);
          } catch {
            failed('deep_link')();
          }
        } else {
          void this.openUrl(action.url).catch(failed('deep_link'));
        }
        return;
      case 'request_push_permission':
        void this.api.requestPermission().catch(failed('request_push_permission'));
        return;
      case 'set_tag':
        void this.api.setTag(action.key, action.value).catch(failed('set_tag'));
        return;
      case 'track_event':
        this.evaluate({ type: 'event', name: action.name });
        return;
    }
  }

  private close(): void {
    const presenter = this.presenter;
    this.closeSilently();
    try {
      presenter?.dismiss();
    } catch {
      this.log.error('The in-app message host threw while closing a message.');
    }
  }

  /** Forgets the message on screen without reporting anything. */
  private closeSilently(): void {
    if (this.showing?.timer != null) this.clearTimer(this.showing.timer);
    this.showing = null;
  }

  // ---------------------------------------------------------------------------------------------
  // Persistence
  // ---------------------------------------------------------------------------------------------

  private persistState(): void {
    const snapshot: PersistedState = { sessions: this.state.sessions, messages: { ...this.state.messages } };
    this.persist(() => saveState(this.store, snapshot).then((ok) => ok || this.log.warn('Could not store the in-app message state.')));
  }

  /** Writes run one after another: two chunked writes of the same key must not interleave. */
  private persist(write: () => Promise<unknown>): void {
    this.persistChain = this.persistChain.then(write).catch(() => undefined);
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    this.inFlight.add(promise);
    const done = () => this.inFlight.delete(promise);
    promise.then(done, done);
    return promise;
  }
}
