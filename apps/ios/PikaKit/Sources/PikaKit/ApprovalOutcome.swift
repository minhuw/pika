import Foundation

public enum ApprovalAction: String, Equatable, Sendable {
    case approve
    case deny
}

/// Every state an approval item can hold after the owner acts on it (section F).
public enum ApprovalOutcomeKind: Equatable, Sendable {
    case running
    case approved
    case denied
    case expired(atMs: Int64?)
    case cancelled
    case resultUnknown
    case phoneCannotApprove(code: String?)
    case notApproved(code: String?)
    case notDenied(code: String?)
    case deliveryUnconfirmed(
        action: ApprovalAction,
        canRetryApprove: Bool,
        canRetryDeny: Bool,
        offersCheckAgain: Bool
    )
    case gone
}

/// The outcome shown on the detail/review screen and in the Needs you list after an action.
/// `detail` holds only the server's fixed `outcome` sentence or refusal reason — never a tool result.
public struct ApprovalOutcome: Equatable, Sendable {
    public let kind: ApprovalOutcomeKind
    public let detail: String?

    public init(kind: ApprovalOutcomeKind, detail: String? = nil) {
        self.kind = kind
        self.detail = detail
    }

    public var isTerminal: Bool {
        switch kind {
        case .approved, .denied, .expired, .cancelled, .resultUnknown, .gone:
            return true
        case .running, .phoneCannotApprove, .notApproved, .notDenied, .deliveryUnconfirmed:
            return false
        }
    }

    public var offersCheckAgain: Bool {
        if case .deliveryUnconfirmed(_, _, _, let offersCheckAgain) = kind {
            return offersCheckAgain
        }
        return false
    }

    public var canRetryApprove: Bool {
        switch kind {
        case .deliveryUnconfirmed(_, let canRetryApprove, _, _):
            return canRetryApprove
        case .notApproved(let code):
            return Self.isRetryableNotApproved(code)
        default:
            return false
        }
    }

    public var canRetryDeny: Bool {
        switch kind {
        case .phoneCannotApprove, .notApproved, .notDenied:
            return true
        case .deliveryUnconfirmed(_, _, let canRetryDeny, _):
            return canRetryDeny
        default:
            return false
        }
    }

    public func headline(calendar: Calendar = .current) -> String {
        switch kind {
        case .running:
            return "Running"
        case .approved:
            return "Approved"
        case .denied:
            return "Denied"
        case .expired(let atMs):
            if let atMs { return TimeText.expiredAt(atMs, calendar: calendar) }
            return "Expired"
        case .cancelled:
            return "Cancelled"
        case .resultUnknown:
            return "Result unknown"
        case .phoneCannotApprove:
            return "Approve this on a computer"
        case .notApproved:
            return "Not approved"
        case .notDenied:
            return "Not denied"
        case .deliveryUnconfirmed:
            return "Delivery unconfirmed"
        case .gone:
            return "This item is gone"
        }
    }

    private static func isRetryableNotApproved(_ code: String?) -> Bool {
        switch code {
        case "approval_check_unavailable", "destination_unavailable",
             "cloud_conv_drain_mode", "conversation_initializing":
            return true
        default:
            return false
        }
    }
}

/// Decision produced immediately after an approve or deny HTTP call.
public struct ApprovalClassification: Equatable, Sendable {
    public let outcome: ApprovalOutcome
    public let readDetailNow: Bool
    public let pollForSettlement: Bool
    /// True when `outcome.detail` already holds an authoritative server-provided message
    /// (such as `409 destination_changed` / `destination_not_recorded`) that must not be replaced
    /// by a shorter fallback after syncing `GET /api/v1/attention/:id`.
    public let preserveOutcomeDetail: Bool

    public init(
        outcome: ApprovalOutcome,
        readDetailNow: Bool = false,
        pollForSettlement: Bool = false,
        preserveOutcomeDetail: Bool = false
    ) {
        self.outcome = outcome
        self.readDetailNow = readDetailNow
        self.pollForSettlement = pollForSettlement
        self.preserveOutcomeDetail = preserveOutcomeDetail
    }
}

/// Pure classifier implementing every Approve and Deny row of section F.
public enum ApprovalOutcomeClassifier {
    /// Codes that prove the approve command was refused before the call could be claimed.
    private static let definiteNotApprovedCodes: Set<String> = [
        "approval_check_unavailable",
        "destination_unavailable",
        "cloud_conv_drain_mode",
        "forbidden",
        "conversation_initializing",
        "conversation_sealed",
        "conversation_released",
        "conversation_deleted",
        "cloud_conv_disabled",
        "unsupported_cloud_uid",
        "bad_request",
        "payload_too_large",
        "approval_owned_by_conversation_do",
        "approval_binding_mismatch",
        "approval_not_found",
        "not_found",
    ]

