package expo.modules.pushee

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.os.Build
import android.os.Bundle
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import org.json.JSONArray
import java.net.HttpURLConnection
import java.net.URL

/** Builds and shows Pushee notifications, and turns tap intents back into events. */
object PusheeNotifications {
  /** Declared as FCM's default channel by the config plugin (`default_notification_channel_id`). */
  const val CHANNEL_ID = "pushee_default"
  private const val CHANNEL_NAME_META = "io.pushee.default_channel_name"
  private const val ICON_META = "com.google.firebase.messaging.default_notification_icon"
  private const val COLOR_META = "com.google.firebase.messaging.default_notification_color"

  const val EXTRA_OPEN = "pushee_open"
  const val EXTRA_ACTION = "pushee_action"
  const val EXTRA_DATA = "pushee_data"
  const val EXTRA_TITLE = "pushee_title"
  const val EXTRA_BODY = "pushee_body"
  const val EXTRA_TAG = "pushee_tag"
  private const val EXTRA_CONSUMED = "pushee_consumed"
  private const val NOTIFICATION_ID = 0x5055
  private const val GROUP_SUMMARY_TAG = "pushee_group_summary"

  data class Action(val id: String, val title: String)

  /** Where `pushee_large_icon` points: an https URL to download, or a drawable resource name. */
  sealed class LargeIcon {
    data class Remote(val url: String) : LargeIcon()
    data class Drawable(val name: String) : LargeIcon()
  }

  /** `pushee_large_icon`: an `https://` URL, else a drawable name; anything else (e.g. `http://`) is ignored. */
  fun largeIconSource(value: String?): LargeIcon? {
    val v = value?.trim()
    if (v.isNullOrEmpty()) return null
    if (v.startsWith("https://")) return LargeIcon.Remote(v)
    if (v.contains("://") || v.contains('/')) return null
    return LargeIcon.Drawable(v)
  }

  /** One summary notification per group, with a stable id. */
  fun groupSummaryId(group: String): Int = ("pushee_group:" + group).hashCode()

  /** A group gets a summary once it has more than one active (non-summary) notification. */
  fun needsGroupSummary(activeInGroup: Int): Boolean = activeInGroup > 1

