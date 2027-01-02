import XCTest
@testable import PikaKit

@MainActor
final class ApprovalModelTests: XCTestCase {
    private let start = Date(timeIntervalSince1970: 1_767_364_200) // 14:30 UTC
    private let address = try! ServerAddress.parse("https://pika.example.com")

    private func makeItem(id: String = "apr_1", expiresAt: Int64 = 1_767_367_800_000) -> AttentionItem {
        AttentionItem(
            itemId: id,
            kind: AttentionKind.hostApproval,
            source: "conv",
            state: "open",
            attentionSeq: 12,
            convId: "cc_1",
            botId: "bot_1",
            toolName: "document_edit",
            title: "Edit Release notes",
            createdAt: 1_767_360_000_000,
            expiresAt: expiresAt,
            botName: "Release Bot"
        )
    }

    private nonisolated static func makeDetail(
        id: String = "apr_1",
        state: String = "open",
        allowed: Bool = true,
        code: String? = nil,
        outcome: String? = nil,
        botName: String? = "Release Bot"
    ) -> AttentionItemDetailResponse {
        let item = AttentionItem(
            itemId: id,
            kind: AttentionKind.hostApproval,
            source: "conv",
            state: state,
            attentionSeq: 12,
            convId: "cc_1",
            botId: "bot_1",
            toolName: "document_edit",
            title: "Edit Release notes",
            createdAt: 1_767_360_000_000,
            expiresAt: 1_767_367_800_000,
            botName: botName
        )
        let call = ApprovalCall(
            approvalId: id,
            conversationId: "cc_1",
            botId: "bot_1",
            toolName: "document_edit",
            state: state,
            createdAt: 1_767_360_000_000,
            updatedAt: 1_767_360_000_000,
            expiresAt: 1_767_367_800_000,
            complete: true,
            argsBytes: 34,
            args: .object(["documentId": .string("doc_1")]),
            target: .object(["toolName": .string("document_edit"), "triggerKind": .string("owner_chat")]),
            destination: nil,
            outcome: outcome
        )
        return AttentionItemDetailResponse(
            item: item,
            call: call,
            phoneApprove: PhoneApprove(allowed: allowed, code: code)
        )
    }

    // MARK: - Face ID & passcode protection

    func testNoPasscodeDisablesApproveAndNeverCallsServer() async {
        let auth = FakeOwnerAuth(availability: .noPasscode, result: .noPasscode)
        let counter = Counter()
        let model = ApprovalModel(
            item: makeItem(),
            initialDetail: Self.makeDetail(allowed: true),
            fetchDetail: { _ in Self.makeDetail() },
            approveCall: { _ in
                counter.increment()
                return .settled(ApproveReply(ok: true, approvalId: "apr_1", state: "completed", outcome: "The tool finished."))
            },
            denyCall: { _ in
                DenyReply(ok: true, command: "approval_deny", approvalId: "apr_1", state: "denied", projRev: 2, transitioned: true)
            },
            ownerAuth: auth
        )
        XCTAssertTrue(model.showsApproveButton)
        XCTAssertFalse(model.canApprove(isOffline: false))

        await model.approve()
        XCTAssertEqual(counter.value, 0)
        XCTAssertEqual(auth.authenticateCalls, 0)
        XCTAssertNil(model.outcome)
    }

    func testCancelledFaceIDDoesNotCallServer() async {
        let auth = FakeOwnerAuth(availability: .available(biometry: .faceID), result: .cancelled)
        let counter = Counter()
        let model = ApprovalModel(
            item: makeItem(),
            initialDetail: Self.makeDetail(allowed: true),
            fetchDetail: { _ in Self.makeDetail() },
            approveCall: { _ in
                counter.increment()
                return .settled(ApproveReply(ok: true, approvalId: "apr_1", state: "completed", outcome: "The tool finished."))
            },
            denyCall: { _ in
                DenyReply(ok: true, command: "approval_deny", approvalId: "apr_1", state: "denied", projRev: 2, transitioned: true)
            },
            ownerAuth: auth
        )
        await model.approve()
        XCTAssertEqual(auth.authenticateCalls, 1)
        XCTAssertEqual(counter.value, 0)
        XCTAssertNil(model.outcome)
        XCTAssertNil(model.authError)
    }

    func testDenyNeverAsksForFaceID() async {
        let auth = FakeOwnerAuth(availability: .noPasscode, result: .noPasscode)
        let counter = Counter()
        let model = ApprovalModel(
            item: makeItem(),
            initialDetail: Self.makeDetail(allowed: false, code: "tool_not_allowed"),
            fetchDetail: { _ in Self.makeDetail() },
            approveCall: { _ in fatalError("approve should not be called") },
            denyCall: { _ in
                counter.increment()
                return DenyReply(ok: true, command: "approval_deny", approvalId: "apr_1", state: "denied", projRev: 2, transitioned: true)
            },
            ownerAuth: auth
        )
        XCTAssertTrue(model.canDeny(isOffline: false))
        await model.deny()
        XCTAssertEqual(auth.authenticateCalls, 0)
        XCTAssertEqual(counter.value, 1)
        XCTAssertEqual(model.outcome, ApprovalOutcome(kind: .denied, detail: nil))
    }

    func testDoubleTapApproveSendsOnlyOneRequest() async {
        let auth = FakeOwnerAuth(availability: .available(biometry: .faceID), result: .authenticated)
        let counter = Counter()
        let started = AsyncSignal()
        let gate = AsyncGate()

        let model = ApprovalModel(
            item: makeItem(),
            initialDetail: Self.makeDetail(allowed: true),
            fetchDetail: { _ in Self.makeDetail() },
            approveCall: { _ in
                counter.increment()
                await started.signal()
                await gate.wait()
                return .settled(ApproveReply(ok: true, approvalId: "apr_1", state: "completed", outcome: "The tool finished."))
            },
            denyCall: { _ in fatalError("deny not expected") },
            ownerAuth: auth
        )

        let first = Task { await model.approve() }
        await started.wait()
        // Second tap while first is in flight must be ignored.
        await model.approve()
        XCTAssertEqual(counter.value, 1)

        await gate.release()
        await first.value
        XCTAssertEqual(model.outcome, ApprovalOutcome(kind: .approved, detail: "The tool finished."))

        // Tapping again after settlement must also be ignored.
        await model.approve()
        XCTAssertEqual(counter.value, 1)
    }

    // MARK: - Polling with a fake clock

    func testApprove202PollsEvery3SecondsAndSettlesOnCompleted() async {
        let clock = FakeClock(start)
        let auth = FakeOwnerAuth(availability: .available(biometry: .faceID), result: .authenticated)
        let sleepDurations = RecordedSleeps()
        let script = DetailScript([
            .detail(Self.makeDetail(state: "executing")),
            .detail(Self.makeDetail(state: "executing")),
            .detail(Self.makeDetail(state: "completed", outcome: "The tool finished.")),
        ])

        let model = ApprovalModel(
            item: makeItem(),
            initialDetail: Self.makeDetail(allowed: true),
            fetchDetail: { _ in try script.next() },
            approveCall: { _ in
                .executing(ApproveReply(ok: true, approvalId: "apr_1", state: "executing", outcome: nil))
            },
            denyCall: { _ in fatalError("not called") },
            ownerAuth: auth,
            clock: { clock.now },
            sleep: { duration in
                sleepDurations.append(duration)
                clock.advance(3)
            }
        )
        let token = UUID()
        model.appear(token: token)
        await model.approve()
        await model.waitForPollingToFinish()

        XCTAssertEqual(sleepDurations.values, [.seconds(3), .seconds(3), .seconds(3)])
        XCTAssertEqual(model.outcome, ApprovalOutcome(kind: .approved, detail: "The tool finished."))
    }

