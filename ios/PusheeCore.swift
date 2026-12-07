import ExpoModulesCore
import UIKit
import UserNotifications

/// Owns push handling on iOS: the APNs token (via the app delegate subscriber) and the
/// `UNUserNotificationCenter` delegate. Events reach JS through `PusheeModule`; while JS is not
/// listening yet (cold start from a tap) they are buffered and drained by `takePendingEvents`.
final class PusheeCore: NSObject, UNUserNotificationCenterDelegate {
  static let shared = PusheeCore()

  private let lock = NSLock()
  private weak var module: PusheeModule?
  private var buffer: [[String: Any]] = []
  private var token: String?
  private var tokenWaiters: [(String?) -> Void] = []
  private weak var previousDelegate: UNUserNotificationCenterDelegate?
  private var foregroundObserver: NSObjectProtocol?
  private static let maxBuffered = 50

  // MARK: - Setup

  /// Called from `application(_:didFinishLaunchingWithOptions:)`, before launch finishes, so a tap
  /// that launched the app is delivered to this delegate.
  func install() {
    let center = UNUserNotificationCenter.current()
    if center.delegate !== self {
      previousDelegate = center.delegate
      center.delegate = self
    }
    if foregroundObserver == nil {
      foregroundObserver = NotificationCenter.default.addObserver(
        forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main
      ) { [weak self] _ in
        self?.emit("onForeground", [:], buffered: false)
      }
    }
  }

  func attach(_ module: PusheeModule) {
    lock.lock()
    self.module = module
    lock.unlock()
  }

  func detach(_ module: PusheeModule) {
    lock.lock()
    if self.module === module { self.module = nil }
    lock.unlock()
  }

  func takePending() -> [[String: Any]] {
    lock.lock()
    defer { lock.unlock() }
    let pending = buffer
    buffer = []
    return pending
  }

  // MARK: - Token

  func didRegister(deviceToken: Data) {
    // Contract rule 8: lowercase hex of the token bytes.
    let hex = deviceToken.map { String(format: "%02x", $0) }.joined()
    lock.lock()
    let changed = token != hex
    token = hex
    let waiters = tokenWaiters
    tokenWaiters = []
    lock.unlock()
    waiters.forEach { $0(hex) }
    if changed { emit("onPushToken", ["token": hex], buffered: false) }
  }

  func didFailToRegister() {
    lock.lock()
    let waiters = tokenWaiters
    tokenWaiters = []
    lock.unlock()
    waiters.forEach { $0(nil) }
  }

  /// Registers for remote notifications (also without alert permission: iOS issues a token either
  /// way) and resolves with the token, or `nil` after a timeout.
  func requestToken(timeout: TimeInterval = 15, completion: @escaping (String?) -> Void) {
    lock.lock()
    if let token {
      lock.unlock()
      completion(token)
      return
    }
    // Each waiter sits in exactly one list snapshot (taken under the lock), so it runs once.
    tokenWaiters.append(completion)
    lock.unlock()
    DispatchQueue.main.async {
      UIApplication.shared.registerForRemoteNotifications()
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + timeout) { [weak self] in
      guard let self else { return }
      self.lock.lock()
      let pending = self.tokenWaiters
      self.tokenWaiters = []
      self.lock.unlock()
      pending.forEach { $0(nil) }
    }
  }

  // MARK: - Silent (background) pushes

