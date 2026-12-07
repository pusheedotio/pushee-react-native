import { requireNativeModule } from 'expo-modules-core';

import type { Subscription } from './types';

export type NativePermissionStatus = 'granted' | 'denied' | 'notDetermined' | 'provisional' | 'ephemeral';

export interface NativeDeviceInfo {
  platform: 'ios' | 'android';
  /** Bundle id / application id of the running app. */
  appIdentifier: string;
  /** IANA id, `null` if unknown. */
  timezone: string | null;
  /** BCP-47 style tag, `null` if unknown. */
  language: string | null;
  /** ISO 3166-1 alpha-2, `null` if unknown. */
  country: string | null;
  /** iOS only: from the embedded provisioning profile's `aps-environment`. `null` on Android. */
  apnsEnvironment: 'sandbox' | 'production' | null;
  /** The host app's version: iOS `CFBundleShortVersionString`, Android `versionName`. */
  appVersion?: string | null;
  /** The OS version, e.g. `17.4.1` (iOS) or `14` (Android `Build.VERSION.RELEASE`). */
  osVersion?: string | null;
  /** iOS: the machine identifier (`iPhone15,2`). Android: `Build.MODEL` (`Pixel 8`). */
  deviceModel?: string | null;
}

/**
 * What the native layer reports about a push. `payload` is the raw iOS `userInfo` or the Android
 * FCM `data` map (all strings); `title` / `body` come from the alert / notification block.
 */
export interface NativeNotificationEvent {
  payload: Record<string, unknown>;
  title: string | null;
  body: string | null;
  /** Opened events only: the tapped action id, `null` for the notification itself. */
  actionId: string | null;
}

export interface NativeBufferedEvent extends NativeNotificationEvent {
  kind: 'received' | 'opened';
}

export interface ExtensionCredentials {
  appKey: string;
  subscriberId: string;
  deviceSecret: string;
}

export interface PusheeNativeEvents {
  onPushToken: (event: { token: string }) => void;
  onNotificationReceived: (event: NativeNotificationEvent) => void;
  onNotificationOpened: (event: NativeNotificationEvent) => void;
  onForeground: (event: Record<string, never>) => void;
  /** iOS, after `setupDefaultLiveActivities()`: the update token (lowercase hex) of an activity with a Pushee activity id. */
  onLiveActivityToken: (event: { activityId: string; activityType: string; token: string }) => void;
  /** iOS, after `setupDefaultLiveActivities()`: an observed activity ended or was dismissed. */
  onLiveActivityEnded: (event: { activityId: string }) => void;
  /** iOS 17.2+, after `setupDefaultLiveActivities()`: the push-to-start token (lowercase hex) of the type. */
  onPushToStartToken: (event: { activityType: string; token: string }) => void;
}

export interface PusheeNativeModule {
  getDeviceInfo(): Promise<NativeDeviceInfo>;
  getPermissionStatus(): Promise<NativePermissionStatus>;
  /** iOS: alert, sound, badge. Android 13+: POST_NOTIFICATIONS. Resolves with the resulting status. */
  requestPermission(): Promise<NativePermissionStatus>;
  /** iOS: APNs device token as lowercase hex. Android: FCM registration token. `null` if unavailable. */
  getPushToken(): Promise<string | null>;
  /** Android: `FirebaseMessaging.deleteToken()` (401 recovery). iOS: no-op. */
  deletePushToken(): Promise<void>;
  /** iOS: shares what the Notification Service Extension needs (Keychain group + App Group). Android: no-op. */
  setExtensionCredentials(credentials: ExtensionCredentials): Promise<void>;
  /**
   * iOS 16.1+: observes ActivityKit for `PusheeLiveActivityAttributes` and reports its tokens as
   * `onPushToStartToken` / `onLiveActivityToken` / `onLiveActivityEnded`. Rejects with code
   * `unsupported_platform` on Android.
   */
  setupDefaultLiveActivities(): Promise<void>;
  /**
   * iOS: tells the Notification Service Extension not to report `received` (privacy consent missing or
   * revoked). Android: no-op. Optional so an older native build without it keeps working.
   */
  setExtensionSendingBlocked?(blocked: boolean): Promise<void>;
  /**
   * iOS: stores `count` (>= 0) as the badge count shared with the Notification Service Extension
   * (`pushee.badgeCount` in the App Group) and sets the app icon badge. Android: no-op. Optional so
   * an older native build without it keeps working.
   */
  setBadgeCount?(count: number): Promise<void>;
  /** Events the native layer saw before JS was listening (cold start from a tap, early foreground pushes). */
  takePendingEvents(): Promise<NativeBufferedEvent[]>;
  addListener<K extends keyof PusheeNativeEvents>(eventName: K, listener: PusheeNativeEvents[K]): Subscription;
}

let cached: PusheeNativeModule | null = null;

export function getNativeModule(): PusheeNativeModule {
  if (cached === null) {
    cached = requireNativeModule<PusheeNativeModule>('Pushee');
  }
  return cached;
}
