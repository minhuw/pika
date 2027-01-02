import XCTest
@testable import PikaKit

/// One test case per Approve and Deny row of section F.
final class OutcomeTests: XCTestCase {
    private var utcCalendar: Calendar {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(secondsFromGMT: 0)!
        return cal
    }

    // 2026-01-02 14:30:00 UTC
    private let expiresAtMs: Int64 = 1_767_364_200_000

    func testApprove200CompletedShowsApprovedAndServerOutcome() {
        let reply = ApproveReply(
            ok: true,
            approvalId: "apr_1",
            state: "completed",
            outcome: "The tool finished."
        )
        let classified = ApprovalOutcomeClassifier.classifyApprove(.settled(reply), expiresAtMs: expiresAtMs)
        XCTAssertEqual(classified.outcome, ApprovalOutcome(kind: .approved, detail: "The tool finished."))
        XCTAssertEqual(classified.outcome.headline(calendar: utcCalendar), "Approved")
        XCTAssertTrue(classified.outcome.isTerminal)
        XCTAssertFalse(classified.readDetailNow)
        XCTAssertFalse(classified.pollForSettlement)

        let errorReply = ApproveReply(
            ok: true,
            approvalId: "apr_1",
            state: "completed",
            outcome: "The tool reported an error."
        )
        let errored = ApprovalOutcomeClassifier.classifyApprove(.settled(errorReply), expiresAtMs: expiresAtMs)
        XCTAssertEqual(errored.outcome, ApprovalOutcome(kind: .approved, detail: "The tool reported an error."))
    }

    func testApprove200UnknownShowsResultUnknownAndOutcome() {
        let reply = ApproveReply(
            ok: true,
            approvalId: "apr_1",
            state: "unknown",
            outcome: "It may have run. The result is not known."
        )
        let classified = ApprovalOutcomeClassifier.classifyApprove(.settled(reply), expiresAtMs: expiresAtMs)
        XCTAssertEqual(
            classified.outcome,
            ApprovalOutcome(kind: .resultUnknown, detail: "It may have run. The result is not known.")
        )
        XCTAssertEqual(classified.outcome.headline(calendar: utcCalendar), "Result unknown")
        XCTAssertTrue(classified.outcome.isTerminal)
    }

    func testApprove202ExecutingShowsRunningAndPolls() {
        let reply = ApproveReply(ok: true, approvalId: "apr_1", state: "executing", outcome: nil)
        let classified = ApprovalOutcomeClassifier.classifyApprove(.executing(reply), expiresAtMs: expiresAtMs)
        XCTAssertEqual(classified.outcome, ApprovalOutcome(kind: .running, detail: nil))
        XCTAssertEqual(classified.outcome.headline(calendar: utcCalendar), "Running")
        XCTAssertTrue(classified.pollForSettlement)
        XCTAssertFalse(classified.outcome.isTerminal)
    }

    func testApprove409WithStateMapsWordsAndReadsAgain() {
        let cases: [(state: String, expectedKind: ApprovalOutcomeKind, expectedHeadline: String, poll: Bool)] = [
            ("expired", .expired(atMs: expiresAtMs), "Expired at 14:30", false),
            ("cancelled", .cancelled, "Cancelled", false),
            ("denied", .denied, "Denied", false),
            ("completed", .approved, "Approved", false),
            ("unknown", .resultUnknown, "Result unknown", false),
            ("executing", .running, "Running", true),
        ]
        for testCase in cases {
            let classified = ApprovalOutcomeClassifier.classifyApproveError(
                .http(status: 409, code: "approval_not_open", state: testCase.state, reason: nil),
                expiresAtMs: expiresAtMs
            )
            XCTAssertEqual(classified.outcome.kind, testCase.expectedKind, testCase.state)
            XCTAssertEqual(classified.outcome.headline(calendar: utcCalendar), testCase.expectedHeadline, testCase.state)
            XCTAssertEqual(classified.pollForSettlement, testCase.poll, testCase.state)
            XCTAssertEqual(classified.readDetailNow, !testCase.poll, testCase.state)
        }
    }

