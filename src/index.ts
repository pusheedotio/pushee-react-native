import type { InAppClickEvent, InAppTriggerValue } from './inAppMessages/types';
import { inAppController, inbox, instance } from './instance';
import type {
  EventPropertyValue,
  IdentityResult,
  PusheeEventType,
  PusheeInitOptions,
  PusheeNotification,
  PusheeNotificationOpenedEvent,
  Subscription,
  TagValue,
} from './types';

export { PusheeError } from './errors';
export type { PusheeErrorCode } from './errors';
export { SDK_VERSION } from './version';
export { DEFAULT_LIVE_ACTIVITY_TYPE } from './liveActivities';
export { useInbox, useInboxUnreadCount } from './hooks';
export type { UseInboxResult } from './hooks';
export { InboxStore } from './inbox-store';
export type { InboxApi, InboxState, InboxStatus, InboxStoreOptions } from './inbox-store';
export { formatRelativeTime } from './inbox';
export { PusheeInbox } from './PusheeInbox';
export type { PusheeInboxItemInfo, PusheeInboxLabels, PusheeInboxProps } from './PusheeInbox';
export type {
  EventPropertyValue,
  IdentityResult,
  PusheeAction,
  PusheeEventType,
  PusheeInboxListOptions,
  PusheeInboxMessage,
  PusheeInboxPage,
  PusheeInitOptions,
  PusheeLogLevel,
  PusheeNotification,
  PusheeNotificationOpenedEvent,
  Subscription,
  TagValue,
} from './types';

export { PusheeInAppMessageHost } from './inAppMessages/host';
export type { PusheeInAppMessageHostProps } from './inAppMessages/host';
export type { InAppAction, InAppClickEvent, InAppTriggerValue } from './inAppMessages/types';

/**
 * Tracks a custom event, e.g. `trackEvent('purchase', { sku: 'A-1' }, 9.99)`. Validated locally
 * (an invalid event rejects at once and is never queued), batched, queued until the device is
 * registered, and attributed to a Pushee notification opened in the last 24 hours.
 */
function trackEvent(name: string, properties?: Record<string, EventPropertyValue> | null, value?: number | null): Promise<void>;
/** @deprecated Use `Pushee.trackNotificationEvent(notificationId, type, action)`. */
function trackEvent(notificationId: string, type: PusheeEventType, action?: string | null): Promise<void>;
function trackEvent(name: string, second?: Record<string, EventPropertyValue> | PusheeEventType | null, third?: number | string | null): Promise<void> {
  if (typeof second === 'string') return instance().trackNotificationEvent(name, second, typeof third === 'string' ? third : null);
  return instance().trackEvent(name, second, third as number | null | undefined);
}

/**
 * In-app messages: shown inside the running app by `<PusheeInAppMessageHost />` when their
 * triggers hold. Triggers and events are local only; nothing is sent to the server.
 */
export const inAppMessages = {
  /** Sets a local trigger value (memory only, cleared when the app process ends). */
  addTrigger: (key: string, value: InAppTriggerValue): void => inAppController().addTrigger(key, value),
  removeTrigger: (key: string): void => inAppController().removeTrigger(key),
  clearTriggers: (): void => inAppController().clearTriggers(),
  /** Reports an app event for `event` triggers. */
  triggerEvent: (name: string): void => inAppController().triggerEvent(name),
  /** While paused nothing is shown (evaluations are skipped, not queued). */
  pause: (): void => inAppController().pause(),
  resume: (): void => inAppController().resume(),
  /** Called with the message id, button id and action, before the SDK performs the action. */
  addClickListener: (listener: (event: InAppClickEvent) => void): Subscription => inAppController().addClickListener(listener),
  /** Handle `deep_link` actions yourself (e.g. with your router). Default: `Linking.openURL`. */
  setDeepLinkHandler: (handler: ((url: string) => void) | null): void => inAppController().setDeepLinkHandler(handler),
};

