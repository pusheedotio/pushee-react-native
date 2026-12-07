import ExpoModulesCore
import UIKit

/// Registered through `expo-module.config.json` (`appDelegateSubscribers`), so Expo's app delegate
/// forwards these callbacks without any change to the app's own AppDelegate.
public class PusheeAppDelegateSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    PusheeCore.shared.install()
    return true
  }

  public func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
    PusheeCore.shared.didRegister(deviceToken: deviceToken)
  }

  public func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
    // The error is not logged: it can describe the entitlement setup, never the token, but it is
    // of no use to end users either. JS logs "no push token yet".
    PusheeCore.shared.didFailToRegister()
  }

  /// A silent (background) Pushee push: delivered to the received listeners, nothing is shown.
  /// ExpoAppDelegate waits for every subscriber's completion and combines the results.
  public func application(
    _ application: UIApplication,
    didReceiveRemoteNotification userInfo: [AnyHashable: Any],
    fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
  ) {
    PusheeCore.shared.didReceiveRemoteNotification(userInfo, completionHandler: completionHandler)
  }
}