    func testApprove409PhoneCannotApproveKeepsDenyAvailable() {
        for reason in ["tool_not_allowed", "destination_not_recorded", "call_too_large", "call_not_readable"] {
            let classified = ApprovalOutcomeClassifier.classifyApproveError(
                .http(status: 409, code: "phone_cannot_approve", state: nil, reason: reason),
                expiresAtMs: expiresAtMs
            )
            XCTAssertEqual(classified.outcome.kind, .phoneCannotApprove(code: reason))
            XCTAssertEqual(classified.outcome.headline(calendar: utcCalendar), "Approve this on a computer")
            XCTAssertEqual(classified.outcome.detail, ApprovalRefusalText.message(for: reason))
            XCTAssertTrue(classified.outcome.canRetryDeny)
            XCTAssertFalse(classified.outcome.canRetryApprove)
            XCTAssertFalse(classified.pollForSettlement)
        }
    }

    func testApprove409DestinationChangedAndNotRecordedCancelWithServerMessage() {
        let changedMessage = "The settings of this tool changed after you were asked, so the approval was cancelled. The Bot may ask again."
        let changed = ApprovalOutcomeClassifier.classifyApproveError(
            .http(
                status: 409,
                code: "destination_changed",
                state: "cancelled",
                reason: nil,
                message: changedMessage
            ),
            expiresAtMs: expiresAtMs
        )
        XCTAssertEqual(changed.outcome, ApprovalOutcome(kind: .cancelled, detail: changedMessage))
        XCTAssertTrue(changed.outcome.isTerminal)
        XCTAssertTrue(changed.readDetailNow)
        XCTAssertTrue(changed.preserveOutcomeDetail)

        let missingMessage = "The destination was not recorded, so the approval was cancelled. The Bot may ask again."
        let missing = ApprovalOutcomeClassifier.classifyApproveError(
            .http(
                status: 409,
                code: "destination_not_recorded",
                state: "cancelled",
                reason: nil,
                message: missingMessage
            ),
            expiresAtMs: expiresAtMs
        )
        XCTAssertEqual(missing.outcome, ApprovalOutcome(kind: .cancelled, detail: missingMessage))
        XCTAssertTrue(missing.outcome.isTerminal)
        XCTAssertTrue(missing.preserveOutcomeDetail)
    }

    func testApprove503DestinationUnavailableLeavesApprovalOpenWithServerMessage() {
        let message = "The destination could not be loaded; the approval is still open."
        let classified = ApprovalOutcomeClassifier.classifyApproveError(
            .http(
                status: 503,
                code: "destination_unavailable",
                state: nil,
                reason: nil,
                message: message
            ),
            expiresAtMs: expiresAtMs
        )
        XCTAssertEqual(
            classified.outcome,
            ApprovalOutcome(kind: .notApproved(code: "destination_unavailable"), detail: message)
        )
        XCTAssertFalse(classified.outcome.isTerminal)
        XCTAssertTrue(classified.outcome.canRetryApprove)
        XCTAssertTrue(classified.outcome.canRetryDeny)
        XCTAssertFalse(classified.pollForSettlement)
    }

