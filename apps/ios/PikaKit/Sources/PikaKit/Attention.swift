import Foundation

/// Any JSON value, kept intact for fields whose shape the app does not own (`metadata`, `frozenPolicyTarget`).
public enum JSONValue: Codable, Equatable, Sendable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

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
        } else if let value = try? container.decode([JSONValue].self) {
            self = .array(value)
        } else if let value = try? container.decode([String: JSONValue].self) {
            self = .object(value)
        } else {
            throw DecodingError.dataCorruptedError(
                in: container,
                debugDescription: "Unsupported JSON value"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .null: try container.encodeNil()
        case .bool(let value): try container.encode(value)
        case .number(let value): try container.encode(value)
        case .string(let value): try container.encode(value)
        case .array(let value): try container.encode(value)
        case .object(let value): try container.encode(value)
        }
    }

    public var stringValue: String? {
        if case .string(let value) = self { return value }
        return nil
    }

    public var intValue: Int? {
        switch self {
        case .number(let value):
            guard value.isFinite, value.rounded() == value else { return nil }
            return Int(value)
        case .string(let value):
            return Int(value.trimmingCharacters(in: .whitespacesAndNewlines))
        default:
            return nil
        }
    }

    public var arrayValue: [JSONValue]? {
        if case .array(let value) = self { return value }
        return nil
    }

    public var objectValue: [String: JSONValue]? {
        if case .object(let value) = self { return value }
        return nil
    }
}

/// The subset of `AttentionItemView` (`docs/specs/phone/attention-list.json`) the app reads.
/// Unknown fields are ignored by `Codable` so a newer server stays readable.
public struct AttentionItem: Codable, Equatable, Sendable, Identifiable {
    public let itemId: String
    public let kind: String
    public let source: String
    public let state: String
    public let attentionSeq: Int64
    public let convId: String?
    public let title: String?
    public let body: String?
    public let metadata: JSONValue?
    public let resolution: String?
    public let createdAt: Int64
    public let expiresAt: Int64?
    public let botName: String?

    public var id: String { itemId }

    public init(
        itemId: String,
        kind: String,
        source: String = "pika",
        state: String = "open",
        attentionSeq: Int64,
        convId: String? = nil,
        title: String? = nil,
        body: String? = nil,
        metadata: JSONValue? = nil,
        resolution: String? = nil,
        createdAt: Int64,
        expiresAt: Int64? = nil,
        botName: String? = nil
    ) {
        self.itemId = itemId
        self.kind = kind
        self.source = source
        self.state = state
        self.attentionSeq = attentionSeq
        self.convId = convId
        self.title = title
        self.body = body
        self.metadata = metadata
        self.resolution = resolution
        self.createdAt = createdAt
        self.expiresAt = expiresAt
        self.botName = botName
    }
}

/// The closed tombstone of a page (`AttentionClosedView`).
public struct AttentionClosed: Codable, Equatable, Sendable {
    public let itemId: String
    public let kind: String
    public let closedState: String
    public let attentionSeq: Int64
    public let closedAt: Int64
    public let convId: String?
    public let botId: String?

    public init(
        itemId: String,
        kind: String,
        closedState: String,
        attentionSeq: Int64,
        closedAt: Int64,
        convId: String? = nil,
        botId: String? = nil
    ) {
        self.itemId = itemId
        self.kind = kind
        self.closedState = closedState
        self.attentionSeq = attentionSeq
        self.closedAt = closedAt
        self.convId = convId
        self.botId = botId
    }
}

/// `GET /api/v1/attention` reply (`AttentionListResponse`).
public struct AttentionListResponse: Codable, Equatable, Sendable {
    public let attentionSeq: Int64
    public let items: [AttentionItem]
    public let closed: [AttentionClosed]
    public let hasMore: Bool

    public init(
        attentionSeq: Int64,
        items: [AttentionItem],
        closed: [AttentionClosed] = [],
        hasMore: Bool
    ) {
        self.attentionSeq = attentionSeq
        self.items = items
        self.closed = closed
        self.hasMore = hasMore
    }
}

/// Canonical `AttentionItem.kind` values (`crates/pika-core/src/catalog/bots.rs`).
public enum AttentionKind {
    public static let hostApproval = "host_approval"
    public static let botQuestion = "bot_question"
    public static let botNeed = "bot_need"
    public static let botMemoryProposal = "bot_memory_proposal"
    public static let isolatedQuotaFull = "isolated_quota_full"
    public static let botPaused = "bot_paused"
    public static let botFailure = "bot_failure"
    public static let nodeOffline = "node_offline"
    public static let docProposal = "doc_proposal"
    public static let docMention = "doc_mention"
}

extension AttentionItem {
    /// A Board question (RFC-018 §3.2-3.4): only it carries `metadata.options` and the `Item N` label.
    public var isBoardQuestion: Bool {
        kind == AttentionKind.botQuestion
            && source == "pika"
            && convId == nil
            && itemId.hasPrefix("bot_item_ask:")
    }

    public var boardItemNo: String? {
        guard isBoardQuestion, let metadata = metadata?.objectValue else { return nil }
        if let number = metadata["itemNo"]?.intValue { return String(number) }
        if let text = metadata["itemNo"]?.stringValue {
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        }
        return nil
    }

    /// Up to four non-empty choices of a Board question; choices in any other question are ignored.
    public var options: [String] {
        guard isBoardQuestion,
              let values = metadata?.objectValue?["options"]?.arrayValue
        else { return [] }
        return Array(
            values
                .compactMap(\.stringValue)
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
                .prefix(4)
        )
    }

    public var displayTitle: String {
        let trimmed = title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return trimmed.isEmpty ? kindLabel : trimmed
    }

    public var kindLabel: String {
        switch kind {
        case AttentionKind.hostApproval: return "Approval"
        case AttentionKind.botQuestion: return "Question"
        case AttentionKind.botMemoryProposal: return "Memory"
        case AttentionKind.botNeed: return "Request"
        case AttentionKind.docProposal, AttentionKind.docMention: return "Document"
        case AttentionKind.botFailure: return "Failure"
        case AttentionKind.botPaused: return "Paused"
        case AttentionKind.nodeOffline: return "Offline"
        case AttentionKind.isolatedQuotaFull: return "Quota"
        default: return "Needs you"
        }
    }
}
