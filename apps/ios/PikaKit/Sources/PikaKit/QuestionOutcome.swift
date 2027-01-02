import Foundation

public enum QuestionAction: String, Equatable, Sendable {
    case answer
    case dismiss
}

/// Human-readable place where an answer was given (`bot-board-build.md` sections 8 and 11).
public enum QuestionPlaceText {
    public static func label(for place: String?) -> String {
        switch place?.trimmingCharacters(in: .whitespacesAndNewlines) {
        case "chat": return "Answered in the chat"
        case "needs_you": return "Answered in Needs you"
        case "bot_home": return "Answered in Bot Home"
        case "item": return "Answered on the item"
        case "agent": return "Answered at the Agent"
        case "bot": return "Answered by the Bot"
        case "phone": return "Answered on the phone"
        default: return "Answered"
        }
    }
}

/// Human-readable wake delivery label (`crates/pika-backend/src/questions.rs`).
public enum QuestionDeliveryText {
    public static func label(for delivery: String?) -> String? {
        switch delivery?.trimmingCharacters(in: .whitespacesAndNewlines) {
        case "pending": return "Sending"
        case "held": return "Bot is paused"
        case "failed": return "Not delivered"
        case "delivered", nil, "": return nil
        default: return nil
        }
    }
}

/// Human-readable refusal reasons for codes that prove nothing was sent (section 7 line 290).
public enum QuestionRefusalText {
    public static func message(for code: String?) -> String {
        switch code?.trimmingCharacters(in: .whitespacesAndNewlines) {
        case "answer_too_large":
            return "Your answer is too long."
        case "payload_too_large":
            return "The request was too large."
        case "bad_request":
            return "The server rejected this answer."
        case "forbidden":
            return "This iPhone is not allowed to perform this action."
        default:
            return ApprovalRefusalText.message(for: code)
        }
    }
}

/// Every state a `bot_question` or `agent_question` can hold after the owner acts or the server
/// updates it (`bot-board-build.md` sections 7 & 11 and `ios-design-v3.md` section F).
public enum QuestionOutcomeKind: Equatable, Sendable {
    case sent(answers: [String], delivery: String?)
    case dismissed(delivery: String?)
    case alreadyAnswered(
        winnerAnswers: [String]?,
        answeredFrom: String?,
        delivery: String?,
        ownDraft: [String]?
    )
    case closedElsewhere(state: String, ownDraft: [String]?)
    case unusedAnswer(
        winnerAnswers: [String],
        answeredFrom: String?,
        unusedAnswers: [String],
        unusedFrom: String?
    )
    case notSent(code: String?, detail: String)
    case deliveryUnconfirmed(
        action: QuestionAction,
        sentAnswers: [String]?,
        ownDraft: [String]?,
        offersCheckAgain: Bool,
        canRetry: Bool
    )
    case gone(ownDraft: [String]?)
}

public struct QuestionOutcome: Equatable, Sendable {
    public let kind: QuestionOutcomeKind

    public init(kind: QuestionOutcomeKind) {
        self.kind = kind
    }

    /// True when the server still reports `delivery == "pending"` and each list load must re-read
    /// the item once until delivery settles (delivered, held, failed, unused, or cancelled).
    public var isPendingDelivery: Bool {
        switch kind {
        case .sent(_, let delivery),
             .dismissed(let delivery),
             .alreadyAnswered(_, _, let delivery, _):
            return delivery == "pending"
        default:
            return false
        }
    }

    public var isTerminal: Bool {
        if isPendingDelivery {
            return false
        }
        switch kind {
        case .sent, .dismissed, .alreadyAnswered, .closedElsewhere, .unusedAnswer, .gone:
            return true
        case .notSent, .deliveryUnconfirmed:
            return false
        }
    }

    /// True when the card holds the owner's unsent or unused words with `Copy` and must stay
    /// across refreshes and restarts until the owner explicitly removes it.
    public var keepsCardUntilRemoved: Bool {
        isTerminal && ownDraft != nil
    }

