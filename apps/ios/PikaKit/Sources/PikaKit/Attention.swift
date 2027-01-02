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

    public var boolValue: Bool? {
        if case .bool(let value) = self { return value }
        return nil
    }

    public var doubleValue: Double? {
        if case .number(let value) = self { return value }
        return nil
    }

    public var objectValue: [String: JSONValue]? {
        if case .object(let value) = self { return value }
        return nil
    }
}

/// One selectable option of a `bot_question` or `agent_question` (`crates/pika-backend/src/questions.rs`).
public struct QuestionOption: Codable, Equatable, Hashable, Sendable {
    public let label: String
    public let detail: String?

    public init(label: String, detail: String? = nil) {
        self.label = label
        self.detail = detail
    }
}

/// One question entry (1 to 3 per item) with 0 or 2 to 4 options.
public struct QuestionEntry: Codable, Equatable, Hashable, Sendable {
    public let question: String
    public let options: [QuestionOption]

    enum CodingKeys: String, CodingKey {
        case question
        case options
    }

    public init(question: String, options: [QuestionOption] = []) {
        self.question = question
        self.options = options
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.question = try container.decode(String.self, forKey: .question)
        self.options = try container.decodeIfPresent([QuestionOption].self, forKey: .options) ?? []
    }
}

/// Optional Bot Board item named by a question (`item: { no, title? }`).
public struct QuestionItemRef: Codable, Equatable, Hashable, Sendable {
    public let no: Int64
    public let title: String?

    public init(no: Int64, title: String? = nil) {
        self.no = no
        self.title = title
    }
}

/// The Agent and live online status behind an `agent_question` (`crates/pika-backend/src/questions.rs`).
public struct QuestionAgentRef: Codable, Equatable, Hashable, Sendable {
    public let nodeId: String
    public let agentId: String
    public let requestId: String
    public let name: String?
    public let online: Bool

    enum CodingKeys: String, CodingKey {
        case nodeId
        case agentId
        case requestId
        case name
        case online
    }

    public init(
        nodeId: String,
        agentId: String,
        requestId: String,
        name: String? = nil,
        online: Bool = false
    ) {
        self.nodeId = nodeId
        self.agentId = agentId
        self.requestId = requestId
        self.name = name
        self.online = online
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.nodeId = try container.decode(String.self, forKey: .nodeId)
        self.agentId = try container.decode(String.self, forKey: .agentId)
        self.requestId = try container.decode(String.self, forKey: .requestId)
        self.name = try container.decodeIfPresent(String.self, forKey: .name)
        self.online = try container.decodeIfPresent(Bool.self, forKey: .online) ?? false
    }
}

/// A crossed answer that lost the race on an `agent_question` (`unused: { answers, from?, cancelled? }`).
public struct QuestionUnusedAnswer: Codable, Equatable, Hashable, Sendable {
    public let answers: [String]
    public let from: String?
    public let cancelled: Bool

    enum CodingKeys: String, CodingKey {
        case answers
        case from
        case cancelled
    }

    public init(answers: [String] = [], from: String? = nil, cancelled: Bool = false) {
        self.answers = answers
        self.from = from
        self.cancelled = cancelled
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.answers = try container.decodeIfPresent([String].self, forKey: .answers) ?? []
        self.from = try container.decodeIfPresent(String.self, forKey: .from)
        self.cancelled = try container.decodeIfPresent(Bool.self, forKey: .cancelled) ?? false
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
    public let botId: String?
    public let nodeId: String?
    public let toolName: String?
    public let title: String?
    public let body: String?
    public let targetSummary: String?
    public let frozenPolicyTarget: JSONValue?
    public let metadata: JSONValue?
    public let resolution: String?
    public let createdAt: Int64
    public let expiresAt: Int64?
    public let resolvedAt: Int64?
    public let botName: String?
    public let questions: [QuestionEntry]?
    public let answers: [String]?
    public let answeredFrom: String?
    public let delivery: String?
    public let item: QuestionItemRef?
    public let agent: QuestionAgentRef?
    public let unused: QuestionUnusedAnswer?

    public var id: String { itemId }

    public init(
        itemId: String,
        kind: String,
        source: String = "pika",
        state: String = "open",
        attentionSeq: Int64,
        convId: String? = nil,
        botId: String? = nil,
        nodeId: String? = nil,
        toolName: String? = nil,
        title: String? = nil,
        body: String? = nil,
        targetSummary: String? = nil,
        frozenPolicyTarget: JSONValue? = nil,
        metadata: JSONValue? = nil,
        resolution: String? = nil,
        createdAt: Int64,
        expiresAt: Int64? = nil,
        resolvedAt: Int64? = nil,
        botName: String? = nil,
        questions: [QuestionEntry]? = nil,
        answers: [String]? = nil,
        answeredFrom: String? = nil,
        delivery: String? = nil,
        item: QuestionItemRef? = nil,
        agent: QuestionAgentRef? = nil,
        unused: QuestionUnusedAnswer? = nil
    ) {
        self.itemId = itemId
        self.kind = kind
        self.source = source
        self.state = state
        self.attentionSeq = attentionSeq
        self.convId = convId
        self.botId = botId
        self.nodeId = nodeId
        self.toolName = toolName
        self.title = title
        self.body = body
        self.targetSummary = targetSummary
        self.frozenPolicyTarget = frozenPolicyTarget
        self.metadata = metadata
        self.resolution = resolution
        self.createdAt = createdAt
        self.expiresAt = expiresAt
        self.resolvedAt = resolvedAt
        self.botName = botName
        self.questions = questions
        self.answers = answers
        self.answeredFrom = answeredFrom
        self.delivery = delivery
        self.item = item
        self.agent = agent
        self.unused = unused
    }

    /// Keeps the bot name the app already knows when a newer reply omits it (section E).
    public func preservingBotName(from previous: AttentionItem) -> AttentionItem {
        let current = botName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard current.isEmpty, let oldName = previous.botName else { return self }
        return AttentionItem(
            itemId: itemId,
            kind: kind,
            source: source,
            state: state,
            attentionSeq: attentionSeq,
            convId: convId,
            botId: botId,
            nodeId: nodeId,
            toolName: toolName,
            title: title,
            body: body,
            targetSummary: targetSummary,
            frozenPolicyTarget: frozenPolicyTarget,
            metadata: metadata,
            resolution: resolution,
            createdAt: createdAt,
            expiresAt: expiresAt,
            resolvedAt: resolvedAt,
            botName: oldName,
            questions: questions,
            answers: answers,
            answeredFrom: answeredFrom,
            delivery: delivery,
            item: item,
            agent: agent,
            unused: unused
        )
    }
}

/// The frozen destination record of an approval call (section D): never carries a digest.
public struct ApprovalDestination: Codable, Equatable, Sendable {
    public let serverId: String?
    public let url: String
    public let query: Bool

