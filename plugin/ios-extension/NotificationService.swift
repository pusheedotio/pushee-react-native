// Pushee Notification Service Extension. Copied into ios/PusheeNotificationService by the
// @pushee/react-native-expo config plugin on every prebuild: edit the copy in the package, not here.
//
// iOS runs it for pushes with `mutable-content: 1`, which Pushee sets whenever a push has an image
// or action buttons, or a badge increment (contract, "iOS (APNs)"). It has four jobs:
//   1. attach `pushee.image`,
//   2. build the action buttons from `pushee.actions` (the payload has no `aps.category`),
//   3. apply `pushee.badge_increment` to the badge count kept in the App Group (`aps.badge` is
//      recorded as the new count), and set the notification's badge,
//   4. report `received`, with a short timeout (the extension has about 30 seconds).
// It uses system frameworks only, so it needs no CocoaPods target.

import CryptoKit
import Foundation
import Security
import UserNotifications

// Keep in sync with ios/PusheeShared.swift in the package.
private enum Shared {
  static let appGroupInfoKey = "PusheeAppGroup"
  static let keychainGroupInfoKey = "PusheeKeychainGroup"
  static let keychainService = "io.pushee.extension"
  static let secretAccount = "device_secret"
  static let appKeyDefaultsKey = "pushee.app_key"
  static let subscriberIdDefaultsKey = "pushee.subscriber_id"
  static let sendingBlockedDefaultsKey = "pushee.sending_blocked"
  static let badgeCountDefaultsKey = "pushee.badgeCount"
}

final class NotificationService: UNNotificationServiceExtension {
  private var contentHandler: ((UNNotificationContent) -> Void)?
  private var bestAttempt: UNMutableNotificationContent?
  private let lock = NSLock()
  private var delivered = false

  override func didReceive(_ request: UNNotificationRequest, withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
    self.contentHandler = contentHandler
    guard let content = request.content.mutableCopy() as? UNMutableNotificationContent else {
      contentHandler(request.content)
      return
    }
    bestAttempt = content

    if let badge = Self.applyBadge(userInfo: content.userInfo) {
      content.badge = NSNumber(value: badge)
    }

    guard let pushee = content.userInfo["pushee"] as? [String: Any], let notificationId = pushee["id"] as? String else {
      deliver()
      return
    }

    let group = DispatchGroup()

    if let actions = Self.actions(pushee["actions"]), !actions.isEmpty {
      group.enter()
      Self.registerCategory(for: actions) { identifier in
        content.categoryIdentifier = identifier
        group.leave()
      }
    }

    if let image = pushee["image"] as? String, let url = URL(string: image), url.scheme == "https" {
      group.enter()
      Self.downloadAttachment(url) { attachment in
        if let attachment { content.attachments = [attachment] }
        group.leave()
      }
    }

    group.enter()
    Self.reportReceived(notificationId: notificationId) { group.leave() }

    group.notify(queue: .main) { [weak self] in self?.deliver() }
  }

  override func serviceExtensionTimeWillExpire() {
    deliver()
  }

  private func deliver() {
    lock.lock()
    defer { lock.unlock() }
    guard !delivered, let handler = contentHandler, let content = bestAttempt else { return }
    delivered = true
    handler(content)
  }

  // MARK: - Badge

  /// The badge a push asks for: `pushee.badge_increment` (may be negative) added to the stored count,
  /// never below 0; else `aps.badge` recorded as the count. Nil when the push says nothing about the
  /// badge or there is no App Group. Same rules and key as the Swift SDK's `PusheeBadgeCount`.
  static func applyBadge(userInfo: [AnyHashable: Any]) -> Int? {
    guard let group = infoString(Shared.appGroupInfoKey), let defaults = UserDefaults(suiteName: group) else { return nil }
    let pushee = userInfo["pushee"] as? [String: Any]
    let aps = userInfo["aps"] as? [String: Any]
    guard let count = badgeCount(current: defaults.integer(forKey: Shared.badgeCountDefaultsKey), increment: integer(pushee?["badge_increment"]), badge: integer(aps?["badge"])) else {
      return nil
    }
    defaults.set(count, forKey: Shared.badgeCountDefaultsKey)
    return count
  }

  /// Pure badge arithmetic: the increment wins over `aps.badge`; the result is never below 0 and
  /// saturates instead of overflowing.
  static func badgeCount(current: Int, increment: Int?, badge: Int?) -> Int? {
    if let increment {
      let (sum, overflow) = max(0, current).addingReportingOverflow(increment)
      return overflow ? (increment > 0 ? Int.max : 0) : max(0, sum)
    }
    if let badge { return max(0, badge) }
    return nil
  }

  static func integer(_ value: Any?) -> Int? {
    if let number = value as? NSNumber { return number.intValue }
    if let string = value as? String { return Int(string) }
    return nil
  }

  // MARK: - Action buttons