    func testApprove202TimesOutAt90SecondsWithoutOfferingApproveAgain() async {
        let clock = FakeClock(start)
        let auth = FakeOwnerAuth(availability: .available(biometry: .faceID), result: .authenticated)
        let polls = Counter()

        let model = ApprovalModel(
            item: makeItem(),
            initialDetail: Self.makeDetail(allowed: true),
            fetchDetail: { _ in
                polls.increment()
                return Self.makeDetail(state: "executing")
            },
            approveCall: { _ in
                .executing(ApproveReply(ok: true, approvalId: "apr_1", state: "executing", outcome: nil))
            },
            denyCall: { _ in fatalError("not called") },
            ownerAuth: auth,
            clock: { clock.now },
            sleep: { _ in clock.advance(3) }
        )
        model.appear(token: UUID())
        await model.approve()
        await model.waitForPollingToFinish()

        XCTAssertEqual(polls.value, 30) // 90s / 3s
        XCTAssertEqual(
            model.outcome,
            ApprovalOutcome(
                kind: .deliveryUnconfirmed(
                    action: .approve,
                    canRetryApprove: false,
                    canRetryDeny: false,
                    offersCheckAgain: true
                ),
                detail: nil
            )
        )
        XCTAssertFalse(model.showsApproveButton, "an executing call must never offer Approve again")
    }

    func testApproveLostReplyStaysUnconfirmedUntil90SecondsThenOffersApproveIfStillOpen() async {
        let clock = FakeClock(start)
        let auth = FakeOwnerAuth(availability: .available(biometry: .faceID), result: .authenticated)
        let polls = Counter()

        let model = ApprovalModel(
            item: makeItem(),
            initialDetail: Self.makeDetail(allowed: true),
            fetchDetail: { _ in
                polls.increment()
                return Self.makeDetail(state: "open", allowed: true)
            },
            approveCall: { _ in throw PikaAPIError.http(status: 504, code: "cloud_conv_timeout") },
            denyCall: { _ in fatalError("not called") },
            ownerAuth: auth,
            clock: { clock.now },
            sleep: { _ in clock.advance(3) }
        )
        model.appear(token: UUID())
        await model.approve()
        await model.waitForPollingToFinish()

        XCTAssertEqual(polls.value, 30)
        XCTAssertEqual(
            model.outcome,
            ApprovalOutcome(
                kind: .deliveryUnconfirmed(
                    action: .approve,
                    canRetryApprove: true,
                    canRetryDeny: true,
                    offersCheckAgain: true
                ),
                detail: nil
            )
        )
        XCTAssertTrue(model.showsApproveButton)
        XCTAssertTrue(model.canApprove(isOffline: false))
    }

    func testApproveLostReplyNeverOffersApproveWhenAllPollsFail() async {
        let clock = FakeClock(start)
        let auth = FakeOwnerAuth(availability: .available(biometry: .faceID), result: .authenticated)

        let model = ApprovalModel(
            item: makeItem(),
            initialDetail: Self.makeDetail(allowed: true),
            fetchDetail: { _ in throw PikaAPIError.offline },
            approveCall: { _ in throw PikaAPIError.offline },
            denyCall: { _ in fatalError("not called") },
            ownerAuth: auth,
            clock: { clock.now },
            sleep: { _ in clock.advance(3) }
        )
        model.appear(token: UUID())
        await model.approve()
        await model.waitForPollingToFinish()

        XCTAssertEqual(
            model.outcome,
            ApprovalOutcome(
                kind: .deliveryUnconfirmed(
                    action: .approve,
                    canRetryApprove: false,
                    canRetryDeny: false,
                    offersCheckAgain: true
                ),
                detail: nil
            )
        )
        XCTAssertFalse(model.showsApproveButton)
    }

    func testNavigatingFromSummaryToReviewKeepsPollingAliveUntilBothLeave() async {
        let clock = FakeClock(start)
        let auth = FakeOwnerAuth(availability: .available(biometry: .faceID), result: .authenticated)
        let firstSleepEntered = AsyncSignal()
        let releaseSleep = AsyncGate()
        let polls = Counter()

        let model = ApprovalModel(
            item: makeItem(),
            initialDetail: Self.makeDetail(allowed: true),
            fetchDetail: { _ in
                polls.increment()
                return Self.makeDetail(state: "executing")
            },
            approveCall: { _ in
                .executing(ApproveReply(ok: true, approvalId: "apr_1", state: "executing", outcome: nil))
            },
            denyCall: { _ in fatalError("not called") },
            ownerAuth: auth,
            clock: { clock.now },
            sleep: { _ in
                await firstSleepEntered.signal()
                await releaseSleep.wait()
                try Task.checkCancellation()
                clock.advance(3)
            }
        )

        let summaryToken = UUID()
        let reviewToken = UUID()
        model.appear(token: summaryToken)
        model.appear(token: reviewToken)
        await model.approve()
        await firstSleepEntered.wait()

        // Summary disappears while Review stays visible -> polling must stay active.
        model.disappear(token: summaryToken)
        XCTAssertTrue(model.isVisible)

        // Review also disappears -> polling cancels.
        model.disappear(token: reviewToken)
        XCTAssertFalse(model.isVisible)
        await releaseSleep.release()
        await model.waitForPollingToFinish()
        XCTAssertEqual(polls.value, 0)
    }

    func testApprove409ReadsAgainToPopulateServerOutcomeSentence() async {
        let auth = FakeOwnerAuth(availability: .available(biometry: .faceID), result: .authenticated)
        let model = ApprovalModel(
            item: makeItem(),
            initialDetail: Self.makeDetail(allowed: true),
            fetchDetail: { _ in
                Self.makeDetail(
                    state: "cancelled",
                    allowed: false,
                    code: "approval_not_open",
                    outcome: "The Bot was paused. It did not run."
                )
            },
            approveCall: { _ in
                throw PikaAPIError.http(status: 409, code: "bot_paused", state: "cancelled", reason: nil)
            },
            denyCall: { _ in fatalError("not called") },
            ownerAuth: auth
        )
        await model.approve()
        XCTAssertEqual(
            model.outcome,
            ApprovalOutcome(kind: .cancelled, detail: "The Bot was paused. It did not run.")
        )
    }

    func testDenyUncertainReplyReadsAgainAndResolvesWhenDeniedOnServer() async {
        let auth = FakeOwnerAuth(availability: .available(biometry: .faceID), result: .authenticated)
        let model = ApprovalModel(
            item: makeItem(),
            initialDetail: Self.makeDetail(allowed: true),
            fetchDetail: { _ in
                Self.makeDetail(
                    state: "denied",
                    allowed: false,
                    code: "approval_not_open",
                    outcome: "It was denied and did not run."
                )
            },
            approveCall: { _ in fatalError("not called") },
            denyCall: { _ in throw PikaAPIError.http(status: 502, code: "bad_gateway") },
            ownerAuth: auth
        )
        await model.deny()
        XCTAssertEqual(
            model.outcome,
            ApprovalOutcome(kind: .denied, detail: "It was denied and did not run.")
        )
    }

    func testDenyPreservesKnownBotNameWhenDetailOmitsIt() async {
        let auth = FakeOwnerAuth(availability: .available(biometry: .faceID), result: .authenticated)
        let model = ApprovalModel(
            item: makeItem(),
            initialDetail: nil,
            fetchDetail: { _ in Self.makeDetail(botName: nil) },
            approveCall: { _ in fatalError("not called") },
            denyCall: { _ in fatalError("not called") },
            ownerAuth: auth
        )
        await model.reloadDetail()
        XCTAssertEqual(model.item.botName, "Release Bot")
    }