    func testApproveDefiniteRefusalCodesShowNotApproved() {
        let refusals: [(Int, String)] = [
            (503, "approval_check_unavailable"),
            (503, "destination_unavailable"),
            (409, "cloud_conv_drain_mode"),
            (403, "forbidden"),
            (409, "conversation_initializing"),
            (409, "conversation_sealed"),
            (410, "conversation_released"),
            (410, "conversation_deleted"),
            (404, "cloud_conv_disabled"),
            (503, "cloud_conv_disabled"),
            (400, "unsupported_cloud_uid"),
            (400, "bad_request"),
            (413, "payload_too_large"),
            (409, "approval_owned_by_conversation_do"),
            (502, "approval_binding_mismatch"),
            (404, "approval_not_found"),
        ]
        for (status, code) in refusals {
            let classified = ApprovalOutcomeClassifier.classifyApproveError(
                .http(status: status, code: code),
                expiresAtMs: expiresAtMs
            )
            XCTAssertEqual(classified.outcome.kind, .notApproved(code: code), "\(status) \(code)")
            XCTAssertEqual(classified.outcome.headline(calendar: utcCalendar), "Not approved", "\(status) \(code)")
            XCTAssertEqual(classified.outcome.detail, ApprovalRefusalText.message(for: code), "\(status) \(code)")
            XCTAssertFalse(classified.outcome.detail?.contains("Refused by the server") == true, "\(status) \(code)")
            XCTAssertFalse(classified.pollForSettlement, "\(status) \(code)")
        }
    }

    func testDenyRefusedStatusesAndCodesShowNotDenied() {
        let refusals: [(Int, String?, String?)] = [
            (403, "forbidden", "forbidden"),
            (403, nil, "forbidden"),
            (404, "approval_not_found", "approval_not_found"),
            (404, "not_found", "not_found"),
            (404, nil, "not_found"),
            (404, "cloud_conv_disabled", "cloud_conv_disabled"),
            (409, "conversation_sealed", "conversation_sealed"),
            (409, "conversation_initializing", "conversation_initializing"),
            (409, "cloud_conv_drain_mode", "cloud_conv_drain_mode"),
            (409, "approval_owned_by_conversation_do", "approval_owned_by_conversation_do"),
            (409, nil, nil),
            (410, "conversation_released", "conversation_released"),
            (410, "conversation_deleted", "conversation_deleted"),
            (410, nil, "not_found"),
            (400, "unsupported_cloud_uid", "unsupported_cloud_uid"),
            (400, "bad_request", "bad_request"),
            (413, "payload_too_large", "payload_too_large"),
            (502, "approval_binding_mismatch", "approval_binding_mismatch"),
            (503, "cloud_conv_disabled", "cloud_conv_disabled"),
        ]
        for (status, code, expectedCode) in refusals {
            let classified = ApprovalOutcomeClassifier.classifyDenyError(
                .http(status: status, code: code)
            )
            XCTAssertEqual(classified.outcome.kind, .notDenied(code: expectedCode), "\(status) \(code ?? "nil")")
            XCTAssertEqual(classified.outcome.headline(calendar: utcCalendar), "Not denied", "\(status) \(code ?? "nil")")
            XCTAssertEqual(classified.outcome.detail, ApprovalRefusalText.message(for: expectedCode), "\(status) \(code ?? "nil")")
            XCTAssertFalse(classified.readDetailNow, "\(status) \(code ?? "nil")")
            XCTAssertFalse(classified.pollForSettlement, "\(status) \(code ?? "nil")")
        }
    }

    func testApproveLostReplyIsAlwaysDeliveryUnconfirmedAndPolls() {
        let uncertain: [PikaAPIError] = [
            .http(status: 502, code: "bad_gateway"),
            .http(status: 504, code: "cloud_conv_timeout"),
            .http(status: 500, code: "internal_error"),
            .offline,
            .transport(-1001),
            .invalidResponse,
        ]
        for error in uncertain {
            let classified = ApprovalOutcomeClassifier.classifyApproveError(error, expiresAtMs: expiresAtMs)
            XCTAssertEqual(
                classified.outcome.kind,
                .deliveryUnconfirmed(
                    action: .approve,
                    canRetryApprove: false,
                    canRetryDeny: false,
                    offersCheckAgain: false
                ),
                "\(error)"
            )
            XCTAssertEqual(classified.outcome.headline(calendar: utcCalendar), "Delivery unconfirmed")
            XCTAssertTrue(classified.pollForSettlement, "\(error)")
            XCTAssertFalse(classified.outcome.isTerminal, "\(error)")
        }
    }