  static func actions(_ value: Any?) -> [(id: String, title: String)]? {
    guard let list = value as? [[String: Any]] else { return nil }
    return list.compactMap { item in
      guard let id = item["id"] as? String, let title = item["title"] as? String, !id.isEmpty, !title.isEmpty else { return nil }
      return (id, title)
    }
  }

  /// One category per distinct set of buttons: `pushee_` + a hash of the ids and titles. The action
  /// identifiers are the Pushee action ids, so the app reports them as `action` on `clicked`.
  static func categoryIdentifier(for actions: [(id: String, title: String)]) -> String {
    let key = actions.map { "\($0.id)\u{1F}\($0.title)" }.joined(separator: "\u{1E}")
    let digest = SHA256.hash(data: Data(key.utf8))
    return "pushee_" + digest.prefix(8).map { String(format: "%02x", $0) }.joined()
  }

  static func registerCategory(for actions: [(id: String, title: String)], completion: @escaping (String) -> Void) {
    let identifier = categoryIdentifier(for: actions)
    let center = UNUserNotificationCenter.current()
    center.getNotificationCategories { existing in
      if existing.contains(where: { $0.identifier == identifier }) {
        completion(identifier)
        return
      }
      let buttons = actions.prefix(3).map { UNNotificationAction(identifier: $0.id, title: $0.title, options: [.foreground]) }
      let category = UNNotificationCategory(identifier: identifier, actions: Array(buttons), intentIdentifiers: [], options: [])
      // setNotificationCategories replaces the whole set: keep the app's own categories.
      center.setNotificationCategories(existing.union([category]))
      completion(identifier)
    }
  }

  // MARK: - Image

  static func downloadAttachment(_ url: URL, completion: @escaping (UNNotificationAttachment?) -> Void) {
    let config = URLSessionConfiguration.ephemeral
    config.timeoutIntervalForRequest = 15
    config.timeoutIntervalForResource = 20
    URLSession(configuration: config).downloadTask(with: url) { location, response, _ in
      guard let location, let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
        completion(nil)
        return
      }
      let ext = fileExtension(url: url, mimeType: http.mimeType)
      let target = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + "." + ext)
      do {
        try FileManager.default.moveItem(at: location, to: target)
        completion(try UNNotificationAttachment(identifier: "pushee-image", url: target, options: nil))
      } catch {
        completion(nil)
      }
    }.resume()
  }

  /// iOS picks the attachment type from the file extension.
  static func fileExtension(url: URL, mimeType: String?) -> String {
    switch mimeType {
    case "image/png": return "png"
    case "image/gif": return "gif"
    case "image/jpeg", "image/jpg": return "jpg"
    case "image/heic": return "heic"
    case "image/webp": return "webp"
    default:
      let ext = url.pathExtension.lowercased()
      return ["png", "gif", "jpg", "jpeg", "heic", "webp"].contains(ext) ? ext : "jpg"
    }
  }

  // MARK: - received

  static func reportReceived(notificationId: String, completion: @escaping () -> Void) {
    guard
      let group = infoString(Shared.appGroupInfoKey),
      let defaults = UserDefaults(suiteName: group),
      // Privacy consent required and missing (or revoked) in the app: report nothing.
      !defaults.bool(forKey: Shared.sendingBlockedDefaultsKey),
      let appKey = defaults.string(forKey: Shared.appKeyDefaultsKey),
      let subscriberId = defaults.string(forKey: Shared.subscriberIdDefaultsKey),
      let secret = readSecret(),
      let url = URL(string: "https://pushee.io/api/v1/sdk/events")
    else {
      // Not registered yet, or the app has not shared its credentials: nothing to report.
      completion()
      return
    }
    var request = URLRequest(url: url, timeoutInterval: 8)
    request.httpMethod = "POST"
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    request.setValue(appKey, forHTTPHeaderField: "X-Pushee-App-Key")
    request.setValue(secret, forHTTPHeaderField: "X-Pushee-Device-Secret")
    request.httpBody = try? JSONSerialization.data(withJSONObject: [
      "subscriber": subscriberId,
      "notification": notificationId,
      "type": "received",
    ])
    let config = URLSessionConfiguration.ephemeral
    config.timeoutIntervalForRequest = 8
    config.timeoutIntervalForResource = 10
    // One attempt: an event that is lost is acceptable (contract rule 15). The response is not logged.
    URLSession(configuration: config).dataTask(with: request) { _, _, _ in completion() }.resume()
  }

  static func infoString(_ key: String) -> String? {
    guard let value = Bundle.main.object(forInfoDictionaryKey: key) as? String, !value.isEmpty, !value.contains("$(") else { return nil }
    return value
  }

  static func readSecret() -> String? {
    guard let accessGroup = infoString(Shared.keychainGroupInfoKey) else { return nil }
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: Shared.keychainService,
      kSecAttrAccount as String: Shared.secretAccount,
      kSecAttrAccessGroup as String: accessGroup,
      kSecMatchLimit as String: kSecMatchLimitOne,
      kSecReturnData as String: true,
    ]
    var item: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess, let data = item as? Data else { return nil }
    return String(data: data, encoding: .utf8)
  }
}
