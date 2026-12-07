// A copy of the types in sdks/swift/Sources/PusheeLiveActivities (PusheeJSONValue.swift and
// PusheeLiveActivityAttributes.swift). Keep them identical: ActivityKit matches an attributes type by its
// name (`attributes-type` of a push-to-start push) and decodes it with this Codable shape, so this plugin,
// the native Swift SDK and the app's widget extension must agree. The widget extension can link the Swift
// package's `PusheeLiveActivities` library or contain a copy of this file.
import Foundation
#if canImport(ActivityKit)
import ActivityKit
#endif

public enum PusheeJSONValue: Codable, Hashable, Sendable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case object([String: PusheeJSONValue])
    case array([PusheeJSONValue])
    case null

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let value = try? container.decode(Bool.self) {
            self = .bool(value)
        } else if let value = try? container.decode(Double.self) {
            self = .number(value)
        } else if let value = try? container.decode(String.self) {
            self = .string(value)
        } else if let value = try? container.decode([PusheeJSONValue].self) {
            self = .array(value)
        } else if let value = try? container.decode([String: PusheeJSONValue].self) {
            self = .object(value)
        } else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Not a JSON value")
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case let .string(value): try container.encode(value)
        case let .number(value): try container.encode(value)
        case let .bool(value): try container.encode(value)
        case let .object(value): try container.encode(value)
        case let .array(value): try container.encode(value)
        case .null: try container.encodeNil()
        }
    }

    // MARK: Accessors

    public var stringValue: String? {
        if case let .string(value) = self { return value }
        return nil
    }

    public var doubleValue: Double? {
        if case let .number(value) = self { return value }
        return nil
    }

    /// The number as an `Int` when it has no fractional part.
    public var intValue: Int? {
        guard case let .number(value) = self, value.rounded() == value, abs(value) < 9.0e15 else { return nil }
        return Int(value)
    }

    public var boolValue: Bool? {
        if case let .bool(value) = self { return value }
        return nil
    }

    public var objectValue: [String: PusheeJSONValue]? {
        if case let .object(value) = self { return value }
        return nil
    }

    public var arrayValue: [PusheeJSONValue]? {
        if case let .array(value) = self { return value }
        return nil
    }

    public var isNull: Bool { self == .null }

    /// `value["key"]` on an object; nil for anything else or a missing key.
    public subscript(key: String) -> PusheeJSONValue? { objectValue?[key] }

    /// `value[0]` on an array; nil for anything else or an index out of range.
    public subscript(index: Int) -> PusheeJSONValue? {
        guard let array = arrayValue, array.indices.contains(index) else { return nil }
        return array[index]
    }
}

extension PusheeJSONValue: ExpressibleByStringLiteral {
    public init(stringLiteral value: String) { self = .string(value) }
}

extension PusheeJSONValue: ExpressibleByIntegerLiteral {
    public init(integerLiteral value: Int) { self = .number(Double(value)) }
}

extension PusheeJSONValue: ExpressibleByFloatLiteral {
    public init(floatLiteral value: Double) { self = .number(value) }
}

extension PusheeJSONValue: ExpressibleByBooleanLiteral {
    public init(booleanLiteral value: Bool) { self = .bool(value) }
}

extension PusheeJSONValue: ExpressibleByArrayLiteral {
    public init(arrayLiteral elements: PusheeJSONValue...) { self = .array(elements) }
}

extension PusheeJSONValue: ExpressibleByDictionaryLiteral {
    public init(dictionaryLiteral elements: (String, PusheeJSONValue)...) {
        self = .object(Dictionary(elements, uniquingKeysWith: { _, last in last }))
    }
}

extension PusheeJSONValue: ExpressibleByNilLiteral {
    public init(nilLiteral: ()) { self = .null }
}

public struct PusheeLiveActivityAttributeData: Codable, Hashable, Sendable {
    /// The Pushee activity id (`^[A-Za-z0-9._:-]{1,128}$`).
    public var activityId: String

    public init(activityId: String) {
        self.activityId = activityId
    }

    enum CodingKeys: String, CodingKey {
        case activityId = "activity_id"
    }
}

/// Adopt this in your own `ActivityAttributes` type so activities started by Pushee (push-to-start) are
/// registered automatically:
///
/// ```swift
/// struct DeliveryAttributes: ActivityAttributes, PusheeActivityAttributes {
///     struct ContentState: Codable, Hashable { var eta: Date }
///     var orderId: String
///     var pushee: PusheeLiveActivityAttributeData?
/// }
/// ```
///
/// The property must be called `pushee` (it is decoded from the `pushee` key of the attributes JSON) and must
/// be optional: activities your app starts itself do not have it.
public protocol PusheeActivityAttributes {
    var pushee: PusheeLiveActivityAttributeData? { get }
}

/// A ready-made attributes type for apps that do not want their own: free-form `data` for the static
/// attributes and for the content state. Its activity type (the name used in the Pushee API) is
/// `PusheeLiveActivityAttributes`.
public struct PusheeLiveActivityAttributes: PusheeActivityAttributes, Codable, Hashable, Sendable {
    public struct ContentState: Codable, Hashable, Sendable {
        public var data: [String: PusheeJSONValue]

        public init(data: [String: PusheeJSONValue] = [:]) {
            self.data = data
        }

        /// Missing `data` decodes as empty, so a push with `"content-state": {}` is still valid.
        public init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            data = try container.decodeIfPresent([String: PusheeJSONValue].self, forKey: .data) ?? [:]
        }

        enum CodingKeys: String, CodingKey { case data }
    }

    public var data: [String: PusheeJSONValue]
    public var pushee: PusheeLiveActivityAttributeData?

    public init(data: [String: PusheeJSONValue] = [:], pushee: PusheeLiveActivityAttributeData? = nil) {
        self.data = data
        self.pushee = pushee
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        data = try container.decodeIfPresent([String: PusheeJSONValue].self, forKey: .data) ?? [:]
        pushee = try container.decodeIfPresent(PusheeLiveActivityAttributeData.self, forKey: .pushee)
    }

    enum CodingKeys: String, CodingKey { case data, pushee }

    /// The activity type to use in the Pushee API for this attributes type.
    public static let activityType = "PusheeLiveActivityAttributes"
}

#if canImport(ActivityKit)
@available(iOS 16.1, *)
extension PusheeLiveActivityAttributes: ActivityAttributes {}
#endif
