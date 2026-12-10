# @pushee/react-native-expo

[![CI](https://github.com/pusheedotio/pushee-react-native/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/pusheedotio/pushee-react-native/actions/workflows/ci.yml)

Pushee push notifications for Expo and React Native apps: an Expo module (TypeScript API, Swift and Kotlin native layers) and a config plugin that sets up APNs, a Notification Service Extension and Firebase.

- **Requires a development build** (`expo-dev-client`, `npx expo prebuild` / EAS Build). It does not work in Expo Go.
- **Replaces `expo-notifications` push handling.** Pushee owns the iOS `UNUserNotificationCenter` delegate and the Android `FirebaseMessagingService`. Remove `expo-notifications` (or at least do not use its push token / push listeners); two FCM services in one app means only one receives pushes.
- Expo SDK 58+, iOS 16.4+, Android 7 (API 24)+.

## Quickstart (about 10 minutes to the first push)

You need: a Pushee project with an iOS and/or Android app (bundle id / application id), its **public app key** (`pk_...`), and a **REST key** (`sk_...`) for the test send.

**1. Install**

```bash
npx expo install @pushee/react-native-expo expo-secure-store expo-crypto expo-dev-client
```

If `expo-notifications` is installed, remove it: `npm uninstall expo-notifications` (and its entry in `plugins`).

**2. Push credentials (once per app)**

- **iOS:** in the Apple Developer portal create an **APNs key** (Keys → +, "Apple Push Notifications service"), download the `.p8` and upload it with its key id and your team id in the Pushee dashboard (project → iOS app). Your bundle id must have the Push Notifications and App Groups capabilities; Xcode automatic signing and EAS Build add them from the entitlements the plugin writes.
- **Android:** in the Firebase console add an Android app with your application id, download **`google-services.json`** into your project root, and upload a Firebase **service account JSON** (Project settings → Service accounts → Generate new private key) in the Pushee dashboard (project → Android app).

**3. app.json**

```json
{
  "expo": {
    "ios": { "bundleIdentifier": "com.acme.app", "appleTeamId": "ABCDE12345" },
    "android": { "package": "com.acme.app", "googleServicesFile": "./google-services.json" },
    "plugins": [
      "expo-secure-store",
      ["@pushee/react-native-expo", { "androidNotificationIcon": "./assets/notification-icon.png", "androidNotificationColor": "#FF5500" }]
    ]
  }
}
```

**4. Code** (initialise once, outside React components, so a tap that launched the app is reported)

```ts
import { Pushee } from '@pushee/react-native-expo';

Pushee.init({ appKey: 'pk_your_app_key' });

// When it makes sense in your onboarding:
await Pushee.requestPermission();

// After your own login; the identity hash comes from YOUR server (see Identity verification):
await Pushee.login(user.id, { identityHash });
await Pushee.setTags({ plan: 'pro', level: 7 });

// Custom events (see Custom events below):
Pushee.trackEvent('purchase', { sku: 'A-1', price: 9.99, gift: false }, 9.99);

// A push's launch URL (`url` option) opens by itself when the notification is tapped;
// `notification.launchUrl` holds it. Your own data keys are in `notification.data`:
Pushee.addNotificationOpenedListener(({ notification, actionId }) => {
  console.log(notification.launchUrl, notification.data.order_id, actionId);
});
```

**5. Build and run on a device**

```bash
npx expo prebuild
npx expo run:ios --device     # push needs a real iPhone (or an Apple-silicon simulator, see below)
npx expo run:android --device
```

**6. Send a push** to the device (its subscriber id is `Pushee.getSubscriberId()`, also visible in the dashboard):

```bash
curl -X POST https://pushee.io/api/v1/notifications \
  -H 'Authorization: Bearer sk_your_rest_key' \
  -H 'Content-Type: application/json' -H 'Accept: application/json' \
  -d '{"title":"Hello","body":"From Pushee","subscriber_ids":["<subscriber id>"]}'
```

## What the SDK does for you

Following the Pushee device API contract:

- **Device secret.** Generated once with a CSPRNG (`expo-crypto`, 32 bytes base64url), stored with `expo-secure-store` (iOS Keychain `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY`, Android Keystore-encrypted) and read back **before** the first registration. A storage read error never leads to a new secret. Android Auto Backup excludes it (the plugin sets expo-secure-store's backup rules).
- **Registration on every launch**, on every new push token and when the notification permission changes (checked on every foreground). Sends the APNs token as lowercase hex on iOS (never an Expo push token), the FCM token on Android, `apns_environment` from the embedded provisioning profile, timezone, language, country, `notifications_enabled`, `device_id`, `sdk_version`, `app_version` (iOS `CFBundleShortVersionString`, Android `versionName`), `os_version` (e.g. `17.4.1`, `14`) and `device_model` (iOS machine identifier such as `iPhone15,2`, Android `Build.MODEL` such as `Pixel 8`), read by the native module, so app and OS updates are picked up at the next launch. A value that is empty or outside the server's format (`[0-9A-Za-z.+_-]{1,32}` for the versions, `[0-9A-Za-z .,+_()-]{1,64}` for the model) is left out instead of sent.
- **Retries.** Network errors, timeouts and 5xx: exponential backoff with jitter (1 s, 2 s, 4 s ... capped at 5 min; retried early when the app returns to the foreground). 429: waits at least `Retry-After`. 404 / 422 / other 4xx: no retry, logged once with the field names. **402 `subscriber_limit_reached`:** logged once at error level, no registration for one hour (persisted across launches); a known device keeps working.
- **401.** Identity, tags, events: registers again with the same token and secret, retries once, then gives up. Registration: on Android it asks FCM for a new token once; on iOS this cannot be fixed by the app (the OS has to rotate the token) and the SDK says so in the log. The secret is never regenerated.
- **Offline queue.** `login` / `logout` / `setTags` / events wait in an in-memory queue until the device is registered and the network answers; the promise resolves when the server accepted the call. A login/logout that never reached the server is persisted and sent again at the next launch. Delivery events older than one hour are dropped (at most 200 queued); custom events older than 24 hours are dropped (at most 1000 queued, sent in batches of up to 50).
- **Identity verification.** Pass `identityHash` to `login()`; when registration answers `identity.verified: false` for a signed-in user, the SDK identifies again once per launch with a hash from `identityHashProvider` (or the stored one). A 422 on `identity_hash` asks the provider once for a fresh hash (identity secret rotated).
- **Launch URL.** A tap on the notification itself (not an action button) opens the push's `url` with `Linking.openURL`: `http(s)` in the browser or your universal/app link handler, any other scheme as a deep link. Unsafe URLs (`javascript:`, `data:`, `file:`, unparsable) are logged and skipped. Turn it off with `init({ openLaunchUrl: false })` and use `notification.launchUrl` yourself.
- **Silent pushes** show nothing and reach `addNotificationReceivedListener` with `silent: true` (Android: data-only message; iOS: background push through `application(_:didReceiveRemoteNotification:fetchCompletionHandler:)`, with the `remote-notification` background mode the config plugin adds).
- **Badge (iOS).** The Notification Service Extension adds `badge_increment` to a count kept in the App Group (never below 0) and sets the badge; a push that sets or clears the badge records that count. Call `Pushee.setBadgeCount(0)` when the user has seen everything.
- **Android large icon and grouping.** Foreground notifications get `large_icon` (a drawable name or an https URL), their group, and a summary notification once a group has more than one.
- **Events.** `received` and `clicked` (with `action` for a button) are reported automatically with the Pushee notification id. `clicked` implies `opened` and `received` on the server.
- **Logging.** Never logs the device secret, push tokens, the app key, identity hashes, external ids or response bodies. Default level `warn`.

| Platform, state | What the user sees | `received` | `clicked` |
| --- | --- | --- | --- |
| iOS, foreground | Banner (SDK presents it) | yes (JS) | on tap |
| iOS, background, push with image or actions | Notification with image / buttons (extension) | yes (extension) | on tap / button |
| iOS, background, plain push | Notification | no (iOS does not wake the app) | on tap |
| Android, foreground | Notification built by the SDK: image, large icon, group, buttons, Pushee channel | yes (JS) | on tap / button |
| Silent push (both) | Nothing | yes (JS, `silent: true`), when iOS wakes the app | no |
| Android, background | Notification shown by the system, **no action buttons** | no | on tap |

## API

| Call | |
| --- | --- |
| `Pushee.init({ appKey, appIdentifier?, identityHashProvider?, requestPermissionOnInit?, logLevel?, consentRequired?, openLaunchUrl? })` | Once per launch. `openLaunchUrl` (default `true`) opens a push's launch URL on tap. With `consentRequired: true` nothing is sent until `setConsentGiven(true)`; see [Privacy consent](#privacy-consent-gdpr). |
| `Pushee.setConsentGiven(given)` / `Pushee.isConsentGiven()` | Records the user's privacy consent (persisted, may be called before `init`). Only matters with `consentRequired: true`. |
| `Pushee.requestPermission(): Promise<boolean>` | iOS alert/sound/badge; Android 13+ `POST_NOTIFICATIONS`. Registers again when the answer changed. |
| `Pushee.login(externalId, { identityHash? })` | `PUT /sdk/devices/{id}/identity`. Resolves `{ id, externalId, identityVerified }`. |
| `Pushee.logout({ removeTags? })` | Clears the external id (and the given tags). The device stays registered. |
| `Pushee.setTags(tags)` / `Pushee.removeTags(keys)` | Merge; `null` removes. Validated locally (100 per call, key `[A-Za-z0-9_.:-]{1,64}`, no `pushee_` prefix, values up to 256 characters). Resolves the full tag set. |
| `Pushee.trackEvent(name, properties?, value?)` | Custom event (`POST /sdk/devices/{id}/events`). See [Custom events](#custom-events). |
| `Pushee.trackNotificationEvent(notificationId, type, action?)` | Delivery event (`received`, `opened`, `clicked`); the SDK already reports `received` and `clicked`. The old form `trackEvent(notificationId, type, action?)` still works but is deprecated. |
| `Pushee.enterLiveActivity(activityId, activityType, token)` / `Pushee.exitLiveActivity(activityId)` | iOS Live Activities: registers / removes a running activity's update token. See [Live Activities](#live-activities-ios). |
| `Pushee.setPushToStartToken(activityType, token)` / `Pushee.removePushToStartToken(activityType)` / `Pushee.setupDefaultLiveActivities()` | iOS push-to-start tokens (17.2+) and automatic registration for the default attributes type. |
| `Pushee.addNotificationReceivedListener(fn)` | Foreground pushes and silent pushes (`notification.silent`). Returns `{ remove() }`. |
| `Pushee.addNotificationOpenedListener(fn)` | Taps and buttons, including the tap that launched the app (delivered to the first listener). |
| `Pushee.setBadgeCount(count)` | iOS: sets the app icon badge and the count `badge_increment` pushes add to (`0` clears it). Android: no-op. |
| `Pushee.getSubscriberId()` | `null` until registered. Safe to send to your backend. |
| `Pushee.inbox.*` | The Message Center: `list`, `unreadCount`, `markRead`, `markUnread`, `markAllRead`, `delete`, `addUnreadCountListener`. See [Message Center](#message-center-inbox). |
| `Pushee.flush()` | Resolves when queued work that can run now is done. |

Errors are `PusheeError` with `code` (`not_initialized`, `invalid_argument`, `invalid_tags`, `invalid_event`, `unauthenticated`, `subscriber_limit_reached`, `not_registered`, `request_failed`, `storage_failed`, `unsupported_platform`), `status` and `fields` (422 field names).

`PusheeNotification`: `{ notificationId, title, body, imageUrl, data, actions, launchUrl, silent }` where `data` holds your own keys as strings, `launchUrl` is the push's safe launch URL or `null`, and `silent` is `true` for a silent push.

### Custom events

```ts
await Pushee.trackEvent('purchase', { sku: 'A-1', price: 9.99, gift: false }, 9.99);
await Pushee.trackEvent('level_up');
```

- **`name`**: 1 to 64 characters from `[A-Za-z0-9_.:-]`, case sensitive, not starting with `pushee_` (any case).
- **`properties`** (optional): a flat object, at most 20 keys (same key rules as the name); values are strings (up to 256 characters), numbers, booleans or `null`. No nested objects or arrays.
- **`value`** (optional): a finite number between -1 000 000 000 and 1 000 000 000, e.g. revenue.

Invalid events are rejected at once with `PusheeError` code `invalid_event` (and a warning in the log); they are never queued, because the server rejects a whole batch with 422 when one event in it is invalid. Valid events wait in memory until the device is registered and the network answers, go out in batches of up to 50, and are retried like the other calls (backoff on network errors and 5xx, `Retry-After` on 429, one re-registration on 401). A batch the server rejects with 422 is dropped and logged once. Events that waited longer than 24 hours are dropped, and at most 1000 wait at a time (the oldest is dropped first). Like delivery events, queued custom events are kept in memory only: they are lost when the app is killed before they were sent. The promise resolves when the server accepted the event; you do not have to await it.

**Attribution.** When the user opens a Pushee notification (a tap, a button, or `trackNotificationEvent(id, 'opened' | 'clicked')`), the SDK remembers its id and the time (persisted across launches). Events tracked within 24 hours after that carry the id as `notification`, so the dashboard can attribute conversions to the push. The server stamps each event's time on receipt and ignores the attribution when it is outside its own 24-hour window.

### Live Activities (iOS)

Your backend starts, updates and ends Live Activities through the Pushee API by **activity id**; the app tells Pushee which device holds which activity. Either register tokens yourself (lowercase hex, for example from your own ActivityKit module):

```ts
await Pushee.enterLiveActivity('order-42', 'DeliveryAttributes', updateTokenHex);
await Pushee.exitLiveActivity('order-42'); // when it ended
await Pushee.setPushToStartToken('DeliveryAttributes', startTokenHex); // iOS 17.2+
await Pushee.removePushToStartToken('DeliveryAttributes');
```

or use the built-in attributes type and let the module observe ActivityKit:

```ts
await Pushee.setupDefaultLiveActivities(); // after init, once per launch
```

This registers the push-to-start token of `PusheeLiveActivityAttributes` (iOS 17.2+) and the update token of every activity of that type that carries a Pushee activity id (`pushee.activity_id`, which Pushee sets on activities it starts with a push), and removes them when they end. Your widget extension draws the activity with the same type: link the Swift package's `PusheeLiveActivities` library ([pushee-swift](https://github.com/pusheedotio/pushee-swift)) or copy [`ios/PusheeLiveActivityAttributes.swift`](ios/PusheeLiveActivityAttributes.swift) into it; name and shape must not change.

- Activity id `[A-Za-z0-9._:-]{1,128}`, type `[A-Za-z_][A-Za-z0-9_.]{0,127}` (the Swift struct name), token 16 to 400 hex characters; invalid input rejects with `invalid_argument` before anything is sent.
- The calls resolve once the server accepted them and are queued and retried like tags; only the latest change per activity id / type is sent.
- Android: every call rejects with `unsupported_platform`.

### Privacy consent (GDPR)

```ts
await Pushee.init({ appKey: 'pk_...', consentRequired: true });
Pushee.login(userId);                 // kept until consent; resolves after it was sent
// later, from your consent dialog:
await Pushee.setConsentGiven(true);   // persisted; registers now
```

- Until consent is given (now or on an earlier launch) the SDK makes **no request** to Pushee and stores nothing it would send: no device secret, no device id, no registration, no queued requests. It does not ask for the push token either (so iOS does not fetch an APNs token from Apple for the SDK); `requestPermissionOnInit` waits for consent too. Taps and foreground pushes still reach your listeners.
- **Kept:** `login`, `logout`, `setTags`, `removeTags` and the Live Activity token calls are kept in memory (at most 200 calls) and replayed in order once consent is given; their promises settle then, so do not `await` them on a path that must finish before consent. They are lost if the app is killed before that. Invalid input still rejects at once.
- **Dropped:** events (`trackEvent`, `trackNotificationEvent`, and the automatic `received` / `clicked`). The iOS Notification Service Extension reports nothing either.
- **Revoking** (`setConsentGiven(false)` after consent): every further request stops at once (registration, token changes, foreground checks, the queue, retries); calls made afterwards are kept in memory as before consent. Nothing is deleted on the server and the local **device secret is kept**: deleting it would erase nothing, and a new secret for a push token the server knows is locked out for good on iOS (contract rule 3). Consent given again resumes as the same device.
- The decision is stored in secure storage and never sent.
- **Erasing the data on the server** is done by **your backend** with the REST key: `DELETE /api/v1/users/{external_id}` removes all devices of a user (asynchronous), `DELETE /api/v1/subscribers/{id}` removes one device (send your backend `Pushee.getSubscriberId()` before revoking). There is no device-side delete endpoint.

### Message Center (inbox)

A notification sent with `"inbox": true` (REST API) or "Also save to the in-app inbox" (dashboard composer) also lands in the recipient's inbox, rendered for them (language variant, merge tags). A device whose user is identified **with identity verification** reads that user's inbox, shared by all of the user's verified devices (read or deleted on the phone means read or deleted on the tablet); any other device reads its own. Messages expire after the project's inbox retention (90 days by default).

The drop-in screen:

```tsx
import { PusheeInbox } from '@pushee/react-native-expo';

<PusheeInbox
  onSelect={(message) => {
    const link = message.data?.deep_link;
    if (typeof link === 'string') Linking.openURL(link);
  }}
/>
```

It shows the newest messages first with an unread dot, title, body, relative time and an optional image (https only), pull to refresh, older pages when scrolled to the end, a delete button per row and "Mark all read". A tap marks the message read and then calls `onSelect(message)`; the app decides where to go. It has loading, empty and error (with "Try again") states, accessibility labels and actions (screen readers get "activate" and "delete"), and follows the system light / dark mode. No extra native dependencies.

| Prop | |
| --- | --- |
| `onSelect(message)` | After a tapped message was marked read. |
| `onError(error)` | A mark or delete call failed (the list already rolled back). |
| `pageSize` (1 to 50, default 20), `unreadOnly` | What to load. |
| `showMarkAllRead`, `allowDelete` | Default `true`. |
| `renderItem({ message, select, delete, time, colorScheme })` | Your own row; call `select()` on tap. |
| `labels` | Texts for your language: `markAllRead`, `delete`, `empty`, `error`, `retry`, `loading`, `unread`. |
| `formatTime(createdAt)` | Default: relative (`Intl.RelativeTimeFormat` when the JS engine has it). |
| `colorScheme`, `accentColor` | Override the system scheme and the dot / button colour. |
| `style`, `contentContainerStyle`, `itemStyle`, `titleStyle`, `bodyStyle`, `timeStyle` | Style overrides. |

Your own UI:

```ts
const count = useInboxUnreadCount();                  // a badge: 0 until known, then kept current
const inbox = useInbox({ pageSize: 20 });             // { messages, unreadCount, status, error, hasMore,
                                                      //   refresh, loadMore, markRead, markUnread, markAllRead, delete }

const page = await Pushee.inbox.list({ limit: 20, cursor: null, unreadOnly: false });
// { messages: PusheeInboxMessage[], nextCursor: string | null, unreadCount: number }
const older = await Pushee.inbox.list({ cursor: page.nextCursor });
await Pushee.inbox.markRead(page.messages[0].id);     // resolves with the message; markUnread likewise
await Pushee.inbox.markAllRead();
await Pushee.inbox.delete(id);                        // an id that is already gone resolves too
const unread = await Pushee.inbox.unreadCount();
const sub = Pushee.inbox.addUnreadCountListener((n) => setBadge(n));
```

`PusheeInboxMessage`: `{ id, notificationId, title, body, imageUrl, data, read, readAt, createdAt }` (`data` is the notification's `data` object; times are ISO 8601 UTC).

- Inbox calls do not wait in the queue: a screen is waiting for them. Network errors, 5xx and 429 are retried with backoff up to 3 attempts in total (honouring `Retry-After` up to 30 s), then the call rejects with `request_failed` and the UI offers a retry. A 401 registers the device again once and repeats the call. A call made right after launch waits up to 15 s for the first registration, then rejects with `not_registered`.
- `useInboxUnreadCount()` and `addUnreadCountListener` refresh the count when the app comes to the foreground, when a Pushee push arrives and after a read or delete, never on a timer.
- Opening a message from the inbox does **not** report a push `opened` event. Track a custom event if you want to count it.
- `useInbox`, `useInboxUnreadCount` and `<PusheeInbox />` need `react` (a peer dependency; every React Native app has it).

### Identity verification

Your **server** computes `identity_hash = hex(HMAC-SHA256(identity secret, external id))` for the signed-in user (server snippets: <https://pushee.io/docs/sdk-node#identity-hash>); never put the identity secret in the app.

```ts
Pushee.init({
  appKey: 'pk_...',
  identityHashProvider: async (externalId) => (await api.get('/me/pushee-identity-hash')).hash,
});
await Pushee.login(String(user.id), { identityHash });
```

## In-app messages

Messages you create in the dashboard (modal, top/bottom banner, fullscreen, card) shown **inside** the running app. They need no push permission. The model is described in [in-app messages](https://pushee.io/docs/in-app-messages).

Mount the host once, near the root (pass safe-area insets if you use `react-native-safe-area-context`):

```tsx
import { Pushee, PusheeInAppMessageHost } from '@pushee/react-native-expo';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';

function Root() {
  const insets = useSafeAreaInsets();
  return (
    <PusheeInAppMessageHost insets={insets}>
      <App />
    </PusheeInAppMessageHost>
  );
}
```

Without `children`, render `<PusheeInAppMessageHost />` as the last child of a full-screen root view. Banners are drawn in an overlay that lets touches through to the app; modal, card and fullscreen use React Native's `Modal`. Colors follow `useColorScheme()` (`dark_colors` in dark mode when the message has them).

| Call | |
| --- | --- |
| `Pushee.inAppMessages.addTrigger(key, value)` | Local trigger state for `trigger` conditions (string up to 256 characters, number or boolean; memory only). Evaluates at once. |
| `Pushee.inAppMessages.removeTrigger(key)` / `clearTriggers()` | |
| `Pushee.inAppMessages.triggerEvent(name)` | Reports an app event for `event` triggers. Local only, nothing is sent. |
| `Pushee.inAppMessages.pause()` / `resume()` | While paused nothing is shown (skipped, not queued). |
| `Pushee.inAppMessages.addClickListener(fn)` | `{ messageId, buttonId, action }`, called before the SDK performs the action. Returns `{ remove() }`. |
| `Pushee.inAppMessages.setDeepLinkHandler(fn)` | Handle `deep_link` actions yourself (e.g. with your router). Default: `Linking.openURL`. |

`inAppMessages` is also a named export.

What the SDK does:

- **Sessions.** A session starts at the first foreground of the process and again after at least 30 minutes in the background (React Native `AppState`; iOS `inactive` does not count as leaving).
- **Fetch** at session start, at most once a minute: `GET /sdk/devices/{id}/in-app-messages?language=<device language>` with `If-None-Match`. `200` replaces the cache, `304` keeps it. Network errors, 5xx, 429 (no new fetch before `Retry-After`) and other errors use the cached list, so messages also show offline. A 401 registers again and retries once. A fresh install waits up to 10 s for its first registration.
- **Evaluation** at session start, on every `triggerEvent` and trigger change, and when a `session_time` threshold is reached. Triggers (`eq` / `neq` / `gt` / `lt` / `exists`), the schedule window and the frequency (`once`, `every_session`, `interval`, `max_times`, with the larger of the local and the server count) are checked on the device; the highest `priority` wins (ties: smallest id). One message at a time.
- **Events** `impression`, `click` (with `button_id`) and `dismiss` go through the same retry queue as push events (dropped after an hour). Button actions: `dismiss`, `open_url` (`Linking.openURL`), `deep_link`, `request_push_permission`, `set_tag` (the tags call), `track_event` (a local `triggerEvent`); every action closes the message. Banners with `dismiss_after_seconds` close themselves; a swipe towards their edge dismisses them.
- **Storage.** The list (with its ETag and subscriber id) and the per-message counters are kept in `expo-secure-store`, split into chunks below its 2 KB value limit (about 57 KB in all; a longer list keeps its highest-priority messages and is fetched in full next time). Messages with a layout, trigger, frequency or action this SDK version does not know are skipped.

Not verified on a device: the host component's rendering, `Modal` / overlay behaviour, swipe and safe-area handling were type-checked only; the algorithm (sessions, fetch, cache, evaluation, events) is covered by unit tests.

## Config plugin options

| Option | Default | |
| --- | --- | --- |
| `apsEnvironment` | `development` | `aps-environment` entitlement; Xcode / EAS re-sign store builds with `production`. |
| `appGroup` | `group.<bundleId>.pushee` | App Group shared with the extension (app key, subscriber id). |
| `keychainGroup` | `<bundleId>.pushee` | Keychain access group for the extension's copy of the device secret (team prefix added). |
| `iosDeploymentTarget` | `16.4` | Extension deployment target. |
| `appleTeamId` | `ios.appleTeamId` | Team of the extension target. |
| `googleServicesFile` | `android.googleServicesFile` | Path to `google-services.json`. |
| `androidNotificationIcon` | app icon | White-on-transparent PNG, becomes FCM's default icon. |
| `androidNotificationColor` | none | `#RRGGBB`. |
| `androidChannelName` | `Notifications` | Name of the `pushee_default` channel. |

What it changes: iOS entitlements (`aps-environment`, App Group, Keychain groups), `UIBackgroundModes: remote-notification`, `PusheeAppGroup` / `PusheeKeychainGroup` in Info.plist, a `PusheeNotificationService` extension target (source copied from `plugin/ios-extension`) embedded in the app, `extra.eas.build.experimental.ios.appExtensions` for EAS credentials; Android: `google-services.json`, the Google Services Gradle plugin, FCM default channel/icon/color meta-data, expo-secure-store backup rules.

**EAS Build / App Store:** the extension has its own bundle id (`<bundleId>.PusheeNotificationService`) and needs a provisioning profile with the same App Group; EAS creates it from `appExtensions`. With manual signing, register the App Group for both ids.

## iOS simulator

Apple-silicon simulators (Xcode 14+) receive pushes and get an APNs token; the SDK reports `apns_environment: sandbox` there. You can also drag an `.apns` file onto the simulator to test the UI, but it bypasses Pushee.

## Not verified on a device

The example app was prebuilt with this plugin and **compiled** (iOS simulator build of the app, the PusheeExpo pod and the extension with Xcode 26; Android `assembleDebug` with firebase-messaging 25.1.3), but nothing below has been **run** on a phone, a simulator or against a live Pushee server:

- Receiving an APNs / FCM push end to end, on any device or simulator.
- APNs token delivery through `PusheeAppDelegateSubscriber` and the `UNUserNotificationCenter` delegate (foreground presentation, taps, action buttons, cold start from a tap).
- `apns_environment` detection from `embedded.mobileprovision`.
- The Notification Service Extension at runtime: image attachment, action-button categories registered from the extension (timing of `setNotificationCategories` before display), the `received` request, reading the Keychain group and App Group (`$(AppIdentifierPrefix)` expansion in Info.plist).
- Android `PusheeMessagingService`: foreground notification with image and buttons, token refresh (`onNewToken`), background tap extras, `POST_NOTIFICATIONS` request, 401 recovery via `deleteToken()`. `getToken()`, `deleteToken()` and `onNewToken` are deprecated in firebase-messaging 25.1 (it adds a registration API); they still work, and moving to the new API is a follow-up.
- Coexistence with other libraries that set a `UNUserNotificationCenter` delegate or a `FirebaseMessagingService`.
- EAS Build signing of the extension and the App Group.
- Live Activities: the ActivityKit observer behind `setupDefaultLiveActivities()` (push-to-start and update token delivery, ended / dismissed states, push-started activities) and that `PusheeLiveActivityAttributes` here decodes the same as the widget extension's copy. The observer and attribute files typecheck with `swiftc` against the iOS SDK; `PusheeModule.swift` / `PusheeModule.kt` changes were not compiled; the JS side is unit-tested.

## Development

```bash
npm install
npm run build   # tsc: build/ and plugin/build/
npm test        # Jest: wire format vs. the contract examples, retry rules, storage, in-app messages, plugin mods
npm run lint    # tsc --noEmit over sources and tests
PUSHEE_XCODEBUILD=1 npm test   # macOS: also builds the generated extension target for the simulator
```

The wire-format tests compare the SDK's requests with the example blocks of the Pushee device API contract through `src/__tests__/contract/contract-examples.json`, and `contract-rules.test.ts` replays `contract-rules.json` (retry rules, tag and event validation, payload parsing, launch URLs); the maintainers keep these copies of the shared contract fixtures in sync with the API.

Example app: `example/` (needs `npm run build` in this folder first, your app key in `example/app.json`, `example/google-services.json`, then `cd example && npm install && npx expo run:ios`).