    func testDeny200TransitionedTrueShowsDeniedWithoutTime() {
        let reply = DenyReply(
            ok: true,
            command: "approval_deny",
            approvalId: "apr_1",
            state: "denied",
            projRev: 2,
            transitioned: true
        )
        let classified = ApprovalOutcomeClassifier.classifyDeny(reply, expiresAtMs: expiresAtMs)
        XCTAssertEqual(classified.outcome, ApprovalOutcome(kind: .denied, detail: nil))
        XCTAssertEqual(classified.outcome.headline(calendar: utcCalendar), "Denied")
        XCTAssertFalse(classified.readDetailNow)
        XCTAssertFalse(classified.pollForSettlement)
    }

    func testDeny200TransitionedFalseShowsPriorState() {
        let states: [(String, ApprovalOutcomeKind, Bool)] = [
            ("completed", .approved, false),
            ("expired", .expired(atMs: expiresAtMs), false),
            ("cancelled", .cancelled, false),
            ("denied", .denied, false),
            ("unknown", .resultUnknown, false),
            ("executing", .running, true),
        ]
        for (state, expectedKind, polls) in states {
            let reply = DenyReply(
                ok: true,
                command: "approval_deny",
                approvalId: "apr_1",
                state: state,
                projRev: 2,
                transitioned: false
            )
            let classified = ApprovalOutcomeClassifier.classifyDeny(reply, expiresAtMs: expiresAtMs)
            XCTAssertEqual(classified.outcome.kind, expectedKind, state)
            XCTAssertEqual(classified.pollForSettlement, polls, state)
            XCTAssertEqual(classified.readDetailNow, !polls, state)
        }
    }

    func testDenyLostReplyIsDeliveryUnconfirmedAndReadsAgain() {
        for error in [PikaAPIError.http(status: 502, code: nil), .http(status: 500, code: "boom"), .offline, .transport(-1005)] {
            let classified = ApprovalOutcomeClassifier.classifyDenyError(error)
            XCTAssertEqual(
                classified.outcome.kind,
                .deliveryUnconfirmed(
                    action: .deny,
                    canRetryApprove: false,
                    canRetryDeny: false,
                    offersCheckAgain: false
                )
            )
            XCTAssertTrue(classified.readDetailNow)
        }
    }

    // MARK: - Question outcomes (`bot-board-build.md` sections 7 & 11, `ios-design-v3.md` section F)

    private func makeQuestionItem(
        id: String = "q_1",
        kind: String = AttentionKind.botQuestion,
        state: String = "resolved",
        answers: [String]? = ["Work"],
        answeredFrom: String? = "phone",
        delivery: String? = "delivered",
        unused: QuestionUnusedAnswer? = nil
    ) -> AttentionItem {
        AttentionItem(
            itemId: id,
            kind: kind,
            source: kind == AttentionKind.agentQuestion ? "node" : "conv",
            state: state,
            attentionSeq: 10,
            convId: kind == AttentionKind.agentQuestion ? nil : "cc_1",
            nodeId: kind == AttentionKind.agentQuestion ? "node_1" : nil,
            title: "Which inbox should I clean?",
            createdAt: 1_767_000_000_000,
            botName: kind == AttentionKind.agentQuestion ? nil : "Mail Bot",
            questions: [QuestionEntry(question: "Which inbox should I clean?", options: [])],
            answers: answers,
            answeredFrom: answeredFrom,
            delivery: delivery,
            agent: kind == AttentionKind.agentQuestion
                ? QuestionAgentRef(nodeId: "node_1", agentId: "agent_1", requestId: "req_1", name: "Mail Agent", online: true)
                : nil,
            unused: unused
        )
    }