/**
 * The Pushee SDK. Call `Pushee.init({ appKey })` once, as early as possible (outside React
 * components, for example in your root layout module), so a tap that launched the app is reported.
 */
export const Pushee = {
  init: async (options: PusheeInitOptions): Promise<void> => {
    await instance().init(options);
    void inAppController().start();
  },
  /**
   * Records the user's privacy consent (persisted). Only matters with `init({ consentRequired: true })`.
   * `true` registers the device and replays the calls made meanwhile; `false` stops every further
   * request (nothing is deleted on the server; the device secret is kept).
   */
  setConsentGiven: (given: boolean): Promise<void> => instance().setConsentGiven(given),
  /** Whether privacy consent is given (always `true` without `consentRequired`). */
  isConsentGiven: (): boolean => instance().isConsentGiven(),
  /** Asks for notification permission. Resolves `true` when notifications can be shown. */
  requestPermission: (): Promise<boolean> => instance().requestPermission(),
  login: (externalId: string, options?: { identityHash?: string | null }): Promise<IdentityResult> => instance().login(externalId, options),
  logout: (options?: { removeTags?: string[] }): Promise<void> => instance().logout(options),
  setTags: (tags: Record<string, TagValue>): Promise<Record<string, string>> => instance().setTags(tags),
  removeTags: (keys: string[]): Promise<Record<string, string>> => instance().removeTags(keys),
  trackEvent,
  /** Reports `received` / `opened` / `clicked` for a Pushee notification id (the SDK already reports `received` and `clicked`). */
  trackNotificationEvent: (notificationId: string, type: PusheeEventType, action?: string | null): Promise<void> =>
    instance().trackNotificationEvent(notificationId, type, action ?? null),
  /** iOS: registers a running Live Activity's update token (lowercase hex) under `activityId`. Android: rejects with `unsupported_platform`. */
  enterLiveActivity: (activityId: string, activityType: string, token: string): Promise<void> => instance().enterLiveActivity(activityId, activityType, token),
  /** iOS: removes this device's token for an ended Live Activity. */
  exitLiveActivity: (activityId: string): Promise<void> => instance().exitLiveActivity(activityId),
  /** iOS 17.2+: registers the push-to-start token (lowercase hex) of an activity type. */
  setPushToStartToken: (activityType: string, token: string): Promise<void> => instance().setPushToStartToken(activityType, token),
  /** iOS: removes the push-to-start token of an activity type. */
  removePushToStartToken: (activityType: string): Promise<void> => instance().removePushToStartToken(activityType),
  /** iOS 16.1+: registers the tokens of the default `PusheeLiveActivityAttributes` type automatically (push-to-start from iOS 17.2). */
  setupDefaultLiveActivities: (): Promise<void> => instance().setupDefaultLiveActivities(),
  /** iOS: sets the app icon badge and the count `badge_increment` pushes add to (`0` clears it). Android: no-op. */
  setBadgeCount: (count: number): Promise<void> => instance().setBadgeCount(count),
  /** Every push that reaches the running app, including silent ones (`notification.silent`). */
  addNotificationReceivedListener: (listener: (notification: PusheeNotification) => void): Subscription =>
    instance().addNotificationReceivedListener(listener),
  addNotificationOpenedListener: (listener: (event: PusheeNotificationOpenedEvent) => void): Subscription =>
    instance().addNotificationOpenedListener(listener),
  /** The subscriber id once the device is registered, else `null`. Safe to send to YOUR backend. */
  getSubscriberId: (): string | null => instance().getSubscriberId(),
  /**
   * The Message Center (inbox) of this device's owner: `list`, `unreadCount`, `markRead`,
   * `markUnread`, `markAllRead`, `delete`, `addUnreadCountListener`. See also `<PusheeInbox />`,
   * `useInbox()` and `useInboxUnreadCount()`.
   */
  inbox,
  /** Resolves when queued work that can run right now has finished. */
  flush: (): Promise<void> => instance().flush(),
  inAppMessages,
};

export default Pushee;
