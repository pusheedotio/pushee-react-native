import * as Crypto from 'expo-crypto';

import { backoffDelay } from './backoff';
import { PusheeError } from './errors';
import { type ApiOutcome, type ApiRequest, type FetchLike, send } from './http';
import { ATTRIBUTION_WINDOW_MS, buildCustomEvent, type CustomEventBody, MAX_EVENTS_PER_REQUEST, validateCustomEvent } from './events';
import { checkMessageId, inboxListQuery, parseInboxMessage, parseInboxPage, parseUnreadCount } from './inbox';
import { normalizeLiveActivityToken, validateLiveActivityId, validateLiveActivityType } from './liveActivities';
import type { InAppEventType, InAppFetchOutcome } from './inAppMessages/controller';
import { createLogger, type Logger } from './log';
import type { NativeDeviceInfo, NativeNotificationEvent, PusheeNativeModule } from './native';
import { parsePayload, rawLaunchUrl } from './payload';
import { buildRegistrationBody, notificationsEnabled, parseRegistrationResponse } from './registration';
import { type DeviceCredentials, KEYS, type KeyValueStore, loadOrCreateCredentials } from './storage';
import { validateTags } from './tags';
import type {
  EventPropertyValue,
  IdentityResult,
  PusheeEventType,
  PusheeInboxListOptions,
  PusheeInboxMessage,
  PusheeInboxPage,
  PusheeInitOptions,
  PusheeNotification,
  PusheeNotificationOpenedEvent,
  Subscription,
  TagValue,
} from './types';

/** Contract retry rules: after a 402 wait at least one hour before registering this device again. */
export const LIMIT_BACKOFF_MS = 60 * 60_000;
/** Contract rule 15: a `received` hours later is pointless; queued events are dropped after this. */
export const EVENT_TTL_MS = 60 * 60_000;
export const MAX_QUEUED_EVENTS = 200;
/** Custom events (`trackEvent(name, ...)`) waiting longer than this are dropped. */
export const CUSTOM_EVENT_TTL_MS = 24 * 60 * 60_000;
/** At most this many custom events wait in the queue; the oldest is dropped first. */
export const MAX_QUEUED_CUSTOM_EVENTS = 1_000;
/** Calls kept in memory while privacy consent is missing. */
export const MAX_DEFERRED_CALLS = 200;
const MAX_UNDELIVERED = 20;
/**
 * Inbox calls are interactive (a screen waits for them), so they do not join the queue: a network
 * error, 5xx or 429 is retried at most this often in total, then the call rejects and the UI offers
 * a retry. A longer `Retry-After` than INBOX_MAX_RETRY_AFTER_MS rejects at once.
 */
export const INBOX_MAX_ATTEMPTS = 3;
export const INBOX_MAX_RETRY_AFTER_MS = 30_000;
/** How long an inbox call made right after launch waits for the first registration. */
export const INBOX_REGISTRATION_WAIT_MS = 15_000;

export interface ClientDeps {
  native: PusheeNativeModule;
  fetch: FetchLike;
  store: KeyValueStore;
  now?: () => number;
  random?: () => number;
  randomBytes?: (n: number) => Uint8Array;
  randomUUID?: () => string;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  logger?: Logger;
  /** Opens a push's launch URL (React Native's `Linking.openURL` in the app). Without it nothing is opened. */
  openUrl?: (url: string) => Promise<unknown>;
}

interface Pending<T> {
  resolve(value: T): void;
  reject(error: PusheeError): void;
  /** Re-registered once after a 401 (contract, Recovering from 401). */
  reauthed: boolean;
}

type Op =
  | (Pending<IdentityResult> & { kind: 'identity'; externalId: string | null; identityHash: string | null; hashRefreshed: boolean })
  | (Pending<Record<string, string>> & { kind: 'tags'; tags: Record<string, TagValue> })
  | (Pending<void> & { kind: 'event'; notification: string; type: PusheeEventType; action: string | null; createdAt: number })
  | (Pending<void> & { kind: 'custom'; event: CustomEventBody; createdAt: number })
  /** `token` null removes the activity's token (DELETE). */
  | (Pending<void> & { kind: 'liveActivity'; activityId: string; activityType: string | null; token: string | null })
  /** `token` null removes the type's push-to-start token (DELETE). */
  | (Pending<void> & { kind: 'pushToStart'; activityType: string; token: string | null })
  | (Pending<void> & { kind: 'inapp_event'; message: string; type: InAppEventType; buttonId: string | null; createdAt: number });

type CustomOp = Extract<Op, { kind: 'custom' }>;

type Listener<T> = (value: T) => void;

export class PusheeClient {
  private readonly native: PusheeNativeModule;
  private readonly fetchFn: FetchLike;
  private readonly store: KeyValueStore;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly randomBytes: (n: number) => Uint8Array;
  private readonly randomUUID: () => string;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly openUrl: ((url: string) => Promise<unknown>) | null;
  readonly log: Logger;

  private options: PusheeInitOptions = { appKey: '' };
  private initPromise: Promise<void> | null = null;
  private credentials: DeviceCredentials | null = null;
  private device: NativeDeviceInfo | null = null;
  private appIdentifier = '';
  private token: string | null = null;
  private enabled = false;
  private subscriberId: string | null = null;
  private sharedSubscriberId: string | null = null;
  private externalId: string | null = null;
  private identityHash: string | null = null;
  private blockedUntil = 0;
  /** The last notification the user opened or clicked, attached to custom events for 24 hours. */
  private lastOpened: { id: string; at: number } | null = null;

  private registerRequested = false;
  /** Set when registration failed permanently and there is no subscriber id to fall back to. */
  private registrationError: PusheeError | null = null;
  private limitLogged = false;
  private tokenRecoveryTried = false;
  private identityRefreshDone = false;

  /** Privacy consent (only consulted with `consentRequired`). */
  private consented = false;
  private booted = false;
  /** Calls made while consent is missing, replayed in order once it is given. Memory only. */
  private deferred: { run: () => Promise<unknown>; drop: (e: PusheeError) => void }[] = [];

  private readonly queue: Op[] = [];
  /** The op whose request is on the wire right now. */
  private inFlight: Op | null = null;
  private attempt = 0;
  private retryTimer: unknown = null;
  private retryNotBefore = 0;
  private pumping: Promise<void> | null = null;
  private pumpAgain = false;

  private readonly receivedListeners = new Set<Listener<PusheeNotification>>();
  private readonly openedListeners = new Set<Listener<PusheeNotificationOpenedEvent>>();
  private undeliveredReceived: PusheeNotification[] = [];
  private undeliveredOpened: PusheeNotificationOpenedEvent[] = [];
  private nativeSubscriptions: Subscription[] = [];
  private readonly registeredListeners = new Set<() => void>();

  /** Inbox calls waiting for the first registration (resolved with the subscriber id). */
  private readonly registrationWaiters = new Set<{ resolve(id: string): void; reject(e: PusheeError): void; timer: unknown }>();
  private inboxUnread: number | null = null;
  private readonly unreadListeners = new Set<Listener<number>>();
  private unreadRefreshing = false;
  private unreadRefreshAgain = false;

  constructor(deps: ClientDeps) {
    this.native = deps.native;
    this.fetchFn = deps.fetch;
    this.store = deps.store;
    this.now = deps.now ?? Date.now;
    this.random = deps.random ?? Math.random;
    this.randomBytes = deps.randomBytes ?? Crypto.getRandomBytes;
    this.randomUUID = deps.randomUUID ?? Crypto.randomUUID;
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    this.log = deps.logger ?? createLogger();
    this.openUrl = deps.openUrl ?? null;
  }

  // ---------------------------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------------------------

  init(options: PusheeInitOptions): Promise<void> {
    if (this.initPromise !== null) {
      this.log.warn('init() was called more than once; the first configuration stays in effect.');
      return this.initPromise;
    }
    if (typeof options?.appKey !== 'string' || options.appKey.trim() === '') {
      return Promise.reject(new PusheeError('invalid_argument', 'init() needs the project\'s public app key (appKey).'));
    }
    this.options = { ...options, appKey: options.appKey.trim() };
    if (options.logLevel !== undefined) this.log.setLevel(options.logLevel);
    this.initPromise = this.setUp();
    return this.initPromise;
  }