  /// A Pushee push whose `aps` holds only `content-available: 1` (no alert) reaches JS as `received`
  /// (`silent: true` there). Pushes with an alert are reported by `willPresent` (foreground) or the
  /// Notification Service Extension instead, so they are not reported twice. The completion handler
  /// runs a few seconds later so JS can handle the push (and report `received`) before iOS
  /// suspends the app again.
  func didReceiveRemoteNotification(_ userInfo: [AnyHashable: Any], completionHandler: @escaping (UIBackgroundFetchResult) -> Void) {
    guard Self.isPushee(userInfo), Self.isSilent(userInfo) else {
      completionHandler(.noData)
      return
    }
    emit("onNotificationReceived", [
      "payload": Self.jsonSafe(userInfo) as? [String: Any] ?? [:],
      "title": NSNull(),
      "body": NSNull(),
      "actionId": NSNull(),
    ], buffered: true, kind: "received")
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.backgroundGrace) {
      completionHandler(.newData)
    }
  }

  private static let backgroundGrace: TimeInterval = 5

  /// `aps` with `content-available: 1` and no alert (contract, "Push options in the payload").
  static func isSilent(_ userInfo: [AnyHashable: Any]) -> Bool {
    guard let aps = userInfo["aps"] as? [String: Any], aps["alert"] == nil else { return false }
    return (aps["content-available"] as? NSNumber)?.intValue == 1
  }

  // MARK: - UNUserNotificationCenterDelegate

  func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    willPresent notification: UNNotification,
    withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
  ) {
    let userInfo = notification.request.content.userInfo
    guard Self.isPushee(userInfo) else {
      if let previous = previousDelegate, previous.responds(to: #selector(UNUserNotificationCenterDelegate.userNotificationCenter(_:willPresent:withCompletionHandler:))) {
        previous.userNotificationCenter?(center, willPresent: notification, withCompletionHandler: completionHandler)
      } else {
        completionHandler([.banner, .list, .sound])
      }
      return
    }
    // Foreground: the only place besides the Notification Service Extension where iOS lets us
    // report `received` (contract, "Reporting received on iOS").
    emit("onNotificationReceived", Self.event(notification, actionId: nil), buffered: true, kind: "received")
    completionHandler([.banner, .list, .sound])
  }

  func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    didReceive response: UNNotificationResponse,
    withCompletionHandler completionHandler: @escaping () -> Void
  ) {
    let userInfo = response.notification.request.content.userInfo
    guard Self.isPushee(userInfo) else {
      if let previous = previousDelegate, previous.responds(to: #selector(UNUserNotificationCenterDelegate.userNotificationCenter(_:didReceive:withCompletionHandler:))) {
        previous.userNotificationCenter?(center, didReceive: response, withCompletionHandler: completionHandler)
      } else {
        completionHandler()
      }
      return
    }
    switch response.actionIdentifier {
    case UNNotificationDismissActionIdentifier:
      break
    case UNNotificationDefaultActionIdentifier:
      emit("onNotificationOpened", Self.event(response.notification, actionId: nil), buffered: true, kind: "opened")
    default:
      emit("onNotificationOpened", Self.event(response.notification, actionId: response.actionIdentifier), buffered: true, kind: "opened")
    }
    completionHandler()
  }

  // MARK: - Live Activities

  /// Forwards an event of `PusheeLiveActivityObserver` (`type` = pushToStartToken, liveActivityToken or
  /// liveActivityEnded) to JS. Not buffered: the observer starts when JS calls `setupDefaultLiveActivities`,
  /// so JS is already listening.
  func emitLiveActivityEvent(_ event: [String: Any]) {
    var body = event
    let type = body.removeValue(forKey: "type") as? String
    switch type {
    case "pushToStartToken": emit("onPushToStartToken", body, buffered: false)
    case "liveActivityToken": emit("onLiveActivityToken", body, buffered: false)
    case "liveActivityEnded": emit("onLiveActivityEnded", body, buffered: false)
    default: break
    }
  }

  // MARK: - Helpers

  private func emit(_ name: String, _ body: [String: Any], buffered: Bool, kind: String? = nil) {
    lock.lock()
    let target = module
    if target == nil, buffered, let kind {
      var entry = body
      entry["kind"] = kind
      buffer.append(entry)
      if buffer.count > Self.maxBuffered { buffer.removeFirst(buffer.count - Self.maxBuffered) }
    }
    lock.unlock()
    target?.sendEvent(name, body)
  }

  static func isPushee(_ userInfo: [AnyHashable: Any]) -> Bool {
    (userInfo["pushee"] as? [String: Any])?["id"] is String
  }

  private static func event(_ notification: UNNotification, actionId: String?) -> [String: Any] {
    let content = notification.request.content
    return [
      "payload": jsonSafe(content.userInfo) as? [String: Any] ?? [:],
      "title": content.title.isEmpty ? NSNull() : content.title,
      "body": content.body.isEmpty ? NSNull() : content.body,
      "actionId": actionId ?? NSNull(),
    ]
  }

  /// `userInfo` as plain JSON types (string keys; strings, numbers, booleans, arrays, objects).
  static func jsonSafe(_ value: Any) -> Any {
    switch value {
    case let dict as [AnyHashable: Any]:
      var out: [String: Any] = [:]
      for (key, item) in dict {
        if let key = key as? String { out[key] = jsonSafe(item) }
      }
      return out
    case let list as [Any]:
      return list.map(jsonSafe)
    case is String, is NSNumber, is NSNull:
      return value
    default:
      return String(describing: value)
    }
  }
}
