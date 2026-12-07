package expo.modules.pushee

import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

/**
 * Owns FCM on Android. `onMessageReceived` runs for a Pushee push while the app is in the
 * foreground (the push has a `notification` block; in the background the system shows it and the
 * tap arrives as launch-intent extras, see PusheeModule), and always for a silent (data-only) push.
 * Here the SDK shows the notification itself (title, body, image, large icon, group and summary,
 * action buttons from `pushee_actions`, the Pushee channel) and reports `received` through JS, a
 * silent push included (`silent: true` in JS, from `pushee_silent`).
 */
class PusheeMessagingService : FirebaseMessagingService() {
  override fun onMessageReceived(message: RemoteMessage) {
    val data = message.data
    if (data["pushee_id"] == null) return // not a Pushee push: leave it alone

    val title = message.notification?.title
    val body = message.notification?.body
    val tag = message.collapseKey ?: data["pushee_id"]!!
    // A silent push (`pushee_silent`, no `notification` block) must show nothing; its data still
    // reaches the app through `received` (contract, "Push options in the payload").
    if (data["pushee_silent"] != "true" && (title != null || body != null)) {
      PusheeNotifications.show(applicationContext, data, title, body, tag)
    }
    PusheeEvents.emitReceived(mapOf("payload" to HashMap(data), "title" to title, "body" to body, "actionId" to null))
  }

  /**
   * FCM rotated the token. JS registers again with the new token, the stored device id and the
   * stored secret (contract, sequence step 6). When JS is not running, the next launch registers
   * with `FirebaseMessaging.getToken()`, which already returns the new token.
   */
  // Deprecated in firebase-messaging 25.1 in favour of a registration API (onRegistered); still
  // called. Migrating is a follow-up once that API is verified on a device.
  @Suppress("OVERRIDE_DEPRECATION")
  override fun onNewToken(token: String) {
    PusheeEvents.emitToken(token)
  }
}