  async requestPermission(): Promise<boolean> {
    const status = await this.native.requestPermission();
    this.updateEnabled(notificationsEnabled(status));
    return notificationsEnabled(status);
  }

  /**
   * Sets the external id (your user id). Pass `identityHash` (HMAC-SHA256 of the external id with
   * the project's identity secret, computed by YOUR server) when the project uses identity verification.
   * Resolves once the server accepted it; while offline the call waits in the queue.
   */
  async login(externalId: string, options: { identityHash?: string | null } = {}): Promise<IdentityResult> {
    if (typeof externalId !== 'string' || externalId.trim() === '') {
      throw new PusheeError('invalid_argument', 'login() needs a non-empty external id; use logout() to clear it.');
    }
    if (externalId.length > 255) throw new PusheeError('invalid_argument', 'The external id is at most 255 characters.');
    const hash = options.identityHash ?? null;
    if (hash !== null && !/^[0-9a-fA-F]{64}$/.test(hash)) {
      throw new PusheeError('invalid_argument', 'identityHash must be 64 hexadecimal characters.');
    }
    await this.requireInit();
    if (!this.allowed()) return this.deferUntilConsent(() => this.login(externalId, options));
    await this.persistIdentity(externalId, hash);
    return this.enqueueIdentity(externalId, hash);
  }

  /** Clears the external id and optionally removes user-specific tags. The device stays registered. */
  async logout(options: { removeTags?: string[] } = {}): Promise<void> {
    if (options.removeTags !== undefined && options.removeTags.length > 0) {
      validateTags(Object.fromEntries(options.removeTags.map((k) => [k, null])));
    }
    await this.requireInit();
    if (!this.allowed()) return this.deferUntilConsent(() => this.logout(options));
    await this.persistIdentity(null, null);
    const identity = this.enqueueIdentity(null, null);
    const removals = options.removeTags !== undefined && options.removeTags.length > 0 ? this.removeTags(options.removeTags) : Promise.resolve({});
    await Promise.all([identity, removals]);
  }

  /** Merges tags (`null` removes a key). Resolves with the device's complete tag set. */
  async setTags(tags: Record<string, TagValue>): Promise<Record<string, string>> {
    validateTags(tags);
    await this.requireInit();
    if (!this.allowed()) return this.deferUntilConsent(() => this.setTags(tags));
    return new Promise((resolve, reject) => {
      this.queue.push({ kind: 'tags', tags: { ...tags }, resolve, reject, reauthed: false });
      void this.pump();
    });
  }

  removeTags(keys: string[]): Promise<Record<string, string>> {
    return this.setTags(Object.fromEntries(keys.map((k) => [k, null])));
  }

  /**
   * Tracks a custom event (`purchase`, `level_up`) for this device. Validated locally: an invalid
   * event is rejected at once and never queued. Events are batched (up to 50 per request), wait in
   * memory until the device is registered and the network answers, and are dropped after 24 hours.
   * An event tracked within 24 hours after the user opened a Pushee notification carries that
   * notification's id. Resolves when the server accepted the event.
   *
   * The older form `trackEvent(notificationId, type, action?)` still reports a delivery event;
   * use `trackNotificationEvent` for that.
   */
  trackEvent(name: string, properties?: Record<string, EventPropertyValue> | null, value?: number | null): Promise<void>;
  /** @deprecated Use `trackNotificationEvent(notificationId, type, action)`. */
  trackEvent(notificationId: string, type: PusheeEventType, action?: string | null): Promise<void>;
  async trackEvent(
    name: string,
    second?: Record<string, EventPropertyValue> | PusheeEventType | null,
    third?: number | string | null,
  ): Promise<void> {
    if (typeof second === 'string') {
      return this.trackNotificationEvent(name, second, typeof third === 'string' ? third : null);
    }
    try {
      validateCustomEvent(name, second, third);
    } catch (e) {
      if (e instanceof PusheeError) this.log.warn(`trackEvent: ${e.message} The event was not queued.`);
      throw e;
    }
    await this.requireInit();
    if (!this.allowed()) {
      // Dropped like delivery events: nothing is kept for later without consent.
      this.log.debug('No privacy consent; dropping a custom event.');
      return;
    }
    const event = buildCustomEvent(name, second, third as number | null | undefined, this.attributedNotification());
    return this.enqueueCustom(event);
  }

  /**
   * Reports a delivery event for a Pushee notification id. The SDK already reports `received`
   * (where the platform allows it) and `clicked` on taps; use this for custom flows only.
   */
  async trackNotificationEvent(notificationId: string, type: PusheeEventType, action: string | null = null): Promise<void> {
    if (typeof notificationId !== 'string' || notificationId === '' || notificationId.length > 64) {
      throw new PusheeError('invalid_argument', 'notificationId must be 1 to 64 characters.');
    }
    if (type !== 'received' && type !== 'opened' && type !== 'clicked') {
      throw new PusheeError('invalid_argument', 'type must be received, opened or clicked.');
    }
    if (action !== null && (action === '' || action.length > 64)) {
      throw new PusheeError('invalid_argument', 'action must be 1 to 64 characters.');
    }
    await this.requireInit();
    if (!this.allowed()) {
      // Dropped, not kept: events only matter close to the push.
      this.log.debug(`No privacy consent; dropping a ${type} event.`);
      return;
    }
    if (type !== 'received') this.rememberOpen(notificationId);
    return this.enqueueEvent(notificationId, type, action);
  }

  /**
   * iOS Live Activities: registers the update token of a running activity (lowercase hex of
   * `activity.pushTokenUpdates`) under `activityId`, so your backend can update and end it by that
   * id. `activityType` is the Swift name of its `ActivityAttributes` struct. Resolves once the
   * server accepted it; while offline the call waits in the queue.
   */
  async enterLiveActivity(activityId: string, activityType: string, token: string): Promise<void> {
    const id = validateLiveActivityId(activityId);
    const type = validateLiveActivityType(activityType);
    const hex = normalizeLiveActivityToken(token);
    await this.requireInit();
    this.requireIos();
    if (!this.allowed()) return this.deferUntilConsent(() => this.enterLiveActivity(activityId, activityType, token));
    return this.enqueueLiveActivity({ kind: 'liveActivity', activityId: id, activityType: type, token: hex });
  }

  /** iOS Live Activities: removes this device's token for `activityId` (the activity ended). */
  async exitLiveActivity(activityId: string): Promise<void> {
    const id = validateLiveActivityId(activityId);
    await this.requireInit();
    this.requireIos();
    if (!this.allowed()) return this.deferUntilConsent(() => this.exitLiveActivity(activityId));
    return this.enqueueLiveActivity({ kind: 'liveActivity', activityId: id, activityType: null, token: null });
  }

  /** iOS 17.2+: registers the push-to-start token of `activityType` (lowercase hex of `pushToStartTokenUpdates`). */
  async setPushToStartToken(activityType: string, token: string): Promise<void> {
    const type = validateLiveActivityType(activityType);
    const hex = normalizeLiveActivityToken(token);
    await this.requireInit();
    this.requireIos();
    if (!this.allowed()) return this.deferUntilConsent(() => this.setPushToStartToken(activityType, token));
    return this.enqueueLiveActivity({ kind: 'pushToStart', activityType: type, token: hex });
  }

  /** iOS Live Activities: removes the push-to-start token of `activityType`. */
  async removePushToStartToken(activityType: string): Promise<void> {
    const type = validateLiveActivityType(activityType);
    await this.requireInit();
    this.requireIos();
    if (!this.allowed()) return this.deferUntilConsent(() => this.removePushToStartToken(activityType));
    return this.enqueueLiveActivity({ kind: 'pushToStart', activityType: type, token: null });
  }

