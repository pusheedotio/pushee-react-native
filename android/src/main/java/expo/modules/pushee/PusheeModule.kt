package expo.modules.pushee

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.google.firebase.messaging.FirebaseMessaging
import expo.modules.interfaces.permissions.PermissionsResponseListener
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.Locale
import java.util.TimeZone

class PusheeModule : Module() {
  private val context: Context
    get() = requireNotNull(appContext.reactContext) { "React context is not available" }

  override fun definition() = ModuleDefinition {
    Name("Pushee")

    Events(
      "onPushToken", "onNotificationReceived", "onNotificationOpened", "onForeground",
      "onLiveActivityToken", "onLiveActivityEnded", "onPushToStartToken",
    )

    OnCreate {
      PusheeNotifications.ensureChannel(context)
      checkLaunchIntent()
    }

    OnStartObserving {
      PusheeEvents.attach(this@PusheeModule)
    }

    OnStopObserving {
      PusheeEvents.detach(this@PusheeModule)
    }

    OnNewIntent { intent ->
      PusheeNotifications.openedEvent(context, intent)?.let { PusheeEvents.emitOpened(it) }
    }

    OnActivityEntersForeground {
      // A cold start from a tap: the activity may not have existed yet in OnCreate.
      checkLaunchIntent()
      PusheeEvents.emitForeground()
    }

    AsyncFunction("getDeviceInfo") {
      val locale = Locale.getDefault()
      mapOf(
        "platform" to "android",
        "appIdentifier" to context.packageName,
        "timezone" to TimeZone.getDefault().id,
        "language" to locale.toLanguageTag().takeIf { it.isNotEmpty() && it != "und" },
        "country" to locale.country.takeIf { it.length == 2 },
        "apnsEnvironment" to null,
        // Sanitised in JS; an invalid value is not sent.
        "appVersion" to appVersion(),
        "osVersion" to Build.VERSION.RELEASE,
        "deviceModel" to Build.MODEL,
      )
    }

    AsyncFunction("getPermissionStatus") {
      permissionStatus()
    }

    AsyncFunction("requestPermission") { promise: Promise ->
      val permissions = appContext.permissions
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || permissions == null || hasPostNotifications()) {
        promise.resolve(permissionStatus())
        return@AsyncFunction
      }
      permissions.askForPermissions(
        PermissionsResponseListener { promise.resolve(permissionStatus()) },
        Manifest.permission.POST_NOTIFICATIONS,
      )
    }

    // getToken()/deleteToken() are deprecated in firebase-messaging 25.1 (new registration API) but
    // still work; migrating is a follow-up once the new API is verified on a device.
    AsyncFunction("getPushToken") { promise: Promise ->
      @Suppress("DEPRECATION")
      FirebaseMessaging.getInstance().token.addOnCompleteListener { task ->
        // The failure reason is not passed on: it can only say Firebase is misconfigured
        // (google-services.json missing), never anything the user can act on.
        promise.resolve(if (task.isSuccessful) task.result else null)
      }
    }

    AsyncFunction("deletePushToken") { promise: Promise ->
      @Suppress("DEPRECATION")
      FirebaseMessaging.getInstance().deleteToken().addOnCompleteListener { promise.resolve(null) }
    }

    // Only iOS has an extension process that needs the credentials.
    AsyncFunction("setExtensionCredentials") { _: Map<String, Any?> -> }

    // Live Activities are an iOS feature; the JS layer refuses them on Android already.
    AsyncFunction("setupDefaultLiveActivities") { promise: Promise ->
      promise.reject("unsupported_platform", "Live Activities are only available on iOS", null)
    }

    AsyncFunction("setExtensionSendingBlocked") { _: Boolean -> }

    // The badge count is an iOS feature (Android launchers count notifications themselves).
    AsyncFunction("setBadgeCount") { _: Int -> }

    AsyncFunction("takePendingEvents") {
      PusheeEvents.takePending()
    }
  }

  private fun appVersion(): String? = try {
    @Suppress("DEPRECATION")
    context.packageManager.getPackageInfo(context.packageName, 0).versionName
  } catch (e: Exception) {
    null
  }

  private fun checkLaunchIntent() {
    val intent = appContext.currentActivity?.intent ?: return
    PusheeNotifications.openedEvent(context, intent)?.let { PusheeEvents.emitOpened(it) }
  }

  private fun hasPostNotifications(): Boolean =
    ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

  /**
   * Contract rule 13: `granted` only when notifications can be shown, which includes the user
   * turning them off in system settings (`areNotificationsEnabled`).
   */
  private fun permissionStatus(): String {
    if (NotificationManagerCompat.from(context).areNotificationsEnabled()) return "granted"
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && !hasPostNotifications()) return "notDetermined"
    return "denied"
  }
}