    public init(serverId: String? = nil, url: String, query: Bool = false) {
        self.serverId = serverId
        self.url = url
        self.query = query
    }
}

/// The `call` of `GET /api/v1/attention/:id` (section D). Never decodes or stores a tool result.
public struct ApprovalCall: Codable, Equatable, Sendable {
    public let approvalId: String
    public let conversationId: String
    public let botId: String?
    public let toolName: String
    public let state: String
    public let createdAt: Int64
    public let updatedAt: Int64
    public let expiresAt: Int64
    public let complete: Bool
    public let argsBytes: Int
    public let args: JSONValue?
    public let target: JSONValue?
    public let destination: ApprovalDestination?
    public let outcome: String?

    enum CodingKeys: String, CodingKey {
        case approvalId
        case conversationId
        case botId
        case toolName
        case state
        case createdAt
        case updatedAt
        case expiresAt
        case complete
        case argsBytes
        case args
        case target
        case destination
        case outcome
    }

    public init(
        approvalId: String,
        conversationId: String,
        botId: String? = nil,
        toolName: String,
        state: String,
        createdAt: Int64,
        updatedAt: Int64,
        expiresAt: Int64,
        complete: Bool,
        argsBytes: Int,
        args: JSONValue? = nil,
        target: JSONValue? = nil,
        destination: ApprovalDestination? = nil,
        outcome: String? = nil
    ) {
        self.approvalId = approvalId
        self.conversationId = conversationId
        self.botId = botId
        self.toolName = toolName
        self.state = state
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.expiresAt = expiresAt
        self.complete = complete
        self.argsBytes = argsBytes
        self.args = args
        self.target = target
        self.destination = destination
        self.outcome = outcome
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.approvalId = try container.decode(String.self, forKey: .approvalId)
        self.conversationId = try container.decode(String.self, forKey: .conversationId)
        self.botId = try container.decodeIfPresent(String.self, forKey: .botId)
        self.toolName = try container.decode(String.self, forKey: .toolName)
        self.state = try container.decode(String.self, forKey: .state)
        self.createdAt = try container.decode(Int64.self, forKey: .createdAt)
        self.updatedAt = try container.decode(Int64.self, forKey: .updatedAt)
        self.expiresAt = try container.decode(Int64.self, forKey: .expiresAt)
        // Section C: a missing `complete` counts as `false`.
        self.complete = try container.decodeIfPresent(Bool.self, forKey: .complete) ?? false
        self.argsBytes = try container.decodeIfPresent(Int.self, forKey: .argsBytes) ?? 0
        self.args = try container.decodeIfPresent(JSONValue.self, forKey: .args)
        self.target = try container.decodeIfPresent(JSONValue.self, forKey: .target)
        self.destination = try container.decodeIfPresent(ApprovalDestination.self, forKey: .destination)
        self.outcome = try container.decodeIfPresent(String.self, forKey: .outcome)
    }
}

/// Server-computed phone approval verdict (`phoneApprove` in `GET /api/v1/attention/:id`).
public struct PhoneApprove: Codable, Equatable, Sendable {
    public let allowed: Bool
    public let code: String?

    public init(allowed: Bool, code: String? = nil) {
        self.allowed = allowed
        self.code = code
    }
}

/// `GET /api/v1/attention/:id` reply (section D).
public struct AttentionItemDetailResponse: Codable, Equatable, Sendable {
    public let item: AttentionItem
    public let call: ApprovalCall?
    public let phoneApprove: PhoneApprove