  /**
   * iOS 16.1+: observes ActivityKit for the default `PusheeLiveActivityAttributes` type and
   * registers its push-to-start token (iOS 17.2+) and the update token of each activity that
   * carries a Pushee activity id (`pushee.activity_id`, e.g. started by a push); ended activities
   * are removed.
   */
  async setupDefaultLiveActivities(): Promise<void> {
    await this.requireInit();
    this.requireIos();
    try {
      await this.native.setupDefaultLiveActivities();
    } catch (e) {
      const error = e as { code?: unknown; message?: unknown } | null;
      if (error?.code === 'unsupported_platform') {
        throw new PusheeError('unsupported_platform', typeof error.message === 'string' ? error.message : 'Live Activities are not available on this iOS version.');
      }
      throw e;
    }
  }

  /**
   * Records the user's privacy consent (persisted in secure storage, never sent). Only has an effect
   * with `consentRequired`. Giving it registers the device and replays the calls made meanwhile;
   * revoking it stops every further request. Nothing is deleted on the server and the device secret
   * is kept, so consent given again resumes as the same device. May be called before `init`.
   */
  async setConsentGiven(given: boolean): Promise<void> {
    try {
      await this.store.set(KEYS.consentGiven, given ? '1' : '0');
    } catch {
      this.log.warn('Could not persist the consent decision; it applies to this launch only.');
    }
    if (this.initPromise === null) {
      this.consented = given;
      return;
    }
    await this.initPromise.catch(() => undefined);
    const was = this.consented;
    this.consented = given;
    if (this.options.consentRequired !== true || given === was) return;
    await this.setExtensionSendingBlocked(!given);
    if (!given) {
      if (this.retryTimer !== null) this.clearTimer(this.retryTimer);
      this.retryTimer = null;
      this.log.info('Privacy consent revoked; Pushee sends nothing from now on.');
      return;
    }
    this.log.info('Privacy consent given; registering.');
    if (!this.booted) {
      await this.boot();
    } else {
      this.requestRegistration();
      void this.pump();
    }
    // In order, each after the previous one settled (a login before a logout must stay first).
    const calls = this.deferred;
    this.deferred = [];
    void (async () => {
      for (const call of calls) await call.run().catch(() => undefined);
    })();
  }

  /** Whether privacy consent is given (always `true` without `consentRequired`). */
  isConsentGiven(): boolean {
    return this.allowed();
  }

  /**
   * iOS: sets the app icon badge and the count the Notification Service Extension adds
   * `badge_increment` pushes to (stored in the App Group). `0` clears the badge. Android: no-op.
   */
  async setBadgeCount(count: number): Promise<void> {
    if (typeof count !== 'number' || !Number.isFinite(count)) {
      throw new PusheeError('invalid_argument', 'count must be a finite number.');
    }
    if (this.native.setBadgeCount === undefined) return;
    try {
      await this.native.setBadgeCount(Math.max(0, Math.trunc(count)));
    } catch {
      this.log.warn('Could not set the badge count.');
    }
  }

  addNotificationReceivedListener(listener: Listener<PusheeNotification>): Subscription {
    this.receivedListeners.add(listener);
    const backlog = this.undeliveredReceived;
    this.undeliveredReceived = [];
    backlog.forEach((n) => this.safeCall(listener, n));
    return { remove: () => this.receivedListeners.delete(listener) };
  }

  /** Fires when the user taps a push or one of its action buttons; also for the tap that launched the app. */
  addNotificationOpenedListener(listener: Listener<PusheeNotificationOpenedEvent>): Subscription {
    this.openedListeners.add(listener);
    const backlog = this.undeliveredOpened;
    this.undeliveredOpened = [];
    backlog.forEach((e) => this.safeCall(listener, e));
    return { remove: () => this.openedListeners.delete(listener) };
  }

  getSubscriberId(): string | null {
    return this.subscriberId;
  }

  /** The device's language tag as the native layer reported it at launch. */
  getLanguage(): string | null {
    return this.device?.language ?? null;
  }

  /** Called after every successful registration (the in-app messages controller waits for the first). */
  addRegisteredListener(listener: () => void): Subscription {
    this.registeredListeners.add(listener);
    return { remove: () => this.registeredListeners.delete(listener) };
  }

  /**
   * `GET /sdk/devices/{id}/in-app-messages`, outside the queue: a failure means "use the cache", not
   * "retry later". A 401 registers again (same token and secret) and retries once (contract,
   * Recovering from 401). `If-None-Match` is sent only when the cached list belongs to this subscriber.
   */
  async fetchInAppMessages(request: { etag: string | null; etagSubscriberId: string | null; language: string | null }): Promise<InAppFetchOutcome> {
    if (this.initPromise === null) return { kind: 'unavailable', retryAfterSeconds: null, notRegistered: true };
    await this.initPromise.catch(() => undefined);
    // No request at all without privacy consent; the controller keeps using its cache.
    if (!this.allowed()) return { kind: 'unavailable', retryAfterSeconds: null };
    for (let reauthed = false; ; reauthed = true) {
      const subscriberId = this.subscriberId;
      const credentials = this.credentials;
      if (subscriberId === null || credentials === null) return { kind: 'unavailable', retryAfterSeconds: null, notRegistered: true };
      const query = request.language !== null && request.language !== '' ? `?language=${encodeURIComponent(request.language)}` : '';
      const headers: Record<string, string> = {};
      if (request.etag !== null && request.etagSubscriberId === subscriberId) headers['If-None-Match'] = request.etag;
      const outcome = await this.call({
        method: 'GET',
        path: `/api/v1/sdk/devices/${encodeURIComponent(subscriberId)}/in-app-messages${query}`,
        deviceSecret: credentials.deviceSecret,
        headers,
      });
      switch (outcome.kind) {
        case 'ok':
          if (outcome.status === 304) return { kind: 'not_modified', subscriberId };
          return { kind: 'ok', body: outcome.body, etag: outcome.etag ?? null, subscriberId };
        case 'retry':
          return { kind: 'unavailable', retryAfterSeconds: outcome.retryAfterSeconds };
        case 'unauthenticated':
          if (!reauthed && this.token !== null) {
            this.log.warn('The server answered 401 to the in-app messages fetch; registering again and retrying once.');
            this.requestRegistration();
            await this.flush();
            continue;
          }
          this.log.error('The server answered 401 to the in-app messages fetch; using the cached list.');
          return { kind: 'unavailable', retryAfterSeconds: null };
        default:
          this.log.error(`The in-app messages fetch failed with ${outcome.kind === 'fail' ? outcome.status : 402}; using the cached list.`);
          return { kind: 'unavailable', retryAfterSeconds: null };
      }
    }
  }

  /** Queues an in-app message event (impression, click with `button_id`, dismiss). Never throws. */
  trackInAppEvent(messageId: string, type: InAppEventType, buttonId: string | null = null): void {
    if (this.initPromise === null) return;
    if (!this.allowed()) {
      // Dropped, not kept, like notification events.
      this.log.debug(`No privacy consent; dropping an in-app ${type} event.`);
      return;
    }
    void this.enqueue({ kind: 'inapp_event', message: messageId, type, buttonId: type === 'click' ? buttonId : null }).catch(() => undefined);
  }

  // ---------------------------------------------------------------------------------------------
  // Message Center (inbox)
  // ---------------------------------------------------------------------------------------------

  /** One page of the inbox, newest first. Pass `nextCursor` as `cursor` for the next page. */
  async inboxList(options: PusheeInboxListOptions = {}): Promise<PusheeInboxPage> {
    const query = inboxListQuery(options);
    const outcome = await this.inboxRequest('GET', query);
    const page = outcome.kind === 'ok' ? parseInboxPage(outcome.body) : null;
    if (page === null) throw this.inboxFailure('list', outcome);
    this.setUnread(page.unreadCount);
    return page;
  }

  async inboxUnreadCount(): Promise<number> {
    const outcome = await this.inboxRequest('GET', '/unread-count');
    const count = outcome.kind === 'ok' ? parseUnreadCount(outcome.body) : null;
    if (count === null) throw this.inboxFailure('unread-count', outcome);
    this.setUnread(count);
    return count;
  }

