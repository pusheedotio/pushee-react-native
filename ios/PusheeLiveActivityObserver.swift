#if canImport(ActivityKit)
import ActivityKit
import Foundation

/// Observes ActivityKit for `PusheeLiveActivityAttributes`, like `Pushee.setupDefault()` of the native Swift
/// SDK, and reports what the cross-platform layer must register over HTTP (tokens as lowercase hex):
///
/// - `pushToStartToken` `{activityType, token}` (iOS 17.2+),
/// - `liveActivityToken` `{activityId, activityType, token}` for each activity that carries a Pushee activity
///   id (`pushee.activity_id`, set by Pushee for activities it starts with a push),
/// - `liveActivityEnded` `{activityId}` when such an activity ended or was dismissed.
@available(iOS 16.1, *)
@MainActor
final class PusheeLiveActivityObserver {
    static let shared = PusheeLiveActivityObserver()

    private var started = false
    /// Pushee activity id -> system activity id of the activity followed under it.
    private var observed: [String: String] = [:]
    private var send: (([String: Any]) -> Void)?

    func start(send: @escaping ([String: Any]) -> Void) {
        self.send = send
        guard !started else { return }
        started = true

        if #available(iOS 17.2, *) {
            Task { @MainActor in
                if let token = Activity<PusheeLiveActivityAttributes>.pushToStartToken {
                    self.emitPushToStart(token)
                }
                for await token in Activity<PusheeLiveActivityAttributes>.pushToStartTokenUpdates {
                    self.emitPushToStart(token)
                }
            }
        }
        Task { @MainActor in
            for activity in Activity<PusheeLiveActivityAttributes>.activities {
                self.observe(activity)
            }
            for await activity in Activity<PusheeLiveActivityAttributes>.activityUpdates {
                self.observe(activity)
            }
        }
    }

    private func observe(_ activity: Activity<PusheeLiveActivityAttributes>) {
        guard let activityId = activity.attributes.pushee?.activityId else { return }
        guard !Self.isOver(activity.activityState) else { return }
        guard observed[activityId] != activity.id else { return }
        observed[activityId] = activity.id
        let systemId = activity.id
        let activityType = PusheeLiveActivityAttributes.activityType

        Task { @MainActor in
            if let token = activity.pushToken {
                self.emit(["type": "liveActivityToken", "activityId": activityId, "activityType": activityType, "token": Self.hex(token)])
            }
            for await token in activity.pushTokenUpdates {
                self.emit(["type": "liveActivityToken", "activityId": activityId, "activityType": activityType, "token": Self.hex(token)])
            }
        }
        Task { @MainActor in
            for await state in activity.activityStateUpdates where Self.isOver(state) {
                // A newer activity may have taken over the id meanwhile.
                if self.observed[activityId] == systemId {
                    self.observed[activityId] = nil
                    self.emit(["type": "liveActivityEnded", "activityId": activityId])
                }
                break
            }
        }
    }

    private func emitPushToStart(_ token: Data) {
        emit(["type": "pushToStartToken", "activityType": PusheeLiveActivityAttributes.activityType, "token": Self.hex(token)])
    }

    private func emit(_ event: [String: Any]) {
        send?(event)
    }

    private static func isOver(_ state: ActivityState) -> Bool {
        state == .ended || state == .dismissed
    }

    private static func hex(_ data: Data) -> String {
        data.map { String(format: "%02x", $0) }.joined()
    }
}
#endif