    /// Answers originally sent by this phone, when recorded on the outcome.
    public var sentAnswers: [String]? {
        switch kind {
        case .sent(let answers, _):
            return answers
        case .deliveryUnconfirmed(_, let sent, _, _, _):
            return sent
        default:
            return nil
        }
    }

    public var offersCheckAgain: Bool {
        if case .deliveryUnconfirmed(_, _, _, let offers, _) = kind {
            return offers
        }
        return false
    }

    /// True when the owner can still edit their draft and tap `Answer` / `Dismiss`.
    public var allowsEditingAndRetry: Bool {
        switch kind {
        case .notSent:
            return true
        case .deliveryUnconfirmed(_, _, _, _, let canRetry):
            return canRetry
        default:
            return false
        }
    }

    public var ownDraft: [String]? {
        switch kind {
        case .alreadyAnswered(_, _, _, let draft),
             .closedElsewhere(_, let draft),
             .deliveryUnconfirmed(_, _, let draft, _, _),
             .gone(let draft):
            return draft
        case .unusedAnswer(_, _, let unused, _):
            return unused.isEmpty ? nil : unused
        case .sent, .dismissed, .notSent:
            return nil
        }
    }

    public var headline: String {
        switch kind {
        case .sent(_, let delivery):
            switch delivery {
            case "held": return "Bot is paused"
            case "failed": return "Not delivered"
            default: return "Sent"
            }
        case .dismissed:
            return "Dismissed"
        case .alreadyAnswered(let winnerAnswers, let answeredFrom, _, _):
            if (winnerAnswers ?? []).isEmpty {
                return QuestionPlaceText.label(for: answeredFrom ?? "chat")
            }
            return "Already answered"
        case .closedElsewhere(let state, _):
            switch state {
            case "dismissed": return "Dismissed"
            case "cancelled": return "Cancelled"
            case "expired": return "Expired"
            default: return "Closed"
            }
        case .unusedAnswer:
            return "Your answer was not used"
        case .notSent:
            return "Not sent"
        case .deliveryUnconfirmed:
            return "Delivery unconfirmed"
        case .gone:
            return "This item is gone"
        }
    }

    public var deliverySubtitle: String? {
        switch kind {
        case .sent(_, let delivery):
            return delivery == "pending" ? "Sending" : nil
        case .dismissed(let delivery):
            return delivery == "pending" ? "Sending" : nil
        case .alreadyAnswered(_, _, let delivery, _):
            return QuestionDeliveryText.label(for: delivery)
        default:
            return nil
        }
    }
}

public struct QuestionClassification: Equatable, Sendable {
    public let outcome: QuestionOutcome
    public let deleteDraft: Bool
    public let readDetailNow: Bool

    public init(
        outcome: QuestionOutcome,
        deleteDraft: Bool = false,
        readDetailNow: Bool = false
    ) {
        self.outcome = outcome
        self.deleteDraft = deleteDraft
        self.readDetailNow = readDetailNow
    }
}

/// Pure classifier implementing every Answer and Dismiss row of `bot-board-build.md` sections 7 & 11
/// and `ios-design-v3.md` section F against the real shapes in `crates/pika-backend/src/questions.rs`.
public enum QuestionOutcomeClassifier {
    /// Codes that prove nothing was sent for an answer (`bot-board-build.md` section 7 line 290).
    /// Approval-only codes (`conversation_initializing`, `conversation_sealed`, etc.) are NOT here.
    public static let definiteNotSentCodes: Set<String> = [
        "bad_request",
        "payload_too_large",
        "answer_too_large",
        "forbidden",
    ]

    public static func classifyAnswer(
        _ reply: AttentionResolveReply,
        sentAnswers: [String]
    ) -> QuestionClassification {
        classifyAnswer(reply, sentAnswers: sentAnswers, ownDraft: sentAnswers)
    }