  /** Marks a message read (idempotent: a read message keeps its first `readAt`). Resolves with the message. */
  inboxMarkRead(id: string): Promise<PusheeInboxMessage> {
    return this.inboxMark(id, true);
  }

  inboxMarkUnread(id: string): Promise<PusheeInboxMessage> {
    return this.inboxMark(id, false);
  }

  async inboxMarkAllRead(): Promise<void> {
    const outcome = await this.inboxRequest('POST', '/read-all');
    if (outcome.kind !== 'ok') throw this.inboxFailure('read-all', outcome);
    this.setUnread(parseUnreadCount(outcome.body) ?? 0);
  }

  /** Deletes a message on every device of its owner. An id that is already gone counts as deleted. */
  async inboxDelete(id: string): Promise<void> {
    const outcome = await this.inboxRequest('DELETE', `/${encodeURIComponent(checkMessageId(id))}`);
    // 404: unknown, expired or already deleted (on this or another device of the user). Gone either way.
    if (outcome.kind !== 'ok' && outcome.status !== 404) throw this.inboxFailure('delete', outcome);
    this.refreshUnreadCount();
  }

  /**
   * Observes the unread count: called with the current value (when known) and on every change.
   * While a listener is attached the count is refreshed when the app comes to the foreground,
   * when a push arrives and after a message is marked or deleted.
   */
  addInboxUnreadCountListener(listener: Listener<number>): Subscription {
    this.unreadListeners.add(listener);
    if (this.inboxUnread !== null) this.safeCall(listener, this.inboxUnread);
    return { remove: () => this.unreadListeners.delete(listener) };
  }

  /** The last unread count the server answered, or `null` before the first inbox call. */
  getInboxUnreadCount(): number | null {
    return this.inboxUnread;
  }

  /** Fetches the unread count in the background for the listeners (coalesced, errors ignored). */
  refreshUnreadCount(): void {
    if (this.unreadListeners.size === 0 || this.initPromise === null) return;
    if (this.unreadRefreshing) {
      this.unreadRefreshAgain = true;
      return;
    }
    this.unreadRefreshing = true;
    void (async () => {
      try {
        do {
          this.unreadRefreshAgain = false;
          await this.inboxUnreadCount().catch(() => undefined);
        } while (this.unreadRefreshAgain);
      } finally {
        this.unreadRefreshing = false;
      }
    })();
  }

  /** Resolves when the queue has nothing left to do right now (tests, and apps that want to wait). */
  async flush(): Promise<void> {
    if (this.initPromise !== null) await this.initPromise.catch(() => undefined);
    while (this.pumping !== null) await this.pumping;
  }

  /** Tears down listeners and timers (tests). */
  destroy(): void {
    this.registrationWaiters.forEach((w) => this.clearTimer(w.timer));
    this.registrationWaiters.clear();
    this.nativeSubscriptions.forEach((s) => s.remove());
    this.nativeSubscriptions = [];
    if (this.retryTimer !== null) this.clearTimer(this.retryTimer);
    this.retryTimer = null;
  }

  // ---------------------------------------------------------------------------------------------
  // Launch
  // ---------------------------------------------------------------------------------------------

  private async setUp(): Promise<void> {
    this.nativeSubscriptions.push(
      this.native.addListener('onPushToken', ({ token }) => this.onToken(token)),
      this.native.addListener('onNotificationReceived', (e) => this.onNativeReceived(e)),
      this.native.addListener('onNotificationOpened', (e) => this.onNativeOpened(e)),
      this.native.addListener('onForeground', () => void this.onForeground()),
      this.native.addListener('onLiveActivityToken', (e) => this.fromNative('Live Activity token', () => this.enterLiveActivity(e.activityId, e.activityType, e.token))),
      this.native.addListener('onLiveActivityEnded', (e) => this.fromNative('Live Activity end', () => this.exitLiveActivity(e.activityId))),
      this.native.addListener('onPushToStartToken', (e) => this.fromNative('push-to-start token', () => this.setPushToStartToken(e.activityType, e.token))),
    );

    this.device = await this.native.getDeviceInfo();
    this.appIdentifier = this.options.appIdentifier ?? this.device.appIdentifier;
    if (this.options.consentRequired === true) {
      try {
        this.consented = (await this.store.get(KEYS.consentGiven)) === '1';
      } catch {
        this.consented = false;
      }
    }

    // Buffered before JS listened (cold start from a tap). Listeners were attached first, so the
    // native side either buffered an event or emitted it, never both.
    try {
      for (const e of await this.native.takePendingEvents()) {
        if (e.kind === 'received') this.onNativeReceived(e);
        else this.onNativeOpened(e);
      }
    } catch {
      this.log.warn('Could not read notification events buffered by the native layer.');
    }

    if (!this.allowed()) {
      await this.setExtensionSendingBlocked(true);
      this.log.info('Waiting for privacy consent (setConsentGiven(true)); nothing is sent or stored until then.');
      return;
    }
    if (this.options.consentRequired === true) await this.setExtensionSendingBlocked(false);
    await this.boot();
  }

  /** Everything `setUp` does once consent is not (or no longer) missing. */
  private async boot(): Promise<void> {
    if (this.booted) return;
    this.booted = true;
    try {
      this.credentials = await loadOrCreateCredentials(this.store, this.randomBytes, this.randomUUID);
    } catch (e) {
      this.registrationError = e instanceof PusheeError ? e : new PusheeError('storage_failed', 'Secure storage failed.');
      this.log.error(this.registrationError.message);
      this.rejectAll(this.registrationError);
      this.settleRegistrationWaiters(null, this.registrationError);
      return;
    }
    await this.loadState();

    if (this.options.requestPermissionOnInit === true) {
      this.enabled = notificationsEnabled(await this.native.requestPermission());
    } else {
      this.enabled = notificationsEnabled(await this.native.getPermissionStatus());
    }

    try {
      const token = await this.native.getPushToken();
      if (token !== null && token !== '') this.token = token;
    } catch {
      this.log.warn('The push token is not available yet; registration waits for it.');
    }
    if (this.token === null) this.log.info('No push token yet; registering when the platform delivers one.');

    // Rule 7: register on every launch.
    this.requestRegistration();
  }

  private async loadState(): Promise<void> {
    const read = async (key: string) => {
      try {
        return await this.store.get(key);
      } catch {
        return null;
      }
    };
    this.subscriberId = await read(KEYS.subscriberId);
    this.externalId = await read(KEYS.externalId);
    this.identityHash = await read(KEYS.identityHash);
    this.blockedUntil = Number((await read(KEYS.blockedUntil)) ?? 0) || 0;
    const opened = parseLastOpened(await read(KEYS.lastOpened));
    // A tap buffered by the native layer may already have set a newer one during this launch.
    if (opened !== null && (this.lastOpened === null || opened.at > this.lastOpened.at)) this.lastOpened = opened;
    if ((await read(KEYS.identitySynced)) === '0') {
      // A login/logout that never reached the server before the app was killed.
      void this.enqueueIdentity(this.externalId, this.identityHash).catch(() => undefined);
    }
  }

  private allowed(): boolean {
    return this.options.consentRequired !== true || this.consented;
  }

  /** Keeps `run` until consent is given; the returned promise settles with its result. */
  private deferUntilConsent<T>(run: () => Promise<T>): Promise<T> {
    this.log.debug('No privacy consent yet; keeping the call until consent is given.');
    return new Promise<T>((resolve, reject) => {
      this.deferred.push({ run: () => run().then(resolve, reject), drop: reject });
      if (this.deferred.length > MAX_DEFERRED_CALLS) {
        this.deferred.shift()!.drop(new PusheeError('request_failed', 'Call dropped: too many calls waiting for privacy consent.'));
      }
    });
  }

  private async setExtensionSendingBlocked(blocked: boolean): Promise<void> {
    if (this.platform() !== 'ios' || this.native.setExtensionSendingBlocked === undefined) return;
    try {
      await this.native.setExtensionSendingBlocked(blocked);
    } catch {
      // No App Group configured: the extension has no credentials either.
    }
  }