    public static func classifyApprove(
        _ result: ApproveResult,
        expiresAtMs: Int64?
    ) -> ApprovalClassification {
        switch result {
        case .executing:
            return ApprovalClassification(
                outcome: ApprovalOutcome(kind: .running, detail: nil),
                pollForSettlement: true
            )
        case .settled(let reply):
            if reply.state == "executing" {
                return ApprovalClassification(
                    outcome: ApprovalOutcome(kind: .running, detail: nil),
                    pollForSettlement: true
                )
            }
            if let outcome = outcomeFromServerState(
                reply.state,
                outcomeSentence: reply.outcome,
                expiresAtMs: expiresAtMs
            ) {
                return ApprovalClassification(outcome: outcome)
            }
            return ApprovalClassification(
                outcome: ApprovalOutcome(
                    kind: .deliveryUnconfirmed(
                        action: .approve,
                        canRetryApprove: false,
                        canRetryDeny: false,
                        offersCheckAgain: false
                    ),
                    detail: nil
                ),
                pollForSettlement: true
            )
        }
    }

    public static func classifyApproveError(
        _ error: PikaAPIError,
        expiresAtMs: Int64?
    ) -> ApprovalClassification {
        switch error {
        case .http(let status, let code, let state, let reason, let message, _):
            let serverMessage = clean(message)
            if status == 409, code == "phone_cannot_approve" {
                let effectiveCode = reason ?? code
                return ApprovalClassification(
                    outcome: ApprovalOutcome(
                        kind: .phoneCannotApprove(code: effectiveCode),
                        detail: ApprovalRefusalText.message(for: effectiveCode)
                    )
                )
            }
            if status == 409, code == "destination_changed" || code == "destination_not_recorded" {
                return ApprovalClassification(
                    outcome: ApprovalOutcome(
                        kind: .cancelled,
                        detail: serverMessage ?? ApprovalRefusalText.message(for: code)
                    ),
                    readDetailNow: true,
                    pollForSettlement: false,
                    preserveOutcomeDetail: serverMessage != nil
                )
            }
            if status == 409, let state, !state.isEmpty {
                if state == "executing" {
                    return ApprovalClassification(
                        outcome: ApprovalOutcome(kind: .running, detail: nil),
                        readDetailNow: false,
                        pollForSettlement: true
                    )
                }
                if let outcome = outcomeFromServerState(
                    state,
                    outcomeSentence: nil,
                    expiresAtMs: expiresAtMs
                ) {
                    return ApprovalClassification(
                        outcome: outcome,
                        readDetailNow: true,
                        pollForSettlement: false
                    )
                }
            }
            if status == 403 {
                let effectiveCode = code ?? "forbidden"
                return ApprovalClassification(
                    outcome: ApprovalOutcome(
                        kind: .notApproved(code: effectiveCode),
                        detail: ApprovalRefusalText.message(for: effectiveCode)
                    )
                )
            }
            if let code, definiteNotApprovedCodes.contains(code) {
                let detailText: String
                if code == "destination_unavailable", let serverMessage {
                    detailText = serverMessage
                } else {
                    detailText = ApprovalRefusalText.message(for: code)
                }
                return ApprovalClassification(
                    outcome: ApprovalOutcome(
                        kind: .notApproved(code: code),
                        detail: detailText
                    )
                )
            }
            // 502, 504, other 5xx or ambiguous 4xx: never assume it did or didn't run.
            return ApprovalClassification(
                outcome: ApprovalOutcome(
                    kind: .deliveryUnconfirmed(
                        action: .approve,
                        canRetryApprove: false,
                        canRetryDeny: false,
                        offersCheckAgain: false
                    ),
                    detail: nil
                ),
                pollForSettlement: true
            )
        case .offline, .transport, .invalidResponse, .redirected, .unauthorized:
            return ApprovalClassification(
                outcome: ApprovalOutcome(
                    kind: .deliveryUnconfirmed(
                        action: .approve,
                        canRetryApprove: false,
                        canRetryDeny: false,
                        offersCheckAgain: false
                    ),
                    detail: nil
                ),
                pollForSettlement: true
            )
        }
    }