    // MARK: - PikaAPI + StandIn integration

    func testPikaAPIGetItemDenyAndApproveAgainstStandInNeverExposeResult() async throws {
        let fixture = try StandInFixtures.data("attention-list.json")
        let standIn = StandInServer(host: "approval.pika.test", basePath: "/u/alice", fixture: fixture)
        let browser = StandInBrowser(server: standIn)
        let flow = SignInFlow(base: standIn.base, session: standIn.guardedSession())
        let token = try await flow.run(authenticator: browser)

        let itemDetailData = try StandInFixtures.data("item-approval-open.json")
        standIn.setItemHandler { id, req in
            XCTAssertEqual(id, "apr_1")
            XCTAssertEqual(req.headers["Authorization"], "Bearer \(token)")
            return StandInResponse(
                status: 200,
                headers: ["Content-Type": "application/json", "Cache-Control": "no-store"],
                body: itemDetailData
            )
        }
        standIn.setResolveHandler { id, req in
            XCTAssertEqual(id, "apr_1")
            let action = req.jsonBody["action"] as? String
            if action == "deny" {
                return StandInResponse.json(200, [
                    "ok": true,
                    "command": "approval_deny",
                    "approvalId": "apr_1",
                    "state": "denied",
                    "projRev": 2,
                    "transitioned": true,
                ])
            }
            // Even if a misbehaving server puts a `result` field in the reply, PikaAPI discards it.
            return StandInResponse.json(200, [
                "ok": true,
                "approvalId": "apr_1",
                "state": "completed",
                "outcome": "The tool finished.",
                "result": ["secret": "TOOL_OUTPUT_MUST_NEVER_APPEAR"],
            ])
        }

        let api = PikaAPI(base: standIn.base, token: token, session: standIn.guardedSession())
        let detail = try await api.fetchAttentionItem(id: "apr_1")
        XCTAssertEqual(detail.item.itemId, "apr_1")
        XCTAssertEqual(detail.call?.destination?.url, "https://mcp.example.com/github")
        XCTAssertTrue(detail.phoneApprove.allowed)
        XCTAssertNil(detail.phoneApprove.code)

        let denyReply = try await api.denyApproval(id: "apr_1")
        XCTAssertTrue(denyReply.transitioned)
        XCTAssertEqual(denyReply.state, "denied")

        let approveResult = try await api.approveApproval(id: "apr_1")
        guard case .settled(let reply) = approveResult else {
            return XCTFail("expected settled approve reply")
        }
        XCTAssertEqual(reply.state, "completed")
        XCTAssertEqual(reply.outcome, "The tool finished.")
        XCTAssertFalse(String(describing: reply).contains("TOOL_OUTPUT_MUST_NEVER_APPEAR"))

        // 409 phone_cannot_approve parses details.reason cleanly.
        standIn.setResolveHandler { _, _ in
            StandInResponse.json(409, [
                "error": "phone_cannot_approve",
                "details": ["reason": "destination_not_recorded"],
            ])
        }
        do {
            _ = try await api.approveApproval(id: "apr_1")
            XCTFail("expected 409")
        } catch let error as PikaAPIError {
            XCTAssertEqual(
                error,
                .http(status: 409, code: "phone_cannot_approve", state: nil, reason: "destination_not_recorded")
            )
        }
    }

    func testNeedsModelActionInvalidatesStaleLoadAndKeepsOutcomeCard() async {
        let item = makeItem()
        let loadStarted = AsyncSignal()
        let releaseFirstLoad = AsyncGate()
        let loadCount = Counter()

        let loader = InboxLoader(fetch: { _ in
            let n = loadCount.incrementAndGet()
            if n == 1 {
                await loadStarted.signal()
                await releaseFirstLoad.wait()
                return AttentionListResponse(attentionSeq: 12, items: [item], hasMore: false)
            }
            return AttentionListResponse(attentionSeq: 13, items: [], hasMore: false)
        })

        let needs = NeedsModel(
            address: address,
            loader: loader,
            draftStore: MemoryDraftStore(),
            detailFetch: { _ in Self.makeDetail() },
            approveCall: { _ in fatalError("not called") },
            denyCall: { _ in
                DenyReply(ok: true, command: "approval_deny", approvalId: item.itemId, state: "denied", projRev: 2, transitioned: true)
            },
            ownerAuth: FakeOwnerAuth(availability: .available(biometry: .faceID), result: .authenticated)
        )

        // Start a list load that hangs on the wire.
        let staleLoad = Task { await needs.refresh() }
        await loadStarted.wait()

        // Deny the item while the stale load is still in flight.
        let approval = needs.approvalModel(for: item)
        await approval.deny()

        // Release the stale load; its reply must be discarded and the outcome card stays visible.
        await releaseFirstLoad.release()
        await staleLoad.value
        XCTAssertEqual(needs.outcomes[item.itemId]?.outcome, ApprovalOutcome(kind: .denied, detail: nil))
        XCTAssertEqual(needs.displayEntries.count, 1)
        if case .outcome(let record) = needs.displayEntries.first {
            XCTAssertEqual(record.outcome.kind, .denied)
        } else {
            XCTFail("expected outcome card to stay visible")
        }

        // Explicit pull-to-refresh clears settled outcome cards once closed on the server.
        await needs.pullToRefresh()
        XCTAssertTrue(needs.outcomes.isEmpty)
        XCTAssertTrue(needs.displayEntries.isEmpty)
    }

    func testCheckAgainTransitionsUnconfirmedToCompletedOrResumesExecuting() async {
        let clock = FakeClock(start)
        let auth = FakeOwnerAuth(availability: .available(biometry: .faceID), result: .authenticated)
        let script = DetailScript([
            .detail(Self.makeDetail(state: "executing")),
            .detail(Self.makeDetail(state: "completed", outcome: "The tool finished.")),
        ])

        let model = ApprovalModel(
            item: makeItem(),
            initialDetail: Self.makeDetail(allowed: true),
            initialOutcome: ApprovalOutcome(
                kind: .deliveryUnconfirmed(
                    action: .approve,
                    canRetryApprove: false,
                    canRetryDeny: false,
                    offersCheckAgain: true
                ),
                detail: nil
            ),
            fetchDetail: { _ in try script.next() },
            approveCall: { _ in fatalError("not called") },
            denyCall: { _ in fatalError("not called") },
            ownerAuth: auth,
            clock: { clock.now },
            sleep: { _ in clock.advance(3) }
        )
        model.appear(token: UUID())
        await model.checkAgain()
        await model.waitForPollingToFinish()
        XCTAssertEqual(model.outcome, ApprovalOutcome(kind: .approved, detail: "The tool finished."))
    }

    func testPhoneCannotApprove409HidesApproveAndKeepsDeny() async {
        let auth = FakeOwnerAuth(availability: .available(biometry: .faceID), result: .authenticated)
        let denyCount = Counter()
        let model = ApprovalModel(
            item: makeItem(),
            initialDetail: Self.makeDetail(allowed: true),
            fetchDetail: { _ in Self.makeDetail(allowed: false, code: "tool_not_allowed") },
            approveCall: { _ in
                throw PikaAPIError.http(
                    status: 409,
                    code: "phone_cannot_approve",
                    state: nil,
                    reason: "tool_not_allowed"
                )
            },
            denyCall: { _ in
                denyCount.increment()
                return DenyReply(ok: true, command: "approval_deny", approvalId: "apr_1", state: "denied", projRev: 2, transitioned: true)
            },
            ownerAuth: auth
        )

        await model.approve()
        XCTAssertEqual(
            model.outcome,
            ApprovalOutcome(
                kind: .phoneCannotApprove(code: "tool_not_allowed"),
                detail: "This tool cannot be approved on iPhone."
            )
        )
        XCTAssertFalse(model.showsApproveButton)
        XCTAssertTrue(model.showsDenyButton)
        XCTAssertTrue(model.canDeny(isOffline: false))

        await model.deny()
        XCTAssertEqual(denyCount.value, 1)
        XCTAssertEqual(model.outcome, ApprovalOutcome(kind: .denied, detail: nil))
    }

