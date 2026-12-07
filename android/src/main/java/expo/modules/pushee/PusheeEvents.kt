package expo.modules.pushee

import java.lang.ref.WeakReference

/**
 * Bridge between the FirebaseMessagingService / launch intents and the JS module. Notification
 * events that happen while JS is not listening (cold start from a tap, a push before the bundle
 * loaded) are buffered and handed over by `takePendingEvents`.
 */
object PusheeEvents {
  private const val MAX_BUFFERED = 50
  private val lock = Any()
  private var module: WeakReference<PusheeModule>? = null
  private val buffer = ArrayList<Map<String, Any?>>()

  fun attach(target: PusheeModule) = synchronized(lock) { module = WeakReference(target) }

  fun detach(target: PusheeModule) = synchronized(lock) {
    if (module?.get() === target) module = null
  }

  fun takePending(): List<Map<String, Any?>> = synchronized(lock) {
    val pending = ArrayList(buffer)
    buffer.clear()
    pending
  }

  fun emitToken(token: String) {
    val target = synchronized(lock) { module?.get() }
    target?.sendEvent("onPushToken", mapOf("token" to token))
  }

  fun emitForeground() {
    val target = synchronized(lock) { module?.get() }
    target?.sendEvent("onForeground", emptyMap<String, Any?>())
  }

  fun emitReceived(body: Map<String, Any?>) = emitBuffered("onNotificationReceived", "received", body)

  fun emitOpened(body: Map<String, Any?>) = emitBuffered("onNotificationOpened", "opened", body)

  private fun emitBuffered(name: String, kind: String, body: Map<String, Any?>) {
    val target = synchronized(lock) {
      val current = module?.get()
      if (current == null) {
        buffer.add(body + ("kind" to kind))
        while (buffer.size > MAX_BUFFERED) buffer.removeAt(0)
      }
      current
    }
    target?.sendEvent(name, body)
  }
}
