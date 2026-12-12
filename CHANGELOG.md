# Changelog

## 1.3.0

- Tags: when the project declared a type for a tag key and a value does not fit it, the server leaves that tag out and lists the key in `rejected_tags`. The SDK now logs those keys as a warning (never the values); `setTags` still resolves with the stored tags.
- Dependencies: tested against `expo-modules-core` 58.2.2.

## 1.2.2

- Dependencies: `@expo/config-plugins` ~58.0.14, `@expo/plist` ^0.10.2; tested against `expo-modules-core` 58.2, React Native 0.88.2 and TypeScript 6.
- `PusheeInbox` passes `undefined` instead of `null` for an absent list header or footer (React Native's exported types do not accept `null` there). No visible change.

## 1.2.1

- Android: when the app has no launcher activity, the notification tap intent is limited to the app's own package instead of being an implicit intent.

## 1.2.0

- Launch URL: tapping a notification (not an action button) opens the push's `url` with `Linking.openURL` (http(s) in the browser or the app's link handler, other schemes as deep links). Unsafe URLs (`javascript:`, `data:`, `file:`, unparsable) are logged and skipped. New option `Pushee.init({ openLaunchUrl })`, default `true`.
- New `PusheeNotification.launchUrl` (the safe launch URL or `null`). Android keeps `pushee_url` in `data` as well.
- Silent pushes: new `PusheeNotification.silent`; silent pushes reach `addNotificationReceivedListener` on Android (data-only messages) and iOS (background pushes via `application(_:didReceiveRemoteNotification:fetchCompletionHandler:)`).
- Android foreground notifications: large icon (`pushee_large_icon`, drawable name or https URL), group (`pushee_group`) and a group summary (`pushee_group_summary`) once a group has more than one notification.
- iOS badge: the Notification Service Extension applies `pushee.badge_increment` to a count stored in the App Group (`pushee.badgeCount`, never below 0) and records `aps.badge`; new `Pushee.setBadgeCount(count)` (no-op on Android).
- Fixed: Android showed an empty notification for a silent push in the foreground.

## 1.1.0

- First public release on npm (`@pushee/react-native-expo`).
- Removed: base URL option (`Pushee.init({ baseUrl })`); the SDK always talks to https://pushee.io.
