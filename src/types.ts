/** Log levels, from most to least verbose. `silent` turns the SDK's logging off. */
export type PusheeLogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

export interface PusheeInitOptions {
  /** The project's public app key (`pk_...`). Public by design: it ships in every build. */
  appKey: string;
  /** Override the iOS bundle id / Android application id. Defaults to the running app's. */
  appIdentifier?: string;
  /**
   * Fetches a fresh identity hash for `externalId` from YOUR backend (never compute it in the app).
   * Called when registration answers `identity.verified: false` for the signed-in user, and once
   * after the server rejected a stored hash (identity secret rotated). Return `null` if unavailable.
   */
  identityHashProvider?: (externalId: string) => Promise<string | null>;
  /** Ask for notification permission during `init`. Default `false`: call `requestPermission()` yourself. */
  requestPermissionOnInit?: boolean;
  /** Default `warn`. Secrets, tokens and the app key are never logged at any level. */
  logLevel?: PusheeLogLevel;
  /**
   * Privacy consent mode (e.g. GDPR). When `true`, the SDK sends nothing (no registration, no events,
   * no identity or tag calls) and stores nothing it would send until `setConsentGiven(true)` is called,
   * now or on an earlier launch. `login`, `logout`, `setTags` and `removeTags` made before are kept in
   * memory and replayed. Default `false`.
   */
  consentRequired?: boolean;
  /**
   * Open a push's launch URL (`url` option) when the user taps the notification itself (not an
   * action button): `http(s)` in the browser or the app's universal/app link handler, any other
   * scheme as a deep link, both through React Native's `Linking.openURL`. Unsafe URLs
   * (`javascript:`, `data:`, `file:`, unparsable) are never opened. Default `true`; set `false` to
   * handle `notification.launchUrl` in your opened listener yourself.
   */
  openLaunchUrl?: boolean;
}

export interface PusheeAction {
  id: string;
  title: string;
}

/** A Pushee push, normalised from the iOS `userInfo` or the Android FCM `data` map. */
export interface PusheeNotification {
  /** The Pushee notification id (`pushee.id` / `pushee_id`); `null` for pushes not sent by Pushee. */
  notificationId: string | null;
  title: string | null;
  body: string | null;
  imageUrl: string | null;
  /** The customer's `data` keys, as strings. */
  data: Record<string, string>;
  actions: PusheeAction[];
  /** The push's launch URL (`pushee.url` / `pushee_url`) when present and safe to open, else `null`. */
  launchUrl: string | null;
  /**
   * `true` for a silent (data-only / background) push: nothing was shown, only its data reached
   * the app (received listeners).
   */
  silent: boolean;
}

export interface PusheeNotificationOpenedEvent {
  notification: PusheeNotification;
  /** The id of the tapped action button, or `null` when the notification itself was tapped. */
  actionId: string | null;
}

export type PusheeEventType = 'received' | 'opened' | 'clicked';

export type TagValue = string | number | boolean | null;

/** A custom event property value. Nested objects and arrays are not allowed. */
export type EventPropertyValue = string | number | boolean | null;

export interface IdentityResult {
  id: string;
  externalId: string | null;
  identityVerified: boolean;
}

export interface Subscription {
  remove(): void;
}

/**
 * One Message Center (inbox) message, as rendered for this recipient (language variant and merge
 * tags). Contract: docs/sdk-contract.md, "Message Center (inbox)".
 */
export interface PusheeInboxMessage {
  /** The inbox message id (pass it to `markRead`, `markUnread`, `delete`). */
  id: string;
  /** The Pushee notification id, the same as `PusheeNotification.notificationId` of its push. */
  notificationId: string;
  title: string;
  body: string | null;
  /** An `https` URL, or `null`. */
  imageUrl: string | null;
  /** The notification's `data` (for example `deep_link`), or `null`. */
  data: Record<string, unknown> | null;
  read: boolean;
  /** When it was first read (ISO 8601, UTC), or `null` while unread. */
  readAt: string | null;
  /** When it was put into the inbox (ISO 8601, UTC). */
  createdAt: string;
}

export interface PusheeInboxListOptions {
  /** 1 to 50, default 20. */
  limit?: number;
  /** `nextCursor` of the previous page; omit for the first (newest) page. */
  cursor?: string | null;
  /** Only unread messages. */
  unreadOnly?: boolean;
}

export interface PusheeInboxPage {
  /** Newest first. */
  messages: PusheeInboxMessage[];
  /** Pass it as `cursor` for the next (older) page; `null` on the last page. */
  nextCursor: string | null;
  /** Unread messages in the whole inbox (not just this page). */
  unreadCount: number;
}