  private requireInit(): Promise<void> {
    if (this.initPromise === null) {
      return Promise.reject(new PusheeError('not_initialized', 'Call Pushee.init({ appKey }) first.'));
    }
    return this.initPromise;
  }

  // ---------------------------------------------------------------------------------------------
  // Native callbacks
  // ---------------------------------------------------------------------------------------------

  private onToken(token: string): void {
    if (token === '' || token === this.token) return;
    this.token = token;
    this.log.debug('The platform delivered a new push token; registering.');
    this.requestRegistration();
  }

  private updateEnabled(value: boolean): void {
    if (value === this.enabled) return;
    this.enabled = value;
    if (this.credentials !== null) this.requestRegistration();
  }

  private async onForeground(): Promise<void> {
    try {
      // Rule 13: re-check on every foreground and register again when the value changed.
      this.updateEnabled(notificationsEnabled(await this.native.getPermissionStatus()));
    } catch {
      // ignore
    }
    if (this.subscriberId !== null) this.refreshUnreadCount();
    // Back in the foreground is a good moment to retry, except while a 429's Retry-After runs.
    if (this.retryTimer !== null && this.now() >= this.retryNotBefore) {
      this.clearTimer(this.retryTimer);
      this.retryTimer = null;
      void this.pump();
    }
  }

  private platform(): 'ios' | 'android' {
    return this.device?.platform ?? 'ios';
  }

  private requireIos(): void {
    if (this.platform() !== 'ios') {
      throw new PusheeError('unsupported_platform', 'Live Activities are only available on iOS.');
    }
  }

  /** A Live Activity call the native observer asked for: failures are logged, never thrown. */
  private fromNative(what: string, call: () => Promise<void>): void {
    call().catch((e: unknown) => {
      this.log.warn(`Ignoring a ${what} from ActivityKit: ${e instanceof PusheeError ? e.code : 'error'}.`);
    });
  }

  private onNativeReceived(e: NativeNotificationEvent): void {
    const notification = parsePayload(this.platform(), e.payload ?? {}, e.title ?? null, e.body ?? null);
    if (notification.notificationId !== null && this.initPromise !== null && this.allowed()) {
      void this.enqueueEvent(notification.notificationId, 'received', null).catch(() => undefined);
    }
    // A Pushee push may have put a message into the inbox.
    if (notification.notificationId !== null && this.subscriberId !== null) this.refreshUnreadCount();
    if (this.receivedListeners.size === 0) {
      this.undeliveredReceived = [...this.undeliveredReceived, notification].slice(-MAX_UNDELIVERED);
    }
    this.receivedListeners.forEach((l) => this.safeCall(l, notification));
  }

  private onNativeOpened(e: NativeNotificationEvent): void {
    const notification = parsePayload(this.platform(), e.payload ?? {}, e.title ?? null, e.body ?? null);
    const actionId = typeof e.actionId === 'string' && e.actionId !== '' ? e.actionId : null;
    if (notification.notificationId !== null) this.rememberOpen(notification.notificationId);
    if (notification.notificationId !== null && this.initPromise !== null && this.allowed()) {
      // Sequence step 4: `clicked` when the user taps the push, with `action` for a button.
      // `clicked` implies `opened` and `received` on the server.
      void this.enqueueEvent(notification.notificationId, 'clicked', actionId).catch(() => undefined);
    }
    const event = { notification, actionId };
    if (this.openedListeners.size === 0) {
      this.undeliveredOpened = [...this.undeliveredOpened, event].slice(-MAX_UNDELIVERED);
    }
    this.openedListeners.forEach((l) => this.safeCall(l, event));
    if (actionId === null) this.openLaunchUrl(notification, e.payload ?? {});
  }

  /** A tap on the notification itself opens its launch URL, unless `openLaunchUrl: false`. */
  private openLaunchUrl(notification: PusheeNotification, payload: Record<string, unknown>): void {
    if (this.options.openLaunchUrl === false || this.openUrl === null) return;
    const url = notification.launchUrl;
    if (url === null) {
      if (rawLaunchUrl(this.platform(), payload) !== null) this.log.warn('Not opening the launch URL of a notification: it is not a safe URL.');
      return;
    }
    this.openUrl(url).catch(() => {
      this.log.warn('Could not open the launch URL of a notification (no app handles it).');
    });
  }

  /** Remembers an open/click for custom event attribution (also across launches). */
  private rememberOpen(notificationId: string): void {
    if (notificationId === '' || notificationId.length > 64) return;
    this.lastOpened = { id: notificationId, at: this.now() };
    this.store.set(KEYS.lastOpened, JSON.stringify(this.lastOpened)).catch(() => {
      this.log.debug('Could not persist the last opened notification; attribution lasts until the app is killed.');
    });
  }

  /** The notification to attribute a custom event to: the last one opened, within 24 hours. */
  private attributedNotification(): string | null {
    if (this.lastOpened === null) return null;
    const age = this.now() - this.lastOpened.at;
    return age >= 0 && age <= ATTRIBUTION_WINDOW_MS ? this.lastOpened.id : null;
  }

  private safeCall<T>(listener: Listener<T>, value: T): void {
    try {
      listener(value);
    } catch {
      this.log.error('A notification listener threw an error.');
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Queue
  // ---------------------------------------------------------------------------------------------

  private enqueueIdentity(externalId: string | null, identityHash: string | null): Promise<IdentityResult> {
    return new Promise((resolve, reject) => {
      this.queue.push({ kind: 'identity', externalId, identityHash, hashRefreshed: false, resolve, reject, reauthed: false });
      void this.pump();
    });
  }

  private enqueueEvent(notification: string, type: PusheeEventType, action: string | null): Promise<void> {
    return this.enqueue({ kind: 'event', notification, type, action });
  }

  private enqueue(
    event:
      | { kind: 'event'; notification: string; type: PusheeEventType; action: string | null }
      | { kind: 'inapp_event'; message: string; type: InAppEventType; buttonId: string | null },
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const events = this.queue.filter((op) => op.kind === 'event' || op.kind === 'inapp_event');
      if (events.length >= MAX_QUEUED_EVENTS) {
        const oldest = events[0];
        this.queue.splice(this.queue.indexOf(oldest), 1);
        oldest.reject(new PusheeError('request_failed', 'Event dropped: too many queued events.'));
      }
      this.queue.push({ ...event, createdAt: this.now(), resolve, reject, reauthed: false } as Op);
      void this.pump();
    });
  }

  private enqueueCustom(event: CustomEventBody): Promise<void> {
    return new Promise((resolve, reject) => {
      const custom = this.queue.filter((op): op is CustomOp => op.kind === 'custom');
      if (custom.length >= MAX_QUEUED_CUSTOM_EVENTS) {
        const oldest = custom[0];
        this.queue.splice(this.queue.indexOf(oldest), 1);
        this.log.warn(`More than ${MAX_QUEUED_CUSTOM_EVENTS} custom events are waiting; the oldest was dropped.`);
        oldest.reject(new PusheeError('request_failed', 'Event dropped: too many queued events.'));
      }
      this.queue.push({ kind: 'custom', event, createdAt: this.now(), resolve, reject, reauthed: false });
      void this.pump();
    });
  }