    func testQuestionAnswer200DeliveryStatesAndAlreadyResolved() {
        // Delivered -> Sent, delete draft
        let delivered = QuestionOutcomeClassifier.classifyAnswer(
            AttentionResolveReply(ok: true, attentionSeq: 11, item: makeQuestionItem(delivery: "delivered")),
            sentAnswers: ["Work"]
        )
        XCTAssertEqual(delivered.outcome.kind, .sent(answers: ["Work"], delivery: "delivered"))
        XCTAssertEqual(delivered.outcome.headline, "Sent")
        XCTAssertNil(delivered.outcome.deliverySubtitle)
        XCTAssertTrue(delivered.deleteDraft)

        // Pending -> Sent + Sending subtitle (NOT terminal so list loads keep checking it!)
        let pending = QuestionOutcomeClassifier.classifyAnswer(
            AttentionResolveReply(ok: true, attentionSeq: 11, item: makeQuestionItem(delivery: "pending")),
            sentAnswers: ["Work"]
        )
        XCTAssertEqual(pending.outcome.headline, "Sent")
        XCTAssertEqual(pending.outcome.deliverySubtitle, "Sending")
        XCTAssertTrue(pending.outcome.isPendingDelivery)
        XCTAssertFalse(pending.outcome.isTerminal)
        XCTAssertTrue(pending.deleteDraft)

        // Held -> Bot is paused
        let held = QuestionOutcomeClassifier.classifyAnswer(
            AttentionResolveReply(ok: true, attentionSeq: 11, item: makeQuestionItem(delivery: "held")),
            sentAnswers: ["Work"]
        )
        XCTAssertEqual(held.outcome.headline, "Bot is paused")
        XCTAssertTrue(held.deleteDraft)

        // Failed -> Not delivered
        let failed = QuestionOutcomeClassifier.classifyAnswer(
            AttentionResolveReply(ok: true, attentionSeq: 11, item: makeQuestionItem(delivery: "failed")),
            sentAnswers: ["Work"]
        )
        XCTAssertEqual(failed.outcome.headline, "Not delivered")
        XCTAssertTrue(failed.deleteDraft)

        // alreadyResolved with same answers -> Sent + delete draft
        let sameAlready = QuestionOutcomeClassifier.classifyAnswer(
            AttentionResolveReply(
                ok: true,
                attentionSeq: 11,
                item: makeQuestionItem(answers: ["Work"], answeredFrom: "phone"),
                alreadyResolved: true
            ),
            sentAnswers: ["Work"]
        )
        XCTAssertEqual(sameAlready.outcome.headline, "Sent")
        XCTAssertTrue(sameAlready.deleteDraft)

        // alreadyResolved with different answers -> Already answered + keep draft
        let diffAlready = QuestionOutcomeClassifier.classifyAnswer(
            AttentionResolveReply(
                ok: true,
                attentionSeq: 11,
                item: makeQuestionItem(answers: ["Personal"], answeredFrom: "bot_home"),
                alreadyResolved: true
            ),
            sentAnswers: ["Work"]
        )
        XCTAssertEqual(
            diffAlready.outcome.kind,
            .alreadyAnswered(
                winnerAnswers: ["Personal"],
                answeredFrom: "bot_home",
                delivery: "delivered",
                ownDraft: ["Work"]
            )
        )
        XCTAssertFalse(diffAlready.deleteDraft)
    }