    func testUnauthorizedDuringApproveDenyDetailOrPollTriggersCallback() async {
        let auth = FakeOwnerAuth(availability: .available(biometry: .faceID), result: .authenticated)

        // 1. Detail fetch 401
        let unauth1 = Counter()
        let m1 = ApprovalModel(
            item: makeItem(),
            fetchDetail: { _ in throw PikaAPIError.unauthorized },
            approveCall: { _ in fatalError("not called") },
            denyCall: { _ in fatalError("not called") },
            ownerAuth: auth,
            onUnauthorized: { unauth1.increment() }
        )
        await m1.reloadDetail()
        XCTAssertEqual(unauth1.value, 1)

        // 2. Approve 401
        let unauth2 = Counter()
        let m2 = ApprovalModel(
            item: makeItem(),
            initialDetail: Self.makeDetail(allowed: true),
            fetchDetail: { _ in Self.makeDetail() },
            approveCall: { _ in throw PikaAPIError.unauthorized },
            denyCall: { _ in fatalError("not called") },
            ownerAuth: auth,
            onUnauthorized: { unauth2.increment() }
        )
        await m2.approve()
        XCTAssertEqual(unauth2.value, 1)

        // 3. Deny 401
        let unauth3 = Counter()
        let m3 = ApprovalModel(
            item: makeItem(),
            initialDetail: Self.makeDetail(allowed: true),
            fetchDetail: { _ in Self.makeDetail() },
            approveCall: { _ in fatalError("not called") },
            denyCall: { _ in throw PikaAPIError.unauthorized },
            ownerAuth: auth,
            onUnauthorized: { unauth3.increment() }
        )
        await m3.deny()
        XCTAssertEqual(unauth3.value, 1)

        // 4. Poll 401
        let unauth4 = Counter()
        let clock = FakeClock(start)
        let m4 = ApprovalModel(
            item: makeItem(),
            initialDetail: Self.makeDetail(allowed: true),
            fetchDetail: { _ in throw PikaAPIError.unauthorized },
            approveCall: { _ in .executing(ApproveReply(ok: true, approvalId: "apr_1", state: "executing", outcome: nil)) },
            denyCall: { _ in fatalError("not called") },
            ownerAuth: auth,
            clock: { clock.now },
            sleep: { _ in clock.advance(3) },
            onUnauthorized: { unauth4.increment() }
        )
        m4.appear(token: UUID())
        await m4.approve()
        await m4.waitForPollingToFinish()
        XCTAssertEqual(unauth4.value, 1)
    }

    func testNotFoundDuringDetailSetsGone() async {
        let auth = FakeOwnerAuth(availability: .available(biometry: .faceID), result: .authenticated)
        let model = ApprovalModel(
            item: makeItem(),
            fetchDetail: { _ in throw PikaAPIError.http(status: 404, code: "not_found") },
            approveCall: { _ in fatalError("not called") },
            denyCall: { _ in fatalError("not called") },
            ownerAuth: auth
        )
        await model.reloadDetail()
        XCTAssertEqual(model.outcome, ApprovalOutcome(kind: .gone, detail: nil))
    }

    func testApprove409DestinationChangedKeepsServerMessageAndClosesApproval() async {
        let auth = FakeOwnerAuth(availability: .available(biometry: .faceID), result: .authenticated)
        let serverMessage = "The settings of this tool changed after you were asked, so the approval was cancelled. The Bot may ask again."
        let model = ApprovalModel(
            item: makeItem(),
            initialDetail: Self.makeDetail(allowed: true),
            fetchDetail: { _ in
                Self.makeDetail(
                    state: "cancelled",
                    allowed: false,
                    code: "approval_not_open",
                    outcome: "The address changed or was not recorded. It did not run."
                )
            },
            approveCall: { _ in
                throw PikaAPIError.http(
                    status: 409,
                    code: "destination_changed",
                    state: "cancelled",
                    reason: nil,
                    message: serverMessage
                )
            },
            denyCall: { _ in fatalError("not called") },
            ownerAuth: auth
        )

        await model.approve()
        XCTAssertEqual(model.outcome, ApprovalOutcome(kind: .cancelled, detail: serverMessage))
        XCTAssertFalse(model.showsApproveButton)
        XCTAssertFalse(model.showsDenyButton)
    }

    func testApprove503DestinationUnavailableKeepsApprovalOpenForRetry() async {
        let auth = FakeOwnerAuth(availability: .available(biometry: .faceID), result: .authenticated)
        let serverMessage = "The destination could not be loaded; the approval is still open."
        let attempts = Counter()
        let model = ApprovalModel(
            item: makeItem(),
            initialDetail: Self.makeDetail(allowed: true),
            fetchDetail: { _ in Self.makeDetail(allowed: true) },
            approveCall: { _ in
                if attempts.incrementAndGet() == 1 {
                    throw PikaAPIError.http(
                        status: 503,
                        code: "destination_unavailable",
                        message: serverMessage
                    )
                }
                return .settled(ApproveReply(ok: true, approvalId: "apr_1", state: "completed", outcome: "The tool finished."))
            },
            denyCall: { _ in fatalError("not called") },
            ownerAuth: auth
        )

        await model.approve()
        XCTAssertEqual(
            model.outcome,
            ApprovalOutcome(kind: .notApproved(code: "destination_unavailable"), detail: serverMessage)
        )
        XCTAssertTrue(model.showsApproveButton)
        XCTAssertTrue(model.canApprove(isOffline: false))
        XCTAssertTrue(model.showsDenyButton)

        // Retrying after 503 destination_unavailable succeeds because the approval stayed open.
        await model.approve()
        XCTAssertEqual(attempts.value, 2)
        XCTAssertEqual(model.outcome, ApprovalOutcome(kind: .approved, detail: "The tool finished."))
    }

    func testPercentEncodedItemIDWithSpecialCharacters() async throws {
        let fixture = try StandInFixtures.data("attention-list.json")
        let standIn = StandInServer(host: "encode.pika.test", basePath: "/u/bob", fixture: fixture)
        let browser = StandInBrowser(server: standIn)
        let flow = SignInFlow(base: standIn.base, session: standIn.guardedSession())
        let token = try await flow.run(authenticator: browser)

        let specialID = "apr:bot_1/a?b#c"
        standIn.setResolveHandler { id, _ in
            XCTAssertEqual(id, specialID)
            return StandInResponse.json(200, [
                "ok": true,
                "command": "approval_deny",
                "approvalId": id,
                "state": "denied",
                "projRev": 2,
                "transitioned": true,
            ])
        }
        let api = PikaAPI(base: standIn.base, token: token, session: standIn.guardedSession())
        let reply = try await api.denyApproval(id: specialID)
        XCTAssertEqual(reply.approvalId, specialID)
    }

    // MARK: - Corrections & edge-case coverage