    public static func classifyAnswer(
        _ reply: AttentionResolveReply,
        sentAnswers: [String],
        ownDraft: [String]?
    ) -> QuestionClassification {
        let item = reply.item
        let keptWords = nonEmpty(ownDraft)
        if let unused = item.unused, !unused.answers.isEmpty,
           let winner = item.answers, !winner.isEmpty {
            return QuestionClassification(
                outcome: QuestionOutcome(
                    kind: .unusedAnswer(
                        winnerAnswers: winner,
                        answeredFrom: item.answeredFrom,
                        unusedAnswers: unused.answers,
                        unusedFrom: unused.from
                    )
                ),
                deleteDraft: false
            )
        }

        if reply.alreadyResolved {
            if let winner = item.answers, !winner.isEmpty {
                if winner == sentAnswers {
                    return QuestionClassification(
                        outcome: QuestionOutcome(
                            kind: .sent(answers: winner, delivery: item.delivery)
                        ),
                        deleteDraft: true
                    )
                }
                return QuestionClassification(
                    outcome: QuestionOutcome(
                        kind: .alreadyAnswered(
                            winnerAnswers: winner,
                            answeredFrom: item.answeredFrom,
                            delivery: item.delivery,
                            ownDraft: keptWords
                        )
                    ),
                    deleteDraft: keptWords == nil
                )
            }
            if item.kind == AttentionKind.botQuestion && item.state == "resolved" {
                return QuestionClassification(
                    outcome: QuestionOutcome(
                        kind: .alreadyAnswered(
                            winnerAnswers: nil,
                            answeredFrom: item.answeredFrom ?? "chat",
                            delivery: nil,
                            ownDraft: keptWords
                        )
                    ),
                    deleteDraft: keptWords == nil
                )
            }
        }

        return QuestionClassification(
            outcome: QuestionOutcome(
                kind: .sent(answers: item.answers ?? sentAnswers, delivery: item.delivery)
            ),
            deleteDraft: true
        )
    }

    public static func classifyAnswerError(
        _ error: PikaAPIError,
        ownDraft: [String]?,
        sentAnswers: [String]? = nil
    ) -> QuestionClassification {
        let keptDraft = nonEmpty(ownDraft)
        let effectiveSent = sentAnswers ?? ownDraft
        if case .http(let status, let code, _, _, _, let detailsItem) = error {
            if status == 409, code == "already_answered" {
                if let detailsItem {
                    return classifyClosedItem(
                        detailsItem,
                        action: .answer,
                        sentAnswers: effectiveSent,
                        ownDraft: keptDraft,
                        effectiveDraftAnswers: nil,
                        defaultAlreadyAnswered: true
                    )
                }
                return QuestionClassification(
                    outcome: QuestionOutcome(
                        kind: .deliveryUnconfirmed(
                            action: .answer,
                            sentAnswers: effectiveSent,
                            ownDraft: keptDraft,
                            offersCheckAgain: false,
                            canRetry: false
                        )
                    ),
                    deleteDraft: false,
                    readDetailNow: true
                )
            }
            if status == 409, code == "already_resolved" {
                if let detailsItem {
                    return classifyClosedItem(
                        detailsItem,
                        action: .answer,
                        sentAnswers: effectiveSent,
                        ownDraft: keptDraft,
                        effectiveDraftAnswers: nil,
                        defaultAlreadyAnswered: false
                    )
                }
                return QuestionClassification(
                    outcome: QuestionOutcome(
                        kind: .deliveryUnconfirmed(
                            action: .answer,
                            sentAnswers: effectiveSent,
                            ownDraft: keptDraft,
                            offersCheckAgain: false,
                            canRetry: false
                        )
                    ),
                    deleteDraft: false,
                    readDetailNow: true
                )
            }
            if status == 404 {
                return QuestionClassification(
                    outcome: QuestionOutcome(kind: .gone(ownDraft: keptDraft)),
                    deleteDraft: keptDraft == nil,
                    readDetailNow: false
                )
            }
            if status == 403 {
                let effectiveCode = code ?? "forbidden"
                return QuestionClassification(
                    outcome: QuestionOutcome(
                        kind: .notSent(
                            code: effectiveCode,
                            detail: QuestionRefusalText.message(for: effectiveCode)
                        )
                    ),
                    deleteDraft: false,
                    readDetailNow: false
                )
            }
            if let code, definiteNotSentCodes.contains(code) {
                return QuestionClassification(
                    outcome: QuestionOutcome(
                        kind: .notSent(
                            code: code,
                            detail: QuestionRefusalText.message(for: code)
                        )
                    ),
                    deleteDraft: false,
                    readDetailNow: false
                )
            }
            if status == 413 {
                return QuestionClassification(
                    outcome: QuestionOutcome(
                        kind: .notSent(
                            code: "payload_too_large",
                            detail: QuestionRefusalText.message(for: "payload_too_large")
                        )
                    ),
                    deleteDraft: false,
                    readDetailNow: false
                )
            }
        }
        // 5xx, 502, 504, offline, transport, invalidResponse, unknown 4xx: Delivery unconfirmed + read again.
        return QuestionClassification(
            outcome: QuestionOutcome(
                kind: .deliveryUnconfirmed(
                    action: .answer,
                    sentAnswers: effectiveSent,
                    ownDraft: keptDraft,
                    offersCheckAgain: false,
                    canRetry: false
                )
            ),
            deleteDraft: false,
            readDetailNow: true
        )
    }

