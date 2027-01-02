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
}