    func testListRefreshReconcilesRunningCardAfterOwnerLeavesPage() async {
        let openItem = makeItem(id: "apr_run")
        let clock = FakeClock(start)
        let runLoads = Counter()
        let runDetails = Counter()
        let pageToken = UUID()
        let runScript = DetailScript([
            .detail(Self.makeDetail(id: "apr_run", state: "open", allowed: true)),
            .detail(Self.makeDetail(id: "apr_run", state: "completed", outcome: "The tool finished.")),
        ])
        let runLoader = InboxLoader(fetch: { _ in
            if runLoads.incrementAndGet() == 1 {
                return AttentionListResponse(attentionSeq: 12, items: [openItem], hasMore: false)
            }
            return AttentionListResponse(attentionSeq: 13, items: [], hasMore: false)
        })
        let runNeeds = NeedsModel(
            address: address,
            loader: runLoader,
            draftStore: MemoryDraftStore(),
            detailFetch: { _ in
                runDetails.increment()
                return try runScript.next()
            },
            approveCall: { _ in
                .executing(ApproveReply(ok: true, approvalId: "apr_run", state: "executing", outcome: nil))
            },
            denyCall: { _ in fatalError("not called") },
            ownerAuth: FakeOwnerAuth(availability: .available(biometry: .faceID), result: .authenticated),
            clock: { clock.now },
            sleep: { _ in try await Task.sleep(for: .seconds(60)) }
        )

        await runNeeds.refresh()
        let runModel = runNeeds.approvalModel(for: openItem)
        runModel.appear(token: pageToken)
        await runModel.reloadDetail()
        XCTAssertEqual(runDetails.value, 1)

        await runModel.approve()
        XCTAssertEqual(runNeeds.outcomes["apr_run"]?.outcome, ApprovalOutcome(kind: .running, detail: nil))

        // Owner leaves the page so ApprovalModel stops polling.
        runModel.disappear(token: pageToken)
        XCTAssertFalse(runModel.isVisible)

        // Next list refresh no longer lists apr_run -> reads detail once and shows real outcome.
        await runNeeds.refresh()
        XCTAssertEqual(runDetails.value, 2)
        XCTAssertEqual(
            runNeeds.outcomes["apr_run"]?.outcome,
            ApprovalOutcome(kind: .approved, detail: "The tool finished.")
        )

        // Subsequent refresh must not re-read a settled outcome.
        await runNeeds.refresh()
        XCTAssertEqual(runDetails.value, 2)
    }

    func testListRefreshReconcilesDeliveryUnconfirmedCardAfterOwnerLeavesPage() async {
        let item = makeItem(id: "apr_lost")
        let loadCount = Counter()
        let detailReads = Counter()
        let clock = FakeClock(start)
        let script = DetailScript([
            .detail(Self.makeDetail(id: "apr_lost", state: "open", allowed: true)),
            .detail(Self.makeDetail(id: "apr_lost", state: "cancelled", outcome: "The Bot was paused. It did not run.")),
        ])

        let loader = InboxLoader(fetch: { _ in
            if loadCount.incrementAndGet() == 1 {
                return AttentionListResponse(attentionSeq: 12, items: [item], hasMore: false)
            }
            return AttentionListResponse(attentionSeq: 13, items: [], hasMore: false)
        })
        let needs = NeedsModel(
            address: address,
            loader: loader,
            draftStore: MemoryDraftStore(),
            detailFetch: { _ in
                detailReads.increment()
                return try script.next()
            },
            approveCall: { _ in
                throw PikaAPIError.http(status: 504, code: "cloud_conv_timeout")
            },
            denyCall: { _ in fatalError("not called") },
            ownerAuth: FakeOwnerAuth(availability: .available(biometry: .faceID), result: .authenticated),
            clock: { clock.now },
            sleep: { _ in try await Task.sleep(for: .seconds(60)) }
        )

        await needs.refresh()
        let model = needs.approvalModel(for: item)
        let token = UUID()
        model.appear(token: token)
        await model.reloadDetail()
        XCTAssertEqual(detailReads.value, 1)

        await model.approve()
        if case .deliveryUnconfirmed = needs.outcomes["apr_lost"]?.outcome.kind {
            // expected
        } else {
            return XCTFail("expected deliveryUnconfirmed")
        }

        // Leaving the page stops polling and enables Check again on the list card.
        model.disappear(token: token)
        XCTAssertEqual(needs.outcomes["apr_lost"]?.outcome.offersCheckAgain, true)

        // List refresh no longer lists apr_lost -> reads detail once and updates to Cancelled.
        await needs.refresh()
        XCTAssertEqual(detailReads.value, 2)
        XCTAssertEqual(
            needs.outcomes["apr_lost"]?.outcome,
            ApprovalOutcome(kind: .cancelled, detail: "The Bot was paused. It did not run.")
        )

        // Later refresh does not re-read settled detail.
        await needs.refresh()
        XCTAssertEqual(detailReads.value, 2)
    }

    func testOpenPageKeepsModelAndShowsStateWhenItemExpiresElsewhereOrDuringApprove() async {
        // 1. Item expires while the Review page is open.
        let item = makeItem(id: "apr_open_exp")
        let loadCount = Counter()
        let detailReads = Counter()
        let script = DetailScript([
            .detail(Self.makeDetail(id: "apr_open_exp", state: "open", allowed: true)),
            .detail(Self.makeDetail(id: "apr_open_exp", state: "expired", allowed: false, code: "approval_not_open")),
        ])
        let loader = InboxLoader(fetch: { _ in
            if loadCount.incrementAndGet() == 1 {
                return AttentionListResponse(attentionSeq: 12, items: [item], hasMore: false)
            }
            return AttentionListResponse(attentionSeq: 13, items: [], hasMore: false)
        })
        let needs = NeedsModel(
            address: address,
            loader: loader,
            draftStore: MemoryDraftStore(),
            detailFetch: { _ in
                detailReads.increment()
                return try script.next()
            },
            approveCall: { _ in fatalError("not called") },
            denyCall: { _ in fatalError("not called") },
            ownerAuth: FakeOwnerAuth(availability: .available(biometry: .faceID), result: .authenticated)
        )

        await needs.refresh()
        let openModel = needs.approvalModel(for: item)
        let token = UUID()
        openModel.appear(token: token)
        await openModel.reloadDetail()
        XCTAssertEqual(detailReads.value, 1)

        // Refresh drops item from open list -> open page keeps the SAME model and reads its real state.
        await needs.refresh()
        XCTAssertTrue(needs.approvalModel(forID: item.itemId) === openModel)
        XCTAssertEqual(detailReads.value, 2)
        XCTAssertEqual(
            openModel.outcome,
            ApprovalOutcome(kind: .expired(atMs: 1_767_367_800_000), detail: nil)
        )
        openModel.disappear(token: token)

        // 2. Refresh drops item while approve() is in flight -> model stays alive and shows approve outcome.
        let inFlightItem = makeItem(id: "apr_inflight")
        let approveStarted = AsyncSignal()
        let releaseApprove = AsyncGate()
        let inFlightLoads = Counter()
        let inFlightLoader = InboxLoader(fetch: { _ in
            if inFlightLoads.incrementAndGet() == 1 {
                return AttentionListResponse(attentionSeq: 1, items: [inFlightItem], hasMore: false)
            }
            return AttentionListResponse(attentionSeq: 2, items: [], hasMore: false)
        })
        let inFlightNeeds = NeedsModel(
            address: address,
            loader: inFlightLoader,
            draftStore: MemoryDraftStore(),
            detailFetch: { _ in Self.makeDetail(id: "apr_inflight", state: "open", allowed: true) },
            approveCall: { _ in
                await approveStarted.signal()
                await releaseApprove.wait()
                return .settled(ApproveReply(ok: true, approvalId: "apr_inflight", state: "completed", outcome: "The tool finished."))
            },
            denyCall: { _ in fatalError("not called") },
            ownerAuth: FakeOwnerAuth(availability: .available(biometry: .faceID), result: .authenticated)
        )
        await inFlightNeeds.refresh()
        let inFlightModel = inFlightNeeds.approvalModel(for: inFlightItem)
        inFlightModel.appear(token: UUID())
        await inFlightModel.reloadDetail()

        let approveTask = Task { await inFlightModel.approve() }
        await approveStarted.wait()

        // List refresh completes while approve is still on the wire.
        await inFlightNeeds.refresh()
        XCTAssertTrue(inFlightNeeds.approvalModel(forID: "apr_inflight") === inFlightModel)
        XCTAssertNil(inFlightModel.outcome)

        await releaseApprove.release()
        await approveTask.value
        XCTAssertEqual(
            inFlightModel.outcome,
            ApprovalOutcome(kind: .approved, detail: "The tool finished.")
        )
    }