  /** Only the latest change per activity id / activity type is sent; a queued older one is superseded. */
  private enqueueLiveActivity(
    op: Omit<Extract<Op, { kind: 'liveActivity' }>, keyof Pending<void>> | Omit<Extract<Op, { kind: 'pushToStart' }>, keyof Pending<void>>,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      for (let i = this.queue.length - 1; i >= 0; i--) {
        const queued = this.queue[i];
        if (queued === this.inFlight) continue;
        const same =
          (queued.kind === 'liveActivity' && op.kind === 'liveActivity' && queued.activityId === op.activityId) ||
          (queued.kind === 'pushToStart' && op.kind === 'pushToStart' && queued.activityType === op.activityType);
        if (same) {
          this.queue.splice(i, 1);
          (queued as Pending<void>).resolve();
        }
      }
      this.queue.push({ ...op, resolve, reject, reauthed: false } as Op);
      void this.pump();
    });
  }

  private async persistIdentity(externalId: string | null, hash: string | null): Promise<void> {
    this.externalId = externalId;
    this.identityHash = hash;
    try {
      if (externalId === null) await this.store.delete(KEYS.externalId);
      else await this.store.set(KEYS.externalId, externalId);
      if (hash === null) await this.store.delete(KEYS.identityHash);
      else await this.store.set(KEYS.identityHash, hash);
      await this.store.set(KEYS.identitySynced, '0');
    } catch {
      this.log.warn('Could not persist the identity; it is sent now but not retried after a restart.');
    }
  }

  private requestRegistration(): void {
    if (this.credentials === null || !this.allowed()) return;
    if (this.blockedUntil > this.now()) {
      this.log.debug('Registration is paused after a subscriber_limit_reached answer.');
      this.failRegistrationIfUnregistered(new PusheeError('subscriber_limit_reached', 'The organization\'s plan admits no more devices.', 402));
      return;
    }
    this.registerRequested = true;
    this.registrationError = null;
    void this.pump();
  }

  private pump(): Promise<void> {
    if (this.pumping !== null) {
      this.pumpAgain = true;
      return this.pumping;
    }
    // `pumping` is cleared in the same microtask as the last `pumpAgain` check, so a wake-up can
    // never be lost between them. The first `await` always runs before the assignment below.
    this.pumping = (async () => {
      try {
        do {
          this.pumpAgain = false;
          await this.drain();
        } while (this.pumpAgain);
      } finally {
        this.pumping = null;
      }
    })();
    return this.pumping;
  }

  private async drain(): Promise<void> {
    for (;;) {
      if (!this.allowed()) return;
      if (this.credentials === null) {
        if (this.registrationError !== null) this.rejectAll(this.registrationError);
        return;
      }
      if (this.retryTimer !== null) return;

      if (this.registerRequested && this.token !== null) {
        if (!(await this.registerOnce())) return;
        continue;
      }

      const op = this.queue[0];
      if (op === undefined) return;

      if (this.subscriberId === null) {
        if (this.registrationError !== null) {
          this.rejectAll(this.registrationError);
          continue;
        }
        return; // waiting for a token or a registration retry
      }

      if ((op.kind === 'event' || op.kind === 'inapp_event') && this.now() - op.createdAt > EVENT_TTL_MS) {
        this.queue.shift();
        op.reject(new PusheeError('request_failed', 'Event dropped: it waited longer than an hour.'));
        continue;
      }

      if (op.kind === 'custom') {
        if (!(await this.sendCustomBatch(this.subscriberId, this.credentials))) return;
        continue;
      }

      this.inFlight = op;
      let outcome: ApiOutcome;
      try {
        outcome = await this.call(this.requestFor(op, this.subscriberId, this.credentials));
      } finally {
        this.inFlight = null;
      }
      if (outcome.kind === 'retry') {
        this.scheduleRetry(outcome.retryAfterSeconds);
        return;
      }
      this.attempt = 0;
      await this.settle(op, outcome);
    }
  }

  /**
   * Sends the custom events at the head of the queue as one batch (at most 50, in order).
   * Returns false when a retry was scheduled (the loop must stop).
   */
  private async sendCustomBatch(subscriberId: string, credentials: DeviceCredentials): Promise<boolean> {
    const batch: CustomOp[] = [];
    for (let i = 0; i < this.queue.length && batch.length < MAX_EVENTS_PER_REQUEST; ) {
      const op = this.queue[i];
      if (op.kind !== 'custom') break;
      if (this.now() - op.createdAt > CUSTOM_EVENT_TTL_MS) {
        this.queue.splice(i, 1);
        this.log.debug('A custom event waited longer than 24 hours and was dropped.');
        op.reject(new PusheeError('request_failed', 'Event dropped: it waited longer than 24 hours.'));
        continue;
      }
      batch.push(op);
      i += 1;
    }
    if (batch.length === 0) return true;

    const outcome = await this.call({
      method: 'POST',
      path: `/api/v1/sdk/devices/${encodeURIComponent(subscriberId)}/events`,
      body: { events: batch.map((op) => op.event) },
      deviceSecret: credentials.deviceSecret,
    });
    if (outcome.kind === 'retry') {
      this.scheduleRetry(outcome.retryAfterSeconds);
      return false;
    }
    this.attempt = 0;

    if (outcome.kind === 'unauthenticated' && this.token !== null && batch.some((op) => !op.reauthed)) {
      // Same as the other device routes: register again, then retry the batch once.
      batch.forEach((op) => (op.reauthed = true));
      this.log.warn('The server answered 401 to a custom events call; registering again and retrying once.');
      this.registerRequested = true;
      return true;
    }

    batch.forEach((op) => this.queue.splice(this.queue.indexOf(op), 1));
    if (outcome.kind === 'ok') {
      batch.forEach((op) => op.resolve());
      return true;
    }

    let error: PusheeError;
    if (outcome.kind === 'unauthenticated') {
      this.log.error(`The server answered 401 to a custom events call again; ${batch.length} event(s) dropped.`);
      error = new PusheeError('unauthenticated', 'Unauthenticated.', 401);
    } else {
      // 422 rejects the whole batch and stores nothing; retrying the same batch cannot help.
      const status = outcome.kind === 'fail' ? outcome.status : 402;
      const fields = outcome.kind === 'fail' ? outcome.fields : [];
      const list = fields.length > 0 ? ` (fields: ${fields.join(', ')})` : '';
      this.log.error(`The server rejected a batch of ${batch.length} custom event(s) with ${status}${list}; it is dropped, not retried.`);
      error = new PusheeError('request_failed', `Request failed with ${status}.`, status, fields);
    }
    batch.forEach((op) => op.reject(error));
    return true;
  }

  private requestFor(op: Exclude<Op, CustomOp>, subscriberId: string, credentials: DeviceCredentials): ApiRequest {
    const id = encodeURIComponent(subscriberId);
    switch (op.kind) {
      case 'identity': {
        const body: Record<string, unknown> = { external_id: op.externalId };
        if (op.identityHash !== null) body.identity_hash = op.identityHash.toLowerCase();
        return { method: 'PUT', path: `/api/v1/sdk/devices/${id}/identity`, body, deviceSecret: credentials.deviceSecret };
      }
      case 'tags':
        return { method: 'PUT', path: `/api/v1/sdk/devices/${id}/tags`, body: { tags: op.tags }, deviceSecret: credentials.deviceSecret };
      case 'event': {
        const body: Record<string, unknown> = { subscriber: subscriberId, notification: op.notification, type: op.type };
        if (op.action !== null) body.action = op.action;
        return { method: 'POST', path: '/api/v1/sdk/events', body, deviceSecret: credentials.deviceSecret };
      }
      case 'liveActivity': {
        const path = `/api/v1/sdk/devices/${id}/live-activities/${encodeURIComponent(op.activityId)}`;
        return op.token === null
          ? { method: 'DELETE', path, deviceSecret: credentials.deviceSecret }
          : { method: 'PUT', path, body: { activity_type: op.activityType, token: op.token }, deviceSecret: credentials.deviceSecret };
      }
      case 'pushToStart': {
        const path = `/api/v1/sdk/devices/${id}/live-activity-types/${encodeURIComponent(op.activityType)}/push-to-start`;
        return op.token === null
          ? { method: 'DELETE', path, deviceSecret: credentials.deviceSecret }
          : { method: 'PUT', path, body: { token: op.token }, deviceSecret: credentials.deviceSecret };
      }
      case 'inapp_event': {
        const body: Record<string, unknown> = { type: op.type };
        if (op.buttonId !== null) body.button_id = op.buttonId;
        return { method: 'POST', path: `/api/v1/sdk/devices/${id}/in-app-messages/${encodeURIComponent(op.message)}/events`, body, deviceSecret: credentials.deviceSecret };
      }
    }
  }

  private async settle(op: Op, outcome: Exclude<ApiOutcome, { kind: 'retry' }>): Promise<void> {
    if (outcome.kind === 'unauthenticated') {
      if (!op.reauthed && this.token !== null) {
        // Deactivated device or a secret mismatch: register again (same token, same secret),
        // then retry this call once. A second 401 is final.
        op.reauthed = true;
        this.log.warn(`The server answered 401 to a ${op.kind} call; registering again and retrying once.`);
        this.registerRequested = true;
        return;
      }
      this.queue.shift();
      this.log.error(`The server answered 401 to a ${op.kind} call again; giving up on it.`);
      op.reject(new PusheeError('unauthenticated', 'Unauthenticated.', 401));
      return;
    }

    if (outcome.kind === 'ok') {
      this.queue.shift();
      if (op.kind === 'identity') {
        const body = (outcome.body ?? {}) as { id?: unknown; external_id?: unknown; identity_verified?: unknown };
        await this.markIdentitySynced(op);
        op.resolve({
          id: typeof body.id === 'string' ? body.id : this.subscriberId ?? '',
          externalId: typeof body.external_id === 'string' ? body.external_id : null,
          identityVerified: body.identity_verified === true,
        });
      } else if (op.kind === 'tags') {
        const body = (outcome.body ?? {}) as { tags?: Record<string, string>; rejected_tags?: unknown };
        // A value that does not fit the type the project declared for its key is left out, not
        // refused; the server lists the keys. Log the keys only, never the values.
        const rejected = Array.isArray(body.rejected_tags) ? body.rejected_tags.filter((k): k is string => typeof k === 'string') : [];
        if (rejected.length > 0) {
          this.log.warn(`Tags left out because the value does not fit the type the project declared: ${rejected.join(', ')}.`);
        }
        op.resolve(body.tags ?? {});
      } else {
        op.resolve();
      }
      return;
    }

    if (outcome.kind === 'fail' && op.kind === 'identity' && outcome.status === 422 && outcome.fields.includes('identity_hash')) {
      // Contract: a 422 on identity_hash means "ask your server for a fresh hash" (secret rotated),
      // not "retry the same request".
      const provider = this.options.identityHashProvider;
      if (!op.hashRefreshed && provider !== undefined && op.externalId !== null) {
        op.hashRefreshed = true;
        const fresh = await this.fetchHash(op.externalId);
        if (fresh !== null && fresh !== op.identityHash) {
          op.identityHash = fresh;
          if (this.externalId === op.externalId) await this.persistIdentity(op.externalId, fresh);
          return; // retried by the loop
        }
      }
      this.log.error('The server rejected the identity hash (422). Your backend must hand out a hash of the CURRENT identity secret.');
    } else if (outcome.kind === 'fail') {
      const fields = outcome.fields.length > 0 ? ` (fields: ${outcome.fields.join(', ')})` : '';
      this.log.error(`The server rejected a ${op.kind} call with ${outcome.status}${fields}; it is not retried.`);
    }
    this.queue.shift();
    if (op.kind === 'identity') await this.markIdentitySynced(op);
    const status = outcome.kind === 'fail' ? outcome.status : 402;
    const fields = outcome.kind === 'fail' ? outcome.fields : [];
    op.reject(new PusheeError('request_failed', `Request failed with ${status}.`, status, fields));
  }

  private async markIdentitySynced(op: Extract<Op, { kind: 'identity' }>): Promise<void> {
    // Only when no newer login/logout is waiting behind it.
    if (this.queue.some((o) => o.kind === 'identity')) return;
    if (op.externalId !== this.externalId) return;
    try {
      await this.store.set(KEYS.identitySynced, '1');
    } catch {
      // next launch sends it again, which is harmless
    }
  }

  private async fetchHash(externalId: string): Promise<string | null> {
    const provider = this.options.identityHashProvider;
    if (provider === undefined) return null;
    try {
      const hash = await provider(externalId);
      return typeof hash === 'string' && /^[0-9a-fA-F]{64}$/.test(hash) ? hash : null;
    } catch {
      this.log.warn('identityHashProvider threw; continuing without a fresh hash.');
      return null;
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Inbox requests
  // ---------------------------------------------------------------------------------------------

  private async inboxMark(id: string, read: boolean): Promise<PusheeInboxMessage> {
    const action = read ? 'read' : 'unread';
    const outcome = await this.inboxRequest('POST', `/${encodeURIComponent(checkMessageId(id))}/${action}`);
    const message = outcome.kind === 'ok' ? parseInboxMessage(outcome.body) : null;
    if (message === null) throw this.inboxFailure(action, outcome);
    this.refreshUnreadCount();
    return message;
  }

  /**
   * One inbox call under `/api/v1/sdk/devices/{id}/inbox`, with the device's retry rules: network
   * errors, 5xx and 429 are retried with backoff (at most INBOX_MAX_ATTEMPTS in total, honouring
   * `Retry-After`); a 401 registers again once and repeats the call; other answers are returned.
   */
  private async inboxRequest(method: ApiRequest['method'], suffix: string): Promise<Extract<ApiOutcome, { kind: 'ok' | 'fail' }>> {
    await this.requireInit();
    let reauthed = false;
    let attempt = 0;
    for (;;) {
      const subscriberId = await this.registeredSubscriber();
      const outcome = await this.call({
        method,
        path: `/api/v1/sdk/devices/${encodeURIComponent(subscriberId)}/inbox${suffix}`,
        deviceSecret: this.credentials!.deviceSecret,
      });
      switch (outcome.kind) {
        case 'ok':
        case 'fail':
          return outcome;
        case 'retry': {
          attempt += 1;
          const wait = (outcome.retryAfterSeconds ?? 0) * 1000;
          if (attempt >= INBOX_MAX_ATTEMPTS || wait > INBOX_MAX_RETRY_AFTER_MS) {
            const what = outcome.status === null ? 'a network error' : String(outcome.status);
            this.log.warn(`An inbox call failed temporarily (${what}) after ${attempt} attempt(s); giving up for now.`);
            throw new PusheeError('request_failed', outcome.status === null ? 'Network error.' : `Request failed with ${outcome.status}.`, outcome.status);
          }
          await this.sleep(wait + backoffDelay(attempt - 1, this.random));
          continue;
        }
        case 'unauthenticated':
          if (!reauthed && this.token !== null) {
            // Same as the other device routes: register again (same token and secret), retry once.
            reauthed = true;
            this.log.warn('The server answered 401 to an inbox call; registering again and retrying once.');
            this.registerRequested = true;
            await this.pump();
            continue;
          }
          this.log.error('The server answered 401 to an inbox call again; giving up on it.');
          throw new PusheeError('unauthenticated', 'Unauthenticated.', 401);
        case 'limit':
          throw new PusheeError('request_failed', 'Request failed with 402.', 402);
      }
    }
  }

  /** The subscriber id; right after launch waits (bounded) for the first registration. */
  private registeredSubscriber(): Promise<string> {
    if (this.subscriberId !== null) return Promise.resolve(this.subscriberId);
    if (this.registrationError !== null) return Promise.reject(this.registrationError);
    if (this.credentials === null) return Promise.reject(new PusheeError('not_registered', 'The device is not registered.'));
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timer: this.setTimer(() => {
          this.registrationWaiters.delete(waiter);
          reject(new PusheeError('not_registered', 'The device is not registered yet (no push token or no network).'));
        }, INBOX_REGISTRATION_WAIT_MS),
      };
      this.registrationWaiters.add(waiter);
    });
  }

  /** The error for an inbox answer that was not the expected one; logs status and field names only. */
  private inboxFailure(what: string, outcome: Extract<ApiOutcome, { kind: 'ok' | 'fail' }>): PusheeError {
    if (outcome.kind === 'ok') {
      this.log.error(`The inbox ${what} call answered ${outcome.status} with an unexpected body.`);
      return new PusheeError('request_failed', 'Unexpected inbox response.', outcome.status);
    }
    const fields = outcome.fields.length > 0 ? ` (fields: ${outcome.fields.join(', ')})` : '';
    // A 404 for a message id is expected (deleted on another device, expired); not worth a warning.
    if (outcome.status === 404) this.log.debug(`The inbox ${what} call answered 404: the message is gone.`);
    else this.log.error(`The server rejected an inbox ${what} call with ${outcome.status}${fields}; it is not retried.`);
    return new PusheeError('request_failed', `Request failed with ${outcome.status}.`, outcome.status, outcome.fields);
  }

  private setUnread(count: number): void {
    if (count === this.inboxUnread) return;
    this.inboxUnread = count;
    this.unreadListeners.forEach((l) => this.safeCall(l, count));
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => this.setTimer(resolve, ms));
  }

  private call(request: ApiRequest): Promise<ApiOutcome> {
    return send(this.fetchFn, this.options.appKey, request);
  }

  private scheduleRetry(retryAfterSeconds: number | null): void {
    const wait = (retryAfterSeconds ?? 0) * 1000;
    const delay = wait + backoffDelay(this.attempt, this.random);
    this.attempt += 1;
    this.retryNotBefore = this.now() + wait;
    this.log.debug(`Request failed temporarily; retrying in ${Math.round(delay / 1000)} s.`);
    this.retryTimer = this.setTimer(() => {
      this.retryTimer = null;
      void this.pump();
    }, delay);
  }

  private rejectAll(error: PusheeError): void {
    const ops = this.queue.splice(0, this.queue.length);
    ops.forEach((op) => op.reject(error));
  }

  private failRegistrationIfUnregistered(error: PusheeError): void {
    this.registerRequested = false;
    if (this.subscriberId === null) {
      this.registrationError = error;
      this.settleRegistrationWaiters(null, error);
      void this.pump();
    }
  }

  private settleRegistrationWaiters(subscriberId: string | null, error: PusheeError | null): void {
    const waiters = [...this.registrationWaiters];
    this.registrationWaiters.clear();
    waiters.forEach((w) => {
      this.clearTimer(w.timer);
      if (subscriberId !== null) w.resolve(subscriberId);
      else w.reject(error ?? new PusheeError('not_registered', 'The device is not registered yet.'));
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Registration
  // ---------------------------------------------------------------------------------------------

  /** One registration attempt. Returns false when a retry was scheduled (the loop must stop). */
  private async registerOnce(): Promise<boolean> {
    const credentials = this.credentials!;
    const device = this.device!;
    const token = this.token!;
    this.registerRequested = false;
    const body = buildRegistrationBody({ credentials, device, appIdentifier: this.appIdentifier, token, notificationsEnabled: this.enabled });
    const outcome = await this.call({ method: 'POST', path: '/api/v1/sdk/devices', body });

    switch (outcome.kind) {
      case 'retry':
        this.registerRequested = true;
        this.scheduleRetry(outcome.retryAfterSeconds);
        return false;

      case 'ok': {
        this.attempt = 0;
        const parsed = parseRegistrationResponse(outcome.body);
        if (parsed === null) {
          this.log.error('Registration answered without a subscriber id.');
          this.failRegistrationIfUnregistered(new PusheeError('request_failed', 'Unexpected registration response.', outcome.status));
          return true;
        }
        if (parsed.id !== this.subscriberId) {
          this.subscriberId = parsed.id;
          try {
            await this.store.set(KEYS.subscriberId, parsed.id);
          } catch {
            this.log.warn('Could not persist the subscriber id; it is re-learned at the next launch.');
          }
        }
        if (this.blockedUntil !== 0) {
          this.blockedUntil = 0;
          await this.store.delete(KEYS.blockedUntil).catch(() => undefined);
        }
        this.settleRegistrationWaiters(parsed.id, null);
        await this.shareWithExtension(parsed.id, credentials);
        await this.refreshIdentityIfNeeded(parsed.identity);
        this.registeredListeners.forEach((l) => {
          try {
            l();
          } catch {
            // a listener's problem, not the registration's
          }
        });
        return true;
      }

      case 'limit': {
        this.blockedUntil = this.now() + LIMIT_BACKOFF_MS;
        await this.store.set(KEYS.blockedUntil, String(this.blockedUntil)).catch(() => undefined);
        if (!this.limitLogged) {
          this.limitLogged = true;
          this.log.error(`Registration refused with 402, code ${outcome.code}: the organization's plan admits no more devices. Not retried for an hour. (Developer message; do not show it to users.)`);
        }
        this.failRegistrationIfUnregistered(new PusheeError('subscriber_limit_reached', 'The organization\'s plan admits no more devices.', 402));
        return true;
      }

      case 'unauthenticated': {
        if (device.platform === 'android' && !this.tokenRecoveryTried) {
          // The server knows this token with another secret. A new secret never helps; a new
          // token does (contract, Recovering from 401). Once per launch.
          this.tokenRecoveryTried = true;
          this.log.warn('Registration answered 401: the server knows this FCM token with another device secret. Requesting a new FCM token.');
          try {
            await this.native.deletePushToken();
            const fresh = await this.native.getPushToken();
            if (fresh !== null && fresh !== '' && fresh !== token) {
              this.token = fresh;
              this.registerRequested = true;
              return true;
            }
          } catch {
            // fall through
          }
        }
        this.log.error(
          device.platform === 'ios'
            ? 'Registration answered 401: the server knows this APNs token with another device secret (the stored secret was lost or the token was registered elsewhere first). iOS cannot force a new APNs token; this device stays unregistered until the OS rotates its token. Deleting the subscriber in the dashboard frees the token.'
            : 'Registration answered 401 and a new FCM token did not help. Check the app key; deleting the subscriber in the dashboard frees the token.',
        );
        this.failRegistrationIfUnregistered(new PusheeError('unauthenticated', 'Unauthenticated.', 401));
        return true;
      }

      case 'fail': {
        const fields = outcome.fields.length > 0 ? ` (fields: ${outcome.fields.join(', ')})` : '';
        const hint = outcome.status === 404 ? ' No app with this platform and identifier exists in the project.' : '';
        this.log.error(`Registration failed with ${outcome.status}${fields}; it is not retried.${hint}`);
        this.failRegistrationIfUnregistered(new PusheeError('request_failed', `Registration failed with ${outcome.status}.`, outcome.status, outcome.fields));
        return true;
      }
    }
  }

  private async shareWithExtension(subscriberId: string, credentials: DeviceCredentials): Promise<void> {
    if (this.platform() !== 'ios' || this.sharedSubscriberId === subscriberId) return;
    try {
      await this.native.setExtensionCredentials({
        appKey: this.options.appKey,
        subscriberId,
        deviceSecret: credentials.deviceSecret,
      });
      this.sharedSubscriberId = subscriberId;
    } catch {
      this.log.warn('Could not share credentials with the Notification Service Extension; it will not report received events.');
    }
  }

  /** Registration answered `identity.verified: false`: identify again, once per launch. */
  private async refreshIdentityIfNeeded(identity: { required: boolean; verified: boolean }): Promise<void> {
    if (identity.verified || this.identityRefreshDone || this.externalId === null) return;
    if (this.queue.some((op) => op.kind === 'identity')) return; // a login/logout is already on its way
    this.identityRefreshDone = true;
    const usesVerification = this.options.identityHashProvider !== undefined || this.identityHash !== null;
    if (!identity.required && !usesVerification) return;
    const hash = (await this.fetchHash(this.externalId)) ?? this.identityHash;
    if (hash === null) {
      this.log.warn('The project requires identity verification but no identity hash is available. Pass identityHashProvider to init() or an identityHash to login().');
      return;
    }
    if (hash !== this.identityHash) await this.persistIdentity(this.externalId, hash);
    this.queue.unshift({
      kind: 'identity',
      externalId: this.externalId,
      identityHash: hash,
      // The hash was just fetched: a 422 is final for this launch ("once per launch, not in a loop").
      hashRefreshed: true,
      resolve: () => undefined,
      reject: () => undefined,
      reauthed: false,
    });
  }
}

function parseLastOpened(raw: string | null): { id: string; at: number } | null {
  if (raw === null) return null;
  try {
    const v = JSON.parse(raw) as { id?: unknown; at?: unknown };
    return typeof v.id === 'string' && v.id !== '' && typeof v.at === 'number' && Number.isFinite(v.at) ? { id: v.id, at: v.at } : null;
  } catch {
    return null;
  }
}