  fun ensureChannel(context: Context) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    if (manager.getNotificationChannel(CHANNEL_ID) != null) return
    val name = metaData(context)?.getString(CHANNEL_NAME_META) ?: "Notifications"
    manager.createNotificationChannel(NotificationChannel(CHANNEL_ID, name, NotificationManager.IMPORTANCE_HIGH))
  }

  /** `pushee_actions` is a JSON string holding a list of `{id, title}` (contract, Android payload). */
  fun parseActions(json: String?): List<Action> {
    if (json.isNullOrEmpty()) return emptyList()
    return try {
      val list = JSONArray(json)
      (0 until list.length()).mapNotNull { i ->
        val item = list.optJSONObject(i) ?: return@mapNotNull null
        val id = item.optString("id")
        val title = item.optString("title")
        if (id.isEmpty() || title.isEmpty()) null else Action(id, title)
      }
    } catch (e: Exception) {
      emptyList()
    }
  }

  /**
   * Foreground only (in the background the system shows the `notification` block itself, without
   * action buttons; contract, "Android (FCM HTTP v1)"). Runs on FCM's worker thread, so the image
   * download may block for a few seconds.
   */
  fun show(context: Context, data: Map<String, String>, title: String?, body: String?, tag: String) {
    ensureChannel(context)
    val manager = NotificationManagerCompat.from(context)
    if (!manager.areNotificationsEnabled()) return

    val builder = NotificationCompat.Builder(context, CHANNEL_ID)
      .setSmallIcon(smallIcon(context))
      .setContentTitle(title)
      .setContentText(body)
      .setAutoCancel(true)
      .setPriority(NotificationCompat.PRIORITY_HIGH)
      .setContentIntent(openIntent(context, data, title, body, tag, null, 0))
    metaData(context)?.let { meta ->
      if (meta.containsKey(COLOR_META)) {
        val colorRes = meta.getInt(COLOR_META)
        if (colorRes != 0) builder.setColor(context.getColor(colorRes))
      }
    }

    val group = data["pushee_group"]?.takeIf { it.isNotEmpty() }
    if (group != null) builder.setGroup(group)

    val largeIcon = loadLargeIcon(context, largeIconSource(data["pushee_large_icon"]))
    val image = data["pushee_image"]?.let { downloadBitmap(it) }
    if (image != null) {
      builder.setLargeIcon(largeIcon ?: image)
      builder.setStyle(NotificationCompat.BigPictureStyle().bigPicture(image).bigLargeIcon(null as Bitmap?))
    } else {
      if (largeIcon != null) builder.setLargeIcon(largeIcon)
      if (!body.isNullOrEmpty()) builder.setStyle(NotificationCompat.BigTextStyle().bigText(body))
    }

    parseActions(data["pushee_actions"]).take(3).forEachIndexed { index, action ->
      builder.addAction(0, action.title, openIntent(context, data, title, body, tag, action.id, index + 1))
    }

    try {
      manager.notify(tag, NOTIFICATION_ID, builder.build())
      if (group != null) postGroupSummary(context, manager, group, data["pushee_group_summary"])
    } catch (e: SecurityException) {
      // POST_NOTIFICATIONS revoked between the check and the call.
    }
  }

  /**
   * With more than one active notification in `group` (API 23+ can list them), posts the group's
   * summary: `pushee_group_summary` as its text. Updating it in place keeps one summary per group.
   */
  private fun postGroupSummary(context: Context, manager: NotificationManagerCompat, group: String, summary: String?) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return
    val system = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    val active = try {
      system.activeNotifications.count { sbn ->
        sbn.notification.group == group && (sbn.notification.flags and Notification.FLAG_GROUP_SUMMARY) == 0
      }
    } catch (e: Exception) {
      0
    }
    if (!needsGroupSummary(active)) return
    val text = summary?.takeIf { it.isNotEmpty() }
    val builder = NotificationCompat.Builder(context, CHANNEL_ID)
      .setSmallIcon(smallIcon(context))
      .setGroup(group)
      .setGroupSummary(true)
      .setAutoCancel(true)
      .setOnlyAlertOnce(true)
      .setStyle(NotificationCompat.InboxStyle().setSummaryText(text))
    if (text != null) builder.setContentText(text)
    metaData(context)?.let { meta ->
      if (meta.containsKey(COLOR_META)) {
        val colorRes = meta.getInt(COLOR_META)
        if (colorRes != 0) builder.setColor(context.getColor(colorRes))
      }
    }
    manager.notify(GROUP_SUMMARY_TAG, groupSummaryId(group), builder.build())
  }

  /** The large icon bitmap, or null (unknown drawable, failed download): then there is none. */
  private fun loadLargeIcon(context: Context, source: LargeIcon?): Bitmap? = when (source) {
    null -> null
    is LargeIcon.Remote -> downloadBitmap(source.url)
    is LargeIcon.Drawable -> drawableBitmap(context, source.name)
  }

  private fun drawableBitmap(context: Context, name: String): Bitmap? = try {
    @Suppress("DiscouragedApi")
    val id = context.resources.getIdentifier(name, "drawable", context.packageName)
    if (id == 0) {
      null
    } else {
      BitmapFactory.decodeResource(context.resources, id) ?: ContextCompat.getDrawable(context, id)?.let { drawable ->
        // Vector and other non-bitmap drawables: draw them at their size (or 256 px when unsized).
        val width = drawable.intrinsicWidth.takeIf { it > 0 } ?: 256
        val height = drawable.intrinsicHeight.takeIf { it > 0 } ?: 256
        val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
        drawable.setBounds(0, 0, width, height)
        drawable.draw(Canvas(bitmap))
        bitmap
      }
    }
  } catch (e: Exception) {
    null
  }

  private fun openIntent(context: Context, data: Map<String, String>, title: String?, body: String?, tag: String, actionId: String?, slot: Int): PendingIntent {
    val launch = context.packageManager.getLaunchIntentForPackage(context.packageName) ?: Intent().setPackage(context.packageName)
    launch.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
    launch.putExtra(EXTRA_OPEN, true)
    launch.putExtra(EXTRA_TAG, tag)
    launch.putExtra(EXTRA_TITLE, title)
    launch.putExtra(EXTRA_BODY, body)
    if (actionId != null) launch.putExtra(EXTRA_ACTION, actionId)
    launch.putExtra(EXTRA_DATA, Bundle().apply { data.forEach { (k, v) -> putString(k, v) } })
    val requestCode = (tag.hashCode() * 31) + slot
    return PendingIntent.getActivity(context, requestCode, launch, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
  }

  /**
   * An activity intent that came from a Pushee notification: either one the SDK built (foreground)
   * or the system-shown notification of a background push, whose intent extras carry the FCM
   * `data` map (with `pushee_id`). Each intent is reported once.
   */
  fun openedEvent(context: Context, intent: Intent?): Map<String, Any?>? {
    val extras = intent?.extras ?: return null
    if (extras.getBoolean(EXTRA_CONSUMED, false)) return null

    val event: Map<String, Any?> = if (extras.getBoolean(EXTRA_OPEN, false)) {
      val dataBundle = extras.getBundle(EXTRA_DATA) ?: Bundle()
      extras.getString(EXTRA_TAG)?.let { NotificationManagerCompat.from(context).cancel(it, NOTIFICATION_ID) }
      mapOf(
        "payload" to bundleStrings(dataBundle),
        "title" to extras.getString(EXTRA_TITLE),
        "body" to extras.getString(EXTRA_BODY),
        "actionId" to extras.getString(EXTRA_ACTION),
      )
    } else if (extras.getString("pushee_id") != null) {
      mapOf("payload" to bundleStrings(extras), "title" to null, "body" to null, "actionId" to null)
    } else {
      return null
    }
    intent.putExtra(EXTRA_CONSUMED, true)
    return event
  }

  private fun bundleStrings(bundle: Bundle): Map<String, String> {
    val out = HashMap<String, String>()
    for (key in bundle.keySet()) {
      val value = bundle.getString(key) ?: continue
      out[key] = value
    }
    return out
  }

  private fun downloadBitmap(url: String): Bitmap? {
    if (!url.startsWith("https://")) return null
    var connection: HttpURLConnection? = null
    return try {
      connection = (URL(url).openConnection() as HttpURLConnection).apply {
        connectTimeout = 5_000
        readTimeout = 8_000
        instanceFollowRedirects = true
      }
      if (connection.responseCode !in 200..299) null else connection.inputStream.use { BitmapFactory.decodeStream(it) }
    } catch (e: Exception) {
      null
    } finally {
      connection?.disconnect()
    }
  }

  private fun smallIcon(context: Context): Int {
    val fromMeta = metaData(context)?.getInt(ICON_META, 0) ?: 0
    return if (fromMeta != 0) fromMeta else context.applicationInfo.icon
  }

  private fun metaData(context: Context): Bundle? = try {
    context.packageManager.getApplicationInfo(context.packageName, PackageManager.GET_META_DATA).metaData
  } catch (e: Exception) {
    null
  }
}