    func testApproveOnComputerNoticeHiddenWhileLoadingOrFailed() async {
        let auth = FakeOwnerAuth(availability: .available(biometry: .faceID), result: .authenticated)
        let started = AsyncSignal()
        let release = AsyncGate()

        let model = ApprovalModel(
            item: makeItem(),
            initialDetail: nil,
            fetchDetail: { _ in
                await started.signal()
                await release.wait()
                throw PikaAPIError.offline
            },
            approveCall: { _ in fatalError("not called") },
            denyCall: { _ in fatalError("not called") },
            ownerAuth: auth
        )

        // Idle: never say "Approve this on a computer".
        XCTAssertFalse(model.showsApproveOnComputerNotice)
        XCTAssertNil(model.reviewPresentation().refusalReason)

        // Loading: never say "Approve this on a computer".
        let loadTask = Task { await model.reloadDetail() }
        await started.wait()
        XCTAssertEqual(model.detailLoadState, .loading)
        XCTAssertFalse(model.showsApproveOnComputerNotice)
        XCTAssertNil(model.reviewPresentation().refusalReason)

        // Failed: never say "Approve this on a computer".
        await release.release()
        await loadTask.value
        XCTAssertEqual(model.detailLoadState, .failed(offline: true))
        XCTAssertFalse(model.showsApproveOnComputerNotice)
        XCTAssertNil(model.reviewPresentation().refusalReason)

        // Loaded and refused by server: now say "Approve this on a computer".
        let refusedModel = ApprovalModel(
            item: makeItem(),
            initialDetail: Self.makeDetail(allowed: false, code: "tool_not_allowed"),
            fetchDetail: { _ in Self.makeDetail(allowed: false, code: "tool_not_allowed") },
            approveCall: { _ in fatalError("not called") },
            denyCall: { _ in fatalError("not called") },
            ownerAuth: auth
        )
        XCTAssertTrue(refusedModel.showsApproveOnComputerNotice)
        XCTAssertEqual(refusedModel.reviewPresentation().refusalReason, "This tool cannot be approved on iPhone.")
    }

    func testTimeLeftUpdatesWhilePageIsOpenAndStopsWhenClosed() async {
        // Expires 26 minutes after `start`.
        let expiresAtMs = Int64(start.timeIntervalSince1970 * 1000) + 26 * 60_000
        let clock = FakeClock(start)
        let tickCount = Counter()
        let firstTickDone = AsyncSignal()
        let releaseSecondTick = AsyncGate()

        let model = ApprovalModel(
            item: makeItem(expiresAt: expiresAtMs),
            initialDetail: AttentionItemDetailResponse(
                item: makeItem(expiresAt: expiresAtMs),
                call: ApprovalCall(
                    approvalId: "apr_1",
                    conversationId: "cc_1",
                    botId: "bot_1",
                    toolName: "document_edit",
                    state: "open",
                    createdAt: 1_767_360_000_000,
                    updatedAt: 1_767_360_000_000,
                    expiresAt: expiresAtMs,
                    complete: true,
                    argsBytes: 34,
                    args: .object(["documentId": .string("doc_1")]),
                    target: nil
                ),
                phoneApprove: PhoneApprove(allowed: true, code: nil)
            ),
            fetchDetail: { _ in Self.makeDetail() },
            approveCall: { _ in fatalError("not called") },
            denyCall: { _ in fatalError("not called") },
            ownerAuth: FakeOwnerAuth(availability: .available(biometry: .faceID), result: .authenticated),
            clock: { clock.now },
            clockSleep: { _ in
                let n = tickCount.incrementAndGet()
                if n == 1 {
                    clock.advance(60)
                    await firstTickDone.signal()
                } else {
                    await releaseSecondTick.wait()
                    try Task.checkCancellation()
                    clock.advance(25 * 60)
                }
            }
        )

        XCTAssertEqual(model.reviewPresentation().validUntilAmberSuffix, "26 min left")
        let token = UUID()
        model.appear(token: token)
        await firstTickDone.wait()
        // Yield once for MainActor updateNow() after first tick.
        await Task.yield()
        XCTAssertEqual(model.reviewPresentation().validUntilAmberSuffix, "25 min left")

        // Leave page -> clock task stops cleanly.
        model.disappear(token: token)
        await releaseSecondTick.release()
        await Task.yield()
        XCTAssertEqual(model.reviewPresentation().validUntilAmberSuffix, "25 min left")
    }

    func testBackgroundAndReturnPausesPollingAndResumesUntilSettled() async {
        let clock = FakeClock(start)
        let auth = FakeOwnerAuth(availability: .available(biometry: .faceID), result: .authenticated)
        let firstSleepEntered = AsyncSignal()
        let releaseFirstSleep = AsyncGate()
        let pollCalls = Counter()

        let model = ApprovalModel(
            item: makeItem(),
            initialDetail: Self.makeDetail(allowed: true),
            fetchDetail: { _ in
                let n = pollCalls.incrementAndGet()
                if n == 1 {
                    return Self.makeDetail(state: "executing")
                }
                return Self.makeDetail(state: "completed", outcome: "The tool finished.")
            },
            approveCall: { _ in
                .executing(ApproveReply(ok: true, approvalId: "apr_1", state: "executing", outcome: nil))
            },
            denyCall: { _ in fatalError("not called") },
            ownerAuth: auth,
            clock: { clock.now },
            sleep: { _ in
                if pollCalls.value == 0 {
                    await firstSleepEntered.signal()
                    await releaseFirstSleep.wait()
                    try Task.checkCancellation()
                }
                clock.advance(3)
            }
        )

        let token = UUID()
        model.appear(token: token)
        await model.approve()
        await firstSleepEntered.wait()

        // Backgrounding cancels the in-flight poll sleep; no detail requests happen while backgrounded.
        model.setBackgrounded(true)
        await releaseFirstSleep.release()
        await model.waitForPollingToFinish()
        XCTAssertEqual(pollCalls.value, 0)
        XCTAssertEqual(model.outcome, ApprovalOutcome(kind: .running, detail: nil))

        // Time passes while backgrounded; returning to foreground updates nowMs and resumes polling.
        clock.advance(12)
        model.setBackgrounded(false)
        XCTAssertEqual(model.nowMs, Int64(clock.now.timeIntervalSince1970 * 1000))
        await model.waitForPollingToFinish()

        XCTAssertEqual(pollCalls.value, 2)
        XCTAssertEqual(model.outcome, ApprovalOutcome(kind: .approved, detail: "The tool finished."))
        model.disappear(token: token)
    }