    func testQuestionAnswer409AlreadyAnsweredAllPlacesAndChatWithoutAnswers() {
        let places: [(String, String)] = [
            ("chat", "Answered in the chat"),
            ("needs_you", "Answered in Needs you"),
            ("bot_home", "Answered in Bot Home"),
            ("item", "Answered on the item"),
            ("agent", "Answered at the Agent"),
            ("bot", "Answered by the Bot"),
            ("phone", "Answered on the phone"),
        ]
        for (raw, label) in places {
            XCTAssertEqual(QuestionPlaceText.label(for: raw), label, raw)
            let winnerItem = makeQuestionItem(answers: ["Personal"], answeredFrom: raw)
            let classified = QuestionOutcomeClassifier.classifyAnswerError(
                .http(status: 409, code: "already_answered", item: winnerItem),
                ownDraft: ["Work"]
            )
            XCTAssertEqual(classified.outcome.headline, "Already answered")
            XCTAssertEqual(classified.outcome.ownDraft, ["Work"])
            XCTAssertFalse(classified.deleteDraft)
            XCTAssertFalse(classified.readDetailNow)
        }

        // Bot question answered in chat (resolved with no answers) -> "Answered in the chat", keeps draft.
        let chatItem = makeQuestionItem(state: "resolved", answers: nil, answeredFrom: nil, delivery: nil)
        let chatClassified = QuestionOutcomeClassifier.classifyAnswerError(
            .http(status: 409, code: "already_answered", item: chatItem),
            ownDraft: ["Work"]
        )
        XCTAssertEqual(chatClassified.outcome.headline, "Answered in the chat")
        XCTAssertEqual(chatClassified.outcome.ownDraft, ["Work"])
        XCTAssertFalse(chatClassified.deleteDraft)

        // 409 already_answered without details.item reads detail again.
        let noItem = QuestionOutcomeClassifier.classifyAnswerError(
            .http(status: 409, code: "already_answered"),
            ownDraft: ["Work"]
        )
        XCTAssertEqual(noItem.outcome.headline, "Delivery unconfirmed")
        XCTAssertTrue(noItem.readDetailNow)
        XCTAssertFalse(noItem.deleteDraft)
    }

    func testQuestionAnswer409AlreadyResolvedAndUnusedAnswer() {
        for state in ["dismissed", "cancelled", "expired"] {
            let item = makeQuestionItem(state: state, answers: nil, answeredFrom: nil, delivery: nil)
            let classified = QuestionOutcomeClassifier.classifyAnswerError(
                .http(status: 409, code: "already_resolved", item: item),
                ownDraft: ["Work"]
            )
            XCTAssertEqual(classified.outcome.kind, .closedElsewhere(state: state, ownDraft: ["Work"]))
            XCTAssertFalse(classified.deleteDraft)
        }

        // Crossed agent answer (`unused` present) -> "Your answer was not used"
        let unusedItem = makeQuestionItem(
            kind: AttentionKind.agentQuestion,
            state: "resolved",
            answers: ["Personal"],
            answeredFrom: "agent",
            unused: QuestionUnusedAnswer(answers: ["Work"], from: "phone")
        )
        let unusedClassified = QuestionOutcomeClassifier.classifyAnswer(
            AttentionResolveReply(ok: true, attentionSeq: 12, item: unusedItem),
            sentAnswers: ["Work"]
        )
        XCTAssertEqual(unusedClassified.outcome.headline, "Your answer was not used")
        XCTAssertEqual(unusedClassified.outcome.ownDraft, ["Work"])
        XCTAssertFalse(unusedClassified.deleteDraft)
        XCTAssertTrue(unusedClassified.outcome.keepsCardUntilRemoved)
    }

    func testQuestionAnswerDefiniteNotSentVsUncertainCodes() {
        // Definite Not sent codes (`bot-board-build.md` section 7 line 290).
        let definite: [(Int, String)] = [
            (400, "bad_request"),
            (413, "payload_too_large"),
            (400, "answer_too_large"),
            (403, "forbidden"),
        ]
        for (status, code) in definite {
            let classified = QuestionOutcomeClassifier.classifyAnswerError(
                .http(status: status, code: code),
                ownDraft: ["Work"]
            )
            XCTAssertEqual(classified.outcome.headline, "Not sent", code)
            XCTAssertTrue(classified.outcome.allowsEditingAndRetry, code)
            XCTAssertFalse(classified.deleteDraft, code)
            XCTAssertFalse(classified.readDetailNow, code)
        }

        // Approval-only codes (e.g. conversation_sealed) are NOT definite Not sent for questions.
        for code in ["conversation_sealed", "conversation_initializing", "cloud_conv_drain_mode"] {
            let classified = QuestionOutcomeClassifier.classifyAnswerError(
                .http(status: 409, code: code),
                ownDraft: ["Work"]
            )
            XCTAssertEqual(classified.outcome.headline, "Delivery unconfirmed", code)
            XCTAssertTrue(classified.readDetailNow, code)
            XCTAssertFalse(classified.deleteDraft, code)
        }

        // 404 -> This item is gone, keeps draft.
        let gone = QuestionOutcomeClassifier.classifyAnswerError(
            .http(status: 404, code: "not_found"),
            ownDraft: ["Work"]
        )
        XCTAssertEqual(gone.outcome.headline, "This item is gone")
        XCTAssertEqual(gone.outcome.ownDraft, ["Work"])
        XCTAssertFalse(gone.deleteDraft)

        // 5xx / offline / transport -> Delivery unconfirmed + readDetailNow, keeps draft.
        for err in [PikaAPIError.http(status: 502, code: nil), .http(status: 500, code: nil), .offline, .transport(-1001)] {
            let classified = QuestionOutcomeClassifier.classifyAnswerError(err, ownDraft: ["Work"])
            XCTAssertEqual(classified.outcome.headline, "Delivery unconfirmed")
            XCTAssertTrue(classified.readDetailNow)
            XCTAssertFalse(classified.deleteDraft)
        }
    }