    public static func classifyDismiss(_ reply: AttentionResolveReply) -> QuestionClassification {
        QuestionClassification(
            outcome: QuestionOutcome(kind: .dismissed(delivery: reply.item.delivery)),
            deleteDraft: true
        )
    }

    public static func classifyDismissError(
        _ error: PikaAPIError,
        ownDraft: [String]?
    ) -> QuestionClassification {
        let keptDraft = nonEmpty(ownDraft)
        if case .http(let status, let code, _, _, _, let detailsItem) = error {
            if status == 409, (code == "already_answered" || code == "already_resolved"),
               let detailsItem {
                return classifyClosedItem(
                    detailsItem,
                    action: .dismiss,
                    sentAnswers: nil,
                    ownDraft: keptDraft,
                    effectiveDraftAnswers: nil,
                    defaultAlreadyAnswered: code == "already_answered"
                )
            }
            if status == 404 {
                return QuestionClassification(
                    outcome: QuestionOutcome(kind: .gone(ownDraft: keptDraft)),
                    deleteDraft: keptDraft == nil,
                    readDetailNow: false
                )
            }
        }
        // Section F: for Dismiss, anything other than 200 reads again and shows the state of the row.
        return QuestionClassification(
            outcome: QuestionOutcome(
                kind: .deliveryUnconfirmed(
                    action: .dismiss,
                    sentAnswers: nil,
                    ownDraft: keptDraft,
                    offersCheckAgain: false,
                    canRetry: false
                )
            ),
            deleteDraft: false,
            readDetailNow: true
        )
    }

    /// Classifies a fresh `GET /api/v1/attention/:id` item after an unclear reply, `Check again`,
    /// a list refresh, or restart recovery. Returns `nil` while `open` or `with_bot`.
    /// When `action == nil` (unknown whether sent from this phone) and the item's answers equal
    /// `effectiveDraftAnswers` (trimmed, in question order, active option or own words), classifies
    /// as `Sent` and deletes the draft.
    public static func classifyFromDetail(
        _ item: AttentionItem,
        action: QuestionAction?,
        sentAnswers: [String]?,
        ownDraft: [String]?,
        effectiveDraftAnswers: [String]? = nil
    ) -> QuestionClassification? {
        if item.state == "open" || item.state == "with_bot" {
            return nil
        }
        return classifyClosedItem(
            item,
            action: action,
            sentAnswers: sentAnswers,
            ownDraft: nonEmpty(ownDraft),
            effectiveDraftAnswers: effectiveDraftAnswers,
            defaultAlreadyAnswered: false
        )
    }