    func testFailedFaceIDShowsErrorNeverCallsServerAndAllowsRetry() async {
        let auth = FakeOwnerAuth(availability: .available(biometry: .faceID), result: .failed)
        let approveCount = Counter()
        let model = ApprovalModel(
            item: makeItem(),
            initialDetail: Self.makeDetail(allowed: true),
            fetchDetail: { _ in Self.makeDetail(allowed: true) },
            approveCall: { _ in
                approveCount.increment()
                return .settled(ApproveReply(ok: true, approvalId: "apr_1", state: "completed", outcome: "The tool finished."))
            },
            denyCall: { _ in fatalError("not called") },
            ownerAuth: auth
        )

        await model.approve()
        XCTAssertEqual(auth.authenticateCalls, 1)
        XCTAssertEqual(approveCount.value, 0)
        XCTAssertNil(model.outcome)
        XCTAssertEqual(model.authError, "Could not verify your identity")
        XCTAssertTrue(model.canApprove(isOffline: false))
    }

    func testPrivacyCoverDoesNotCoverDuringOwnFaceIDPrompt() async {
        // Pure policy truth table.
        XCTAssertFalse(PrivacyCoverPolicy.shouldCover(isActive: true, isBackground: false, isAuthenticatingOwner: false))
        XCTAssertFalse(PrivacyCoverPolicy.shouldCover(isActive: true, isBackground: false, isAuthenticatingOwner: true))
        XCTAssertFalse(PrivacyCoverPolicy.shouldCover(isActive: false, isBackground: false, isAuthenticatingOwner: true))
        XCTAssertTrue(PrivacyCoverPolicy.shouldCover(isActive: false, isBackground: false, isAuthenticatingOwner: false))
        XCTAssertTrue(PrivacyCoverPolicy.shouldCover(isActive: false, isBackground: true, isAuthenticatingOwner: true))
        XCTAssertTrue(PrivacyCoverPolicy.shouldCover(isActive: false, isBackground: true, isAuthenticatingOwner: false))

        // Live NeedsModel flag tracks Face ID start and end.
        let authStarted = AsyncSignal()
        let releaseAuth = AsyncGate()
        let gatedAuth = GatedOwnerAuth(onStart: { await authStarted.signal() }, gate: releaseAuth, result: .cancelled)
        let item = makeItem()
        let needs = NeedsModel(
            address: address,
            loader: InboxLoader(fetch: { _ in AttentionListResponse(attentionSeq: 1, items: [item], hasMore: false) }),
            draftStore: MemoryDraftStore(),
            detailFetch: { _ in Self.makeDetail(allowed: true) },
            approveCall: { _ in fatalError("cancelled auth must not call approve") },
            denyCall: { _ in fatalError("not called") },
            ownerAuth: gatedAuth
        )
        await needs.refresh()
        let model = needs.approvalModel(for: item)
        await model.reloadDetail()
        XCTAssertFalse(needs.isAuthenticatingOwner)

        let task = Task { await model.approve() }
        await authStarted.wait()
        XCTAssertTrue(model.isAuthenticating)
        XCTAssertTrue(needs.isAuthenticatingOwner)

        await releaseAuth.release()
        await task.value
        XCTAssertFalse(model.isAuthenticating)
        XCTAssertFalse(needs.isAuthenticatingOwner)
    }

    func testMismatchedIDsInRepliesAndUnreadableArgumentsBlockApprove() async {
        let auth = FakeOwnerAuth(availability: .available(biometry: .faceID), result: .authenticated)
        let item = makeItem(id: "apr_1")

        // 1. Detail reply with wrong itemId is rejected on load.
        let wrongItemModel = ApprovalModel(
            item: item,
            fetchDetail: { _ in Self.makeDetail(id: "apr_other") },
            approveCall: { _ in fatalError("not called") },
            denyCall: { _ in fatalError("not called") },
            ownerAuth: auth
        )
        await wrongItemModel.reloadDetail()
        XCTAssertNil(wrongItemModel.detail)
        XCTAssertEqual(wrongItemModel.detailLoadState, .failed(offline: false))
        XCTAssertFalse(wrongItemModel.showsApproveButton)

        // 2. Detail reply with mismatched call.approvalId is rejected.
        let wrongCallDetail = AttentionItemDetailResponse(
            item: item,
            call: ApprovalCall(
                approvalId: "apr_other",
                conversationId: "cc_1",
                botId: "bot_1",
                toolName: "document_edit",
                state: "open",
                createdAt: 1,
                updatedAt: 1,
                expiresAt: 2,
                complete: true,
                argsBytes: 10,
                args: .object(["x": .string("1")]),
                target: nil
            ),
            phoneApprove: PhoneApprove(allowed: true, code: nil)
        )
        let wrongCallModel = ApprovalModel(
            item: item,
            fetchDetail: { _ in wrongCallDetail },
            approveCall: { _ in fatalError("not called") },
            denyCall: { _ in fatalError("not called") },
            ownerAuth: auth
        )
        await wrongCallModel.reloadDetail()
        XCTAssertNil(wrongCallModel.detail)
        XCTAssertFalse(wrongCallModel.showsApproveButton)

        // 3. Unreadable arguments (nil call, complete: false, nil args, non-object args) block Approve even if allowed: true.
        let unreadableDetails: [AttentionItemDetailResponse] = [
            AttentionItemDetailResponse(item: item, call: nil, phoneApprove: PhoneApprove(allowed: true, code: nil)),
            AttentionItemDetailResponse(
                item: item,
                call: ApprovalCall(
                    approvalId: "apr_1", conversationId: "cc_1", botId: "bot_1",
                    toolName: "document_edit", state: "open", createdAt: 1, updatedAt: 1, expiresAt: 2,
                    complete: false, argsBytes: 300_000, args: nil, target: nil
                ),
                phoneApprove: PhoneApprove(allowed: true, code: nil)
            ),
            AttentionItemDetailResponse(
                item: item,
                call: ApprovalCall(
                    approvalId: "apr_1", conversationId: "cc_1", botId: "bot_1",
                    toolName: "document_edit", state: "open", createdAt: 1, updatedAt: 1, expiresAt: 2,
                    complete: true, argsBytes: 10, args: nil, target: nil
                ),
                phoneApprove: PhoneApprove(allowed: true, code: nil)
            ),
            AttentionItemDetailResponse(
                item: item,
                call: ApprovalCall(
                    approvalId: "apr_1", conversationId: "cc_1", botId: "bot_1",
                    toolName: "document_edit", state: "open", createdAt: 1, updatedAt: 1, expiresAt: 2,
                    complete: true, argsBytes: 10, args: .array([.string("a")]), target: nil
                ),
                phoneApprove: PhoneApprove(allowed: true, code: nil)
            ),
        ]
        for badDetail in unreadableDetails {
            let m = ApprovalModel(
                item: item,
                initialDetail: badDetail,
                fetchDetail: { _ in badDetail },
                approveCall: { _ in fatalError("unreadable args must not call approve") },
                denyCall: { _ in fatalError("not called") },
                ownerAuth: auth
            )
            XCTAssertFalse(m.showsApproveButton)
            XCTAssertFalse(m.canApprove(isOffline: false))
        }

        // 4. Approve reply with wrong approvalId is never accepted as Approved.
        let wrongApproveReplyModel = ApprovalModel(
            item: item,
            initialDetail: Self.makeDetail(allowed: true),
            fetchDetail: { _ in Self.makeDetail(allowed: true) },
            approveCall: { _ in
                .settled(ApproveReply(ok: true, approvalId: "apr_WRONG", state: "completed", outcome: "The tool finished."))
            },
            denyCall: { _ in fatalError("not called") },
            ownerAuth: auth
        )
        await wrongApproveReplyModel.approve()
        if case .deliveryUnconfirmed(action: .approve, _, _, _) = wrongApproveReplyModel.outcome?.kind {
            // expected
        } else {
            XCTFail("mismatched ApproveReply approvalId must become deliveryUnconfirmed, got \(String(describing: wrongApproveReplyModel.outcome))")
        }

        // 5. Deny reply with wrong approvalId is never accepted as Denied.
        let wrongDenyReplyModel = ApprovalModel(
            item: item,
            initialDetail: Self.makeDetail(allowed: true),
            fetchDetail: { _ in Self.makeDetail(state: "open", allowed: true) },
            approveCall: { _ in fatalError("not called") },
            denyCall: { _ in
                DenyReply(ok: true, command: "approval_deny", approvalId: "apr_WRONG", state: "denied", projRev: 2, transitioned: true)
            },
            ownerAuth: auth
        )
        await wrongDenyReplyModel.deny()
        if case .deliveryUnconfirmed(action: .deny, _, _, _) = wrongDenyReplyModel.outcome?.kind {
            // expected
        } else {
            XCTFail("mismatched DenyReply approvalId must become deliveryUnconfirmed, got \(String(describing: wrongDenyReplyModel.outcome))")
        }
    }