    func testQuestionClassifyFromDetailAndAgentPendingDismiss() {
        // Still open or with_bot -> nil (caller keeps draft and allows retry).
        XCTAssertNil(
            QuestionOutcomeClassifier.classifyFromDetail(
                makeQuestionItem(state: "open", answers: nil),
                action: .answer,
                sentAnswers: ["Work"],
                ownDraft: ["Work"]
            )
        )
        XCTAssertNil(
            QuestionOutcomeClassifier.classifyFromDetail(
                makeQuestionItem(kind: AttentionKind.agentQuestion, state: "with_bot", answers: nil),
                action: .answer,
                sentAnswers: ["Work"],
                ownDraft: ["Work"]
            )
        )

        // Agent question answered -> state: "answered", delivery: "pending" -> Sent + Sending.
        let agentAnswered = QuestionOutcomeClassifier.classifyFromDetail(
            makeQuestionItem(
                kind: AttentionKind.agentQuestion,
                state: "answered",
                answers: ["Work"],
                answeredFrom: "phone",
                delivery: "pending"
            ),
            action: .answer,
            sentAnswers: ["Work"],
            ownDraft: ["Work"]
        )
        XCTAssertEqual(agentAnswered?.outcome.headline, "Sent")
        XCTAssertEqual(agentAnswered?.outcome.deliverySubtitle, "Sending")
        XCTAssertEqual(agentAnswered?.deleteDraft, true)

        // Agent question dismissed -> state: "answered", answers: nil, delivery: "pending".
        let agentDismissed = QuestionOutcomeClassifier.classifyFromDetail(
            makeQuestionItem(
                kind: AttentionKind.agentQuestion,
                state: "answered",
                answers: nil,
                answeredFrom: "phone",
                delivery: "pending"
            ),
            action: .dismiss,
            sentAnswers: nil,
            ownDraft: ["Work"]
        )
        XCTAssertEqual(agentDismissed?.outcome.headline, "Dismissed")
        XCTAssertEqual(agentDismissed?.outcome.deliverySubtitle, "Sending")
        XCTAssertEqual(agentDismissed?.deleteDraft, true)

        // Same agent pending-dismiss seen while answering -> closedElsewhere(dismissed), NOT "Answered in the chat"!
        let agentDismissedByOther = QuestionOutcomeClassifier.classifyFromDetail(
            makeQuestionItem(
                kind: AttentionKind.agentQuestion,
                state: "answered",
                answers: nil,
                answeredFrom: "phone",
                delivery: "pending"
            ),
            action: .answer,
            sentAnswers: ["Work"],
            ownDraft: ["Work"]
        )
        XCTAssertEqual(
            agentDismissedByOther?.outcome.kind,
            .closedElsewhere(state: "dismissed", ownDraft: ["Work"])
        )
        XCTAssertEqual(agentDismissedByOther?.deleteDraft, false)
    }