    private static func classifyClosedItem(
        _ item: AttentionItem,
        action: QuestionAction?,
        sentAnswers: [String]?,
        ownDraft: [String]?,
        effectiveDraftAnswers: [String]?,
        defaultAlreadyAnswered: Bool
    ) -> QuestionClassification {
        if let unused = item.unused, !unused.answers.isEmpty,
           let winner = item.answers, !winner.isEmpty {
            return QuestionClassification(
                outcome: QuestionOutcome(
                    kind: .unusedAnswer(
                        winnerAnswers: winner,
                        answeredFrom: item.answeredFrom,
                        unusedAnswers: unused.answers,
                        unusedFrom: unused.from
                    )
                ),
                deleteDraft: false
            )
        }

        let isAnsweredState = item.state == "resolved"
            || (item.kind == AttentionKind.agentQuestion && item.state == "answered")

        if isAnsweredState {
            if let winner = item.answers, !winner.isEmpty {
                if action == .answer, let sentAnswers, winner == sentAnswers {
                    return QuestionClassification(
                        outcome: QuestionOutcome(
                            kind: .sent(answers: winner, delivery: item.delivery)
                        ),
                        deleteDraft: true
                    )
                }
                if action != .dismiss,
                   sentAnswers == nil,
                   let effectiveDraftAnswers,
                   !effectiveDraftAnswers.isEmpty {
                    let trimmedEffective = QuestionDraft.trimmed(effectiveDraftAnswers)
                    if trimmedEffective.allSatisfy({ !$0.isEmpty }),
                       QuestionDraft.trimmed(winner) == trimmedEffective {
                        return QuestionClassification(
                            outcome: QuestionOutcome(
                                kind: .sent(answers: winner, delivery: item.delivery)
                            ),
                            deleteDraft: true
                        )
                    }
                }
                return QuestionClassification(
                    outcome: QuestionOutcome(
                        kind: .alreadyAnswered(
                            winnerAnswers: winner,
                            answeredFrom: item.answeredFrom,
                            delivery: item.delivery,
                            ownDraft: ownDraft
                        )
                    ),
                    deleteDraft: ownDraft == nil
                )
            }

            // `agent_question` with `state == "answered"` and no `answers` is a pending dismiss.
            if item.kind == AttentionKind.agentQuestion && item.state == "answered" {
                if action == .dismiss {
                    return QuestionClassification(
                        outcome: QuestionOutcome(kind: .dismissed(delivery: item.delivery)),
                        deleteDraft: true
                    )
                }
                return QuestionClassification(
                    outcome: QuestionOutcome(kind: .closedElsewhere(state: "dismissed", ownDraft: ownDraft)),
                    deleteDraft: ownDraft == nil
                )
            }

            // `bot_question` resolved without answers: owner typed a message in the chat.
            return QuestionClassification(
                outcome: QuestionOutcome(
                    kind: .alreadyAnswered(
                        winnerAnswers: nil,
                        answeredFrom: item.answeredFrom ?? "chat",
                        delivery: nil,
                        ownDraft: ownDraft
                    )
                ),
                deleteDraft: ownDraft == nil
            )
        }

        if item.state == "dismissed" {
            if action == .dismiss {
                return QuestionClassification(
                    outcome: QuestionOutcome(kind: .dismissed(delivery: nil)),
                    deleteDraft: true
                )
            }
            return QuestionClassification(
                outcome: QuestionOutcome(kind: .closedElsewhere(state: "dismissed", ownDraft: ownDraft)),
                deleteDraft: ownDraft == nil
            )
        }

        if defaultAlreadyAnswered {
            return QuestionClassification(
                outcome: QuestionOutcome(
                    kind: .alreadyAnswered(
                        winnerAnswers: item.answers,
                        answeredFrom: item.answeredFrom,
                        delivery: item.delivery,
                        ownDraft: ownDraft
                    )
                ),
                deleteDraft: ownDraft == nil
            )
        }

        return QuestionClassification(
            outcome: QuestionOutcome(kind: .closedElsewhere(state: item.state, ownDraft: ownDraft)),
            deleteDraft: ownDraft == nil
        )
    }

    private static func nonEmpty(_ answers: [String]?) -> [String]? {
        guard let answers else { return nil }
        let hasText = answers.contains { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        return hasText ? answers : nil
    }
}
