import ExpoModulesCore
import UIKit
import UserNotifications

struct ExtensionCredentials: Record {
  @Field var appKey: String = ""
  @Field var subscriberId: String = ""
  @Field var deviceSecret: String = ""
}

final class ExtensionCredentialsException: GenericException<String>, @unchecked Sendable {
  override var reason: String { param }
}

public class PusheeModule: Module {
  public func definition() -> ModuleDefinition {
    Name("Pushee")

    Events(
      "onPushToken", "onNotificationReceived", "onNotificationOpened", "onForeground",
      "onLiveActivityToken", "onLiveActivityEnded", "onPushToStartToken"
    )

    OnCreate {
      PusheeCore.shared.install()
    }

    OnStartObserving {
      PusheeCore.shared.attach(self)
    }

    OnStopObserving {
      PusheeCore.shared.detach(self)
    }

    AsyncFunction("getDeviceInfo") { () -> [String: Any] in
      let region: String? = Locale.current.region?.identifier
      return [
        "platform": "ios",
        "appIdentifier": Bundle.main.bundleIdentifier ?? "",
        "timezone": TimeZone.current.identifier,
        "language": Locale.preferredLanguages.first ?? NSNull(),
        "country": (region?.count == 2 ? region : nil) ?? NSNull(),
        "apnsEnvironment": PusheeShared.apnsEnvironment(),
        // Sanitised in JS; an invalid value is not sent.
        "appVersion": (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? NSNull(),
        "osVersion": PusheeShared.osVersion(),
        "deviceModel": PusheeShared.deviceModel() ?? NSNull(),
      ]
    }

    AsyncFunction("getPermissionStatus") { (promise: Promise) in
      UNUserNotificationCenter.current().getNotificationSettings { settings in
        promise.resolve(Self.status(settings.authorizationStatus))
      }
    }

    AsyncFunction("requestPermission") { (promise: Promise) in
      let center = UNUserNotificationCenter.current()
      center.requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in
        center.getNotificationSettings { settings in
          promise.resolve(Self.status(settings.authorizationStatus))
        }
      }
    }

    AsyncFunction("getPushToken") { (promise: Promise) in
      PusheeCore.shared.requestToken { token in
        promise.resolve(token)
      }
    }

    // iOS cannot force a new APNs token (contract, Recovering from 401).
    AsyncFunction("deletePushToken") {}

    AsyncFunction("setExtensionCredentials") { (credentials: ExtensionCredentials) in
      do {
        try PusheeShared.store(
          appKey: credentials.appKey,
          subscriberId: credentials.subscriberId,
          deviceSecret: credentials.deviceSecret
        )
      } catch PusheeShared.Failure.notConfigured(let reason) {
        throw ExtensionCredentialsException(reason)
      } catch PusheeShared.Failure.keychain(let status) {
        throw ExtensionCredentialsException("Keychain write failed with status \(status).")
      }
    }

    // iOS 16.1+: observe ActivityKit for PusheeLiveActivityAttributes (push-to-start tokens from 17.2).
    // The tokens reach JS as events and JS registers them over HTTP.
    AsyncFunction("setupDefaultLiveActivities") { (promise: Promise) in
      #if canImport(ActivityKit)
      if #available(iOS 16.1, *) {
        Task { @MainActor in
          PusheeLiveActivityObserver.shared.start { event in
            PusheeCore.shared.emitLiveActivityEvent(event)
          }
          promise.resolve(nil)
        }
        return
      }
      #endif
      promise.reject("unsupported_platform", "Live Activities need iOS 16.1 or later")
    }

    AsyncFunction("setExtensionSendingBlocked") { (blocked: Bool) in
      do {
        try PusheeShared.setSendingBlocked(blocked)
      } catch PusheeShared.Failure.notConfigured(let reason) {
        throw ExtensionCredentialsException(reason)
      }
    }

    // Stores the count for the Notification Service Extension (`badge_increment` adds to it) and
    // sets the app icon badge (iOS 16+, the package's minimum).
    AsyncFunction("setBadgeCount") { (count: Int, promise: Promise) in
      let value = max(0, count)
      PusheeShared.setBadgeCount(value)
      UNUserNotificationCenter.current().setBadgeCount(value) { error in
        if let error {
          promise.reject("badge_failed", error.localizedDescription)
        } else {
          promise.resolve(nil)
        }
      }
    }

    AsyncFunction("takePendingEvents") { () -> [[String: Any]] in
      PusheeCore.shared.takePending()
    }
  }

  /// Contract rule 13: authorized, provisional and ephemeral count as enabled (mapped in JS).
  static func status(_ status: UNAuthorizationStatus) -> String {
    switch status {
    case .authorized: return "granted"
    case .denied: return "denied"
    case .provisional: return "provisional"
    case .ephemeral: return "ephemeral"
    case .notDetermined: return "notDetermined"
    @unknown default: return "denied"
    }
  }
}