    func testQuestionDismissOutcomes() {
        let ok = QuestionOutcomeClassifier.classifyDismiss(
            AttentionResolveReply(
                ok: true,
                attentionSeq: 12,
                item: makeQuestionItem(state: "dismissed", answers: nil, delivery: nil)
            )
        )
        XCTAssertEqual(ok.outcome.headline, "Dismissed")
        XCTAssertTrue(ok.deleteDraft)

        let lost = QuestionOutcomeClassifier.classifyDismissError(.offline, ownDraft: ["Keep me"])
        XCTAssertEqual(lost.outcome.headline, "Delivery unconfirmed")
        XCTAssertEqual(lost.outcome.ownDraft, ["Keep me"])
        XCTAssertFalse(lost.deleteDraft)
        XCTAssertTrue(lost.readDetailNow)

        let gone = QuestionOutcomeClassifier.classifyDismissError(
            .http(status: 404, code: "not_found"),
            ownDraft: ["Keep me"]
        )
        XCTAssertEqual(gone.outcome.headline, "This item is gone")
        XCTAssertEqual(gone.outcome.ownDraft, ["Keep me"])
        XCTAssertFalse(gone.deleteDraft)
    }

    func testQuestionClassifyFromDetailMatchesTrimmedEffectiveDraftAnswersWhenSentIsUnknown() {
        let resolvedMulti = makeQuestionItem(
            state: "resolved",
            answers: ["English", "Canary", "Never"],
            answeredFrom: "phone",
            delivery: "delivered"
        )

        // Unknown send (`action: nil, sentAnswers: nil`) matching trimmed effective answers -> Sent + deleteDraft.
        let matched = QuestionOutcomeClassifier.classifyFromDetail(
            resolvedMulti,
            action: nil,
            sentAnswers: nil,
            ownDraft: ["", "  Canary ", ""],
            effectiveDraftAnswers: ["English", "  Canary ", "Never"]
        )
        XCTAssertEqual(matched?.outcome.headline, "Sent")
        XCTAssertNil(matched?.outcome.ownDraft)
        XCTAssertEqual(matched?.deleteDraft, true)

        // Wrong order does NOT match -> Already answered keeping own words.
        let wrongOrder = QuestionOutcomeClassifier.classifyFromDetail(
            resolvedMulti,
            action: nil,
            sentAnswers: nil,
            ownDraft: ["", "Canary", ""],
            effectiveDraftAnswers: ["Never", "Canary", "English"]
        )
        XCTAssertEqual(wrongOrder?.outcome.headline, "Already answered")
        XCTAssertEqual(wrongOrder?.outcome.ownDraft, ["", "Canary", ""])
        XCTAssertEqual(wrongOrder?.deleteDraft, false)

        // Dismiss action does NOT misclassify as Sent even if draft happens to equal winner.
        let dismissed = QuestionOutcomeClassifier.classifyFromDetail(
            resolvedMulti,
            action: .dismiss,
            sentAnswers: nil,
            ownDraft: ["", "Canary", ""],
            effectiveDraftAnswers: ["English", "Canary", "Never"]
        )
        XCTAssertEqual(dismissed?.outcome.headline, "Already answered")
        XCTAssertEqual(dismissed?.deleteDraft, false)

        // Bare option (ownDraft == nil) with different winner -> Already answered, ownDraft nil, deleteDraft true.
        let bareOptionClosed = QuestionOutcomeClassifier.classifyFromDetail(
            makeQuestionItem(state: "resolved", answers: ["Personal"], answeredFrom: "bot_home"),
            action: nil,
            sentAnswers: nil,
            ownDraft: nil,
            effectiveDraftAnswers: ["Work"]
        )
        XCTAssertEqual(bareOptionClosed?.outcome.headline, "Already answered")
        XCTAssertNil(bareOptionClosed?.outcome.ownDraft)
        XCTAssertEqual(bareOptionClosed?.deleteDraft, true)
    }
}