    public init(item: AttentionItem, call: ApprovalCall?, phoneApprove: PhoneApprove) {
        self.item = item
        self.call = call
        self.phoneApprove = phoneApprove
    }
}

/// `POST /api/v1/attention/:id/resolve` reply for `deny` on a `host_approval`.
public struct DenyReply: Codable, Equatable, Sendable {
    public let ok: Bool
    public let command: String
    public let approvalId: String
    public let state: String
    public let projRev: Int
    public let transitioned: Bool

    public init(
        ok: Bool,
        command: String,
        approvalId: String,
        state: String,
        projRev: Int,
        transitioned: Bool
    ) {
        self.ok = ok
        self.command = command
        self.approvalId = approvalId
        self.state = state
        self.projRev = projRev
        self.transitioned = transitioned
    }
}

/// Short `POST /api/v1/attention/:id/resolve` reply for `approve` (200 or 202).
/// Never decodes or stores a tool result.
public struct ApproveReply: Codable, Equatable, Sendable {
    public let ok: Bool
    public let approvalId: String
    public let state: String
    public let outcome: String?

    public init(ok: Bool, approvalId: String, state: String, outcome: String? = nil) {
        self.ok = ok
        self.approvalId = approvalId
        self.state = state
        self.outcome = outcome
    }
}

/// `POST /api/v1/attention/:id/resolve` reply for `answer` or `dismiss` on a question.
public struct AttentionResolveReply: Codable, Equatable, Sendable {
    public let ok: Bool
    public let attentionSeq: Int64
    public let item: AttentionItem
    public let noteId: String?
    public let alreadyResolved: Bool

    enum CodingKeys: String, CodingKey {
        case ok
        case attentionSeq
        case item
        case noteId
        case alreadyResolved
    }

    public init(
        ok: Bool,
        attentionSeq: Int64,
        item: AttentionItem,
        noteId: String? = nil,
        alreadyResolved: Bool = false
    ) {
        self.ok = ok
        self.attentionSeq = attentionSeq
        self.item = item
        self.noteId = noteId
        self.alreadyResolved = alreadyResolved
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = try container.decode(Bool.self, forKey: .ok)
        self.attentionSeq = try container.decode(Int64.self, forKey: .attentionSeq)
        self.item = try container.decode(AttentionItem.self, forKey: .item)
        self.noteId = try container.decodeIfPresent(String.self, forKey: .noteId)
        self.alreadyResolved = try container.decodeIfPresent(Bool.self, forKey: .alreadyResolved) ?? false
    }
}

/// Error JSON envelope from Edge (`details.state`, `details.reason`, `details.item`) or
/// `ConversationDO` (`state`).
public struct PhoneErrorReply: Codable, Equatable, Sendable {
    public struct Details: Codable, Equatable, Sendable {
        public let state: String?
        public let reason: String?
        public let item: AttentionItem?

        public init(state: String? = nil, reason: String? = nil, item: AttentionItem? = nil) {
            self.state = state
            self.reason = reason
            self.item = item
        }
    }

    public let error: String
    public let message: String?
    public let state: String?
    public let approvalId: String?
    public let details: Details?

    public var resolvedState: String? { state ?? details?.state }
    public var resolvedReason: String? { details?.reason }
    public var resolvedItem: AttentionItem? { details?.item }

    public init(
        error: String,
        message: String? = nil,
        state: String? = nil,
        approvalId: String? = nil,
        details: Details? = nil
    ) {
        self.error = error
        self.message = message
        self.state = state
        self.approvalId = approvalId
        self.details = details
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
    public static let agentQuestion = "agent_question"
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
    /// True for both Bot questions and Agent questions (`bot_question` and `agent_question`).
    public var isQuestion: Bool {
        kind == AttentionKind.botQuestion || kind == AttentionKind.agentQuestion
    }

    /// Effective question entries: `questions` when present and non-empty, else one legacy entry
    /// using `title` (falling back to `body` only when `title` is empty) so an old question with
    /// both `title` and `body` keeps showing both (`crates/pika-backend/src/questions.rs`).
    public var effectiveQuestions: [QuestionEntry] {
        if let questions, !questions.isEmpty {
            return questions
        }
        guard isQuestion else { return [] }
        let titleText = title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let bodyText = body?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let fallback = !titleText.isEmpty ? titleText : bodyText
        return [QuestionEntry(question: fallback, options: [])]
    }

    /// Non-empty labels of the first question's options, used for compact list rows.
    public var firstQuestionOptionLabels: [String] {
        guard isQuestion,
              let options = questions?.first?.options
        else { return [] }
        return options
            .map { $0.label.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }

    public var displayTitle: String {
        let trimmed = title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return trimmed.isEmpty ? kindLabel : trimmed
    }

    public var kindLabel: String {
        switch kind {
        case AttentionKind.hostApproval: return "Approval"
        case AttentionKind.botQuestion: return "Question"
        case AttentionKind.agentQuestion: return "Question from agent"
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