    func testDeny403And404And409And410ShowNotDeniedWithoutReadingDetail() async {
        let auth = FakeOwnerAuth(availability: .available(biometry: .faceID), result: .authenticated)
        let cases: [(Int, String?, String?)] = [
            (403, "forbidden", "forbidden"),
            (404, "approval_not_found", "approval_not_found"),
            (409, "approval_owned_by_conversation_do", "approval_owned_by_conversation_do"),
            (410, "conversation_deleted", "conversation_deleted"),
        ]
        for (status, code, expectedCode) in cases {
            let detailReads = Counter()
            let model = ApprovalModel(
                item: makeItem(),
                initialDetail: Self.makeDetail(allowed: true),
                fetchDetail: { _ in
                    detailReads.increment()
                    return Self.makeDetail()
                },
                approveCall: { _ in fatalError("not called") },
                denyCall: { _ in throw PikaAPIError.http(status: status, code: code) },
                ownerAuth: auth
            )
            await model.deny()
            XCTAssertEqual(detailReads.value, 0, "\(status) \(code ?? "nil") must not re-read detail")
            XCTAssertEqual(
                model.outcome,
                ApprovalOutcome(
                    kind: .notDenied(code: expectedCode),
                    detail: ApprovalRefusalText.message(for: expectedCode)
                ),
                "\(status) \(code ?? "nil")"
            )
        }
    }

    func testApproveWithAllServerRefusalCodesShowsNotApprovedWithoutPolling() async {
        let auth = FakeOwnerAuth(availability: .available(biometry: .faceID), result: .authenticated)
        let cases: [(Int, String)] = [
            (503, "cloud_conv_disabled"),
            (400, "unsupported_cloud_uid"),
            (400, "bad_request"),
            (413, "payload_too_large"),
            (409, "approval_owned_by_conversation_do"),
            (502, "approval_binding_mismatch"),
            (404, "approval_not_found"),
        ]
        for (status, code) in cases {
            let detailReads = Counter()
            let model = ApprovalModel(
                item: makeItem(),
                initialDetail: Self.makeDetail(allowed: true),
                fetchDetail: { _ in
                    detailReads.increment()
                    return Self.makeDetail()
                },
                approveCall: { _ in throw PikaAPIError.http(status: status, code: code) },
                denyCall: { _ in fatalError("not called") },
                ownerAuth: auth
            )
            await model.approve()
            XCTAssertEqual(detailReads.value, 0, code)
            XCTAssertEqual(
                model.outcome,
                ApprovalOutcome(
                    kind: .notApproved(code: code),
                    detail: ApprovalRefusalText.message(for: code)
                ),
                code
            )
        }
    }
}

private final class GatedOwnerAuth: OwnerAuthenticating, @unchecked Sendable {
    private let onStart: @Sendable () async -> Void
    private let gate: AsyncGate
    private let result: OwnerAuthResult

    init(onStart: @escaping @Sendable () async -> Void, gate: AsyncGate, result: OwnerAuthResult) {
        self.onStart = onStart
        self.gate = gate
        self.result = result
    }

    func availability() -> OwnerAuthAvailability { .available(biometry: .faceID) }

    func authenticate(reason: String) async -> OwnerAuthResult {
        await onStart()
        await gate.wait()
        return result
    }
}

// MARK: - Test doubles

private final class FakeOwnerAuth: OwnerAuthenticating, @unchecked Sendable {
    private let lock = NSLock()
    private var currentAvailability: OwnerAuthAvailability
    private var nextResult: OwnerAuthResult
    private var authCount = 0

    init(availability: OwnerAuthAvailability, result: OwnerAuthResult) {
        self.currentAvailability = availability
        self.nextResult = result
    }

    var authenticateCalls: Int {
        lock.lock()
        defer { lock.unlock() }
        return authCount
    }

    func availability() -> OwnerAuthAvailability {
        lock.lock()
        defer { lock.unlock() }
        return currentAvailability
    }

    func authenticate(reason: String) async -> OwnerAuthResult {
        lock.withLock {
            authCount += 1
            return nextResult
        }
    }
}

private final class FakeClock: @unchecked Sendable {
    private let lock = NSLock()
    private var date: Date

    init(_ date: Date) {
        self.date = date
    }

    var now: Date {
        lock.lock()
        defer { lock.unlock() }
        return date
    }

    func advance(_ seconds: TimeInterval) {
        lock.lock()
        date = date.addingTimeInterval(seconds)
        lock.unlock()
    }
}

private final class Counter: @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0

    var value: Int {
        lock.lock()
        defer { lock.unlock() }
        return count
    }

    func increment() {
        lock.lock()
        count += 1
        lock.unlock()
    }

    func incrementAndGet() -> Int {
        lock.lock()
        defer { lock.unlock() }
        count += 1
        return count
    }
}

private final class RecordedSleeps: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [Duration] = []

    var values: [Duration] {
        lock.lock()
        defer { lock.unlock() }
        return items
    }

    func append(_ duration: Duration) {
        lock.lock()
        items.append(duration)
        lock.unlock()
    }
}

private final class DetailScript: @unchecked Sendable {
    enum Step: Sendable {
        case detail(AttentionItemDetailResponse)
        case error(PikaAPIError)
    }

    private let lock = NSLock()
    private var steps: [Step]

    init(_ steps: [Step]) {
        self.steps = steps
    }

    func next() throws -> AttentionItemDetailResponse {
        lock.lock()
        let step = steps.count > 1 ? steps.removeFirst() : steps[0]
        lock.unlock()
        switch step {
        case .detail(let detail): return detail
        case .error(let error): throw error
        }
    }
}

private actor AsyncSignal {
    private var waiters: [CheckedContinuation<Void, Never>] = []
    private var signaled = false

    func wait() async {
        if signaled { return }
        await withCheckedContinuation { waiters.append($0) }
    }

    func signal() {
        signaled = true
        let pending = waiters
        waiters.removeAll()
        for waiter in pending { waiter.resume() }
    }
}

private actor AsyncGate {
    private var waiters: [CheckedContinuation<Void, Never>] = []
    private var isOpen = false

    func wait() async {
        if isOpen { return }
        await withCheckedContinuation { waiters.append($0) }
    }

    func release() {
        isOpen = true
        let pending = waiters
        waiters.removeAll()
        for waiter in pending { waiter.resume() }
    }
}