    public static func classifyDeny(
        _ reply: DenyReply,
        expiresAtMs: Int64?
    ) -> ApprovalClassification {
        if reply.transitioned {
            // Section F: `200`, `transitioned: true` -> `Denied`, without a time.
            return ApprovalClassification(
                outcome: ApprovalOutcome(kind: .denied, detail: nil)
            )
        }
        if reply.state == "executing" {
            return ApprovalClassification(
                outcome: ApprovalOutcome(kind: .running, detail: nil),
                pollForSettlement: true
            )
        }
        if let outcome = outcomeFromServerState(
            reply.state,
            outcomeSentence: nil,
            expiresAtMs: expiresAtMs
        ) {
            return ApprovalClassification(
                outcome: outcome,
                readDetailNow: true
            )
        }
        return ApprovalClassification(
            outcome: ApprovalOutcome(
                kind: .deliveryUnconfirmed(
                    action: .deny,
                    canRetryApprove: false,
                    canRetryDeny: false,
                    offersCheckAgain: false
                ),
                detail: nil
            ),
            readDetailNow: true
        )
    }

    public static func classifyDenyError(_ error: PikaAPIError) -> ApprovalClassification {
        if case .http(let status, let code, let state, _, let message, _) = error {
            if status == 409, let state, !state.isEmpty {
                if state == "executing" {
                    return ApprovalClassification(
                        outcome: ApprovalOutcome(kind: .running, detail: nil),
                        pollForSettlement: true
                    )
                }
                if let outcome = outcomeFromServerState(
                    state,
                    outcomeSentence: nil,
                    expiresAtMs: nil
                ) {
                    return ApprovalClassification(
                        outcome: outcome,
                        readDetailNow: true
                    )
                }
            }
            if status == 403 || status == 404 || status == 409 || status == 410
                || (code.map { definiteNotApprovedCodes.contains($0) } ?? false) {
                let effectiveCode = code ?? defaultDenyRefusalCode(forStatus: status)
                let detailText = effectiveCode.map { ApprovalRefusalText.message(for: $0) }
                    ?? clean(message)
                    ?? ApprovalRefusalText.message(for: nil)
                return ApprovalClassification(
                    outcome: ApprovalOutcome(
                        kind: .notDenied(code: effectiveCode),
                        detail: detailText
                    )
                )
            }
        }
        return ApprovalClassification(
            outcome: ApprovalOutcome(
                kind: .deliveryUnconfirmed(
                    action: .deny,
                    canRetryApprove: false,
                    canRetryDeny: false,
                    offersCheckAgain: false
                ),
                detail: nil
            ),
            readDetailNow: true
        )
    }

    private static func defaultDenyRefusalCode(forStatus status: Int) -> String? {
        switch status {
        case 403: return "forbidden"
        case 404, 410: return "not_found"
        default: return nil
        }
    }

    /// Maps a terminal or executing server state string into its user-visible outcome.
    /// Returns nil for `open` or unrecognized states.
    public static func outcomeFromServerState(
        _ state: String,
        outcomeSentence: String?,
        expiresAtMs: Int64?
    ) -> ApprovalOutcome? {
        let sentence = clean(outcomeSentence)
        switch state {
        case "completed", "approved":
            return ApprovalOutcome(kind: .approved, detail: sentence)
        case "unknown":
            return ApprovalOutcome(
                kind: .resultUnknown,
                detail: sentence ?? "It may have run. The result is not known."
            )
        case "expired":
            return ApprovalOutcome(kind: .expired(atMs: expiresAtMs), detail: sentence)
        case "cancelled":
            return ApprovalOutcome(kind: .cancelled, detail: sentence)
        case "denied":
            return ApprovalOutcome(kind: .denied, detail: sentence)
        case "executing":
            return ApprovalOutcome(kind: .running, detail: nil)
        default:
            return nil
        }
    }

    /// Maps a fresh `GET /api/v1/attention/:id` reply to a terminal outcome when settled, or nil if
    /// still `open` or `executing`.
    public static func settledOutcome(from detail: AttentionItemDetailResponse) -> ApprovalOutcome? {
        let state = detail.call?.state ?? detail.item.state
        guard state != "open", state != "executing" else { return nil }
        let expiresAt = detail.call?.expiresAt ?? detail.item.expiresAt
        return outcomeFromServerState(
            state,
            outcomeSentence: detail.call?.outcome,
            expiresAtMs: expiresAt
        )
    }

    private static func clean(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
}
