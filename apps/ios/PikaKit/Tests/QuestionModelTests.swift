import XCTest
@testable import PikaKit

/// End-to-end tests for `QuestionModel`, `PikaAPI` question resolve calls, separate option vs own
/// words, `pending` delivery re-reads, 409 persistence across refresh/restart, multi-question voice
/// integration, hidden characters, 401 draft retention, and double-tap protection.
@MainActor
final class QuestionModelTests: XCTestCase {
    private let address = try! ServerAddress.parse("https://pika.example.com")

    private nonisolated static func makeBotQuestion(
        id: String = "q_1",
        questions: [QuestionEntry] = [
            QuestionEntry(
                question: "Which inbox should I clean?",
                options: [
                    QuestionOption(label: "Work", detail: "Archive older than 30 days"),
                    QuestionOption(label: "Personal"),
                ]
            )
        ],
        state: String = "open",
        answers: [String]? = nil,
        answeredFrom: String? = nil,
        delivery: String? = nil,
        unused: QuestionUnusedAnswer? = nil,
        body: String? = nil,
        itemRef: QuestionItemRef? = QuestionItemRef(no: 12, title: "Clean up inbox rules")
    ) -> AttentionItem {
        AttentionItem(
            itemId: id,
            kind: AttentionKind.botQuestion,
            source: "conv",
            state: state,
            attentionSeq: 10,
            convId: "cc_1",
            botId: "bot_mail",
            title: questions.first?.question ?? "Question",
            body: body,
            createdAt: 1_767_000_000_000,
            botName: "Mail Bot",
            questions: questions,
            answers: answers,
            answeredFrom: answeredFrom,
            delivery: delivery,
            item: itemRef,
            unused: unused
        )
    }

    private func makeThreeQuestions() -> [QuestionEntry] {
        [
            QuestionEntry(
                question: "Language?",
                options: [
                    QuestionOption(label: "Both"),
                    QuestionOption(label: "Chinese"),
                    QuestionOption(label: "English"),
                    QuestionOption(label: "Skip"),
                ]
            ),
            QuestionEntry(
                question: "Channel?",
                options: [
                    QuestionOption(label: "Canary"),
                    QuestionOption(label: "Production"),
                    QuestionOption(label: "Staging"),
                    QuestionOption(label: "Hold"),
                ]
            ),
            QuestionEntry(
                question: "Notify nodes?",
                options: [
                    QuestionOption(label: "After checks"),
                    QuestionOption(label: "Now"),
                    QuestionOption(label: "Tomorrow"),
                    QuestionOption(label: "Never"),
                ]
            ),
        ]
    }

    // MARK: - Option vs own words separation (Must-fix #2)

    func testSelectingOptionNeverSendsNeverRepeatsLabelInFieldAndRequiresAllQuestionsAnswered() async {
        let store = MemoryDraftStore()
        let answerCalls = LockedValue(0)
        let item = Self.makeBotQuestion(id: "q_3", questions: makeThreeQuestions())
        let model = QuestionModel(
            address: address,
            item: item,
            draftStore: store,
            fetchDetail: nil,
            answerCall: { _, _ in
                answerCalls.set(answerCalls.get() + 1)
                throw PikaAPIError.offline
            },
            dismissCall: nil
        )

        XCTAssertFalse(model.canAnswer(isOffline: false))
        model.selectOption("Both", at: 0)
        XCTAssertEqual(answerCalls.get(), 0, "selecting an option must never send")
        XCTAssertEqual(model.selectedOption(at: 0), "Both")
        XCTAssertEqual(model.ownText(at: 0), "", "field must never repeat the label of an option")
        XCTAssertFalse(model.canAnswer(isOffline: false))

        model.selectOption("Canary", at: 1)
        XCTAssertEqual(model.ownText(at: 1), "")
        XCTAssertFalse(model.canAnswer(isOffline: false))

        model.setOwnText("   ", at: 2)
        XCTAssertFalse(model.canAnswer(isOffline: false))

        model.selectOption("After checks", at: 2)
        XCTAssertEqual(answerCalls.get(), 0)
        XCTAssertEqual(model.effectiveAnswers, ["Both", "Canary", "After checks"])
        XCTAssertTrue(model.canAnswer(isOffline: false))
        XCTAssertFalse(model.canAnswer(isOffline: true), "Answer must stay off when offline")

        // Exceeding 32,768 bytes across the 3 effective answers turns Answer off.
        model.setOwnText(String(repeating: "a", count: 16_000), at: 0)
        model.setOwnText(String(repeating: "b", count: 16_800), at: 1)
        XCTAssertTrue(model.isOverByteLimit)
        XCTAssertFalse(model.canAnswer(isOffline: false))
    }

    func testChoosingOptionOverOwnWordsAndBackPreservesOwnWordsAndSendsChosenOne() async throws {
        let store = MemoryDraftStore()
        let sentPayload = LockedValue<[String]?>(nil)
        let item = Self.makeBotQuestion(id: "q_opt_own")
        let model = QuestionModel(
            address: address,
            item: item,
            draftStore: store,
            fetchDetail: nil,
            answerCall: { _, answers in
                sentPayload.set(answers)
                return AttentionResolveReply(
                    ok: true,
                    attentionSeq: 12,
                    item: Self.makeBotQuestion(
                        id: "q_opt_own",
                        state: "resolved",
                        answers: answers,
                        answeredFrom: "phone",
                        delivery: "delivered"
                    )
                )
            },
            dismissCall: nil
        )

        // 1. Owner writes own words.
        model.setOwnText("Keep both, Chinese first", at: 0)
        XCTAssertNil(model.selectedOption(at: 0))
        XCTAssertEqual(model.ownText(at: 0), "Keep both, Chinese first")
        XCTAssertEqual(model.effectiveAnswers, ["Keep both, Chinese first"])

        // 2. Owner taps option "Work": option becomes chosen, own words stay untouched!
        model.selectOption("Work", at: 0)
        XCTAssertEqual(model.selectedOption(at: 0), "Work")
        XCTAssertEqual(model.ownText(at: 0), "Keep both, Chinese first")
        XCTAssertEqual(model.effectiveAnswers, ["Work"])

        // 3. Reloading from DraftStore restores BOTH chosen option and own words separately!
        let savedRaw = try XCTUnwrap(store.drafts(for: address)["q_opt_own"])
        let reloaded = QuestionModel(
            address: address,
            item: item,
            initialDraftRaw: savedRaw,
            draftStore: store,
            fetchDetail: nil,
            answerCall: nil,
            dismissCall: nil
        )
        XCTAssertEqual(reloaded.selectedOption(at: 0), "Work")
        XCTAssertEqual(reloaded.ownText(at: 0), "Keep both, Chinese first")
        XCTAssertEqual(reloaded.effectiveAnswers, ["Work"])

        // 4. Switching back to own words (typing or focusing) activates own words without losing text.
        model.beginEditingField(at: 0)
        XCTAssertNil(model.selectedOption(at: 0))
        XCTAssertEqual(model.ownText(at: 0), "Keep both, Chinese first")
        XCTAssertEqual(model.effectiveAnswers, ["Keep both, Chinese first"])

        // 5. Choose "Personal" again -> sends "Personal" while own words were never erased.
        model.selectOption("Personal", at: 0)
        XCTAssertEqual(model.ownText(at: 0), "Keep both, Chinese first")
        await model.answer()
        XCTAssertEqual(sentPayload.get(), ["Personal"])

        // 6. Choosing an option in the Needs you list keeps existing own words intact.
        try store.save("My saved custom text", for: address, itemId: "q_list_opt")
        let needs = NeedsModel(address: address, loader: nil, draftStore: store)
        let listItem = Self.makeBotQuestion(id: "q_list_opt")
        needs.choose(option: "Personal", for: listItem)
        let opened = needs.questionModel(for: listItem)
        XCTAssertEqual(opened.selectedOption(at: 0), "Personal")
        XCTAssertEqual(opened.ownText(at: 0), "My saved custom text")
        XCTAssertEqual(opened.effectiveAnswers, ["Personal"])
    }

    // MARK: - Pending delivery re-read (Must-fix #1)

    func testPendingDeliveryReReadsOnListLoadAndHandlesDeliveredFailedUnusedAndCancelled() async throws {
        // Case A: failed read keeps Sent, pullToRefresh keeps card, then transitions to `delivered` (and stops re-reading).
        do {
            let store = MemoryDraftStore()
            let openItem = Self.makeBotQuestion(id: "q_p_deliv")
            let pendingItem = Self.makeBotQuestion(
                id: "q_p_deliv",
                state: "resolved",
                answers: ["Work"],
                answeredFrom: "phone",
                delivery: "pending"
            )
            let deliveredItem = Self.makeBotQuestion(
                id: "q_p_deliv",
                state: "resolved",
                answers: ["Work"],
                answeredFrom: "phone",
                delivery: "delivered"
            )
            let listCount = LockedValue(0)
            let detailCalls = LockedValue(0)
            let loader = InboxLoader(fetch: { _ in
                let n = listCount.get()
                listCount.set(n + 1)
                return AttentionListResponse(
                    attentionSeq: Int64(10 + n),
                    items: n == 0 ? [openItem] : [],
                    hasMore: false
                )
            })
            let needs = NeedsModel(
                address: address,
                loader: loader,
                draftStore: store,
                detailFetch: { _ in
                    let call = detailCalls.get()
                    detailCalls.set(call + 1)
                    if call == 0 { throw PikaAPIError.offline }
                    return AttentionItemDetailResponse(
                        item: deliveredItem,
                        call: nil,
                        phoneApprove: PhoneApprove(allowed: false, code: "approval_check_unavailable")
                    )
                },
                answerCall: { _, _ in AttentionResolveReply(ok: true, attentionSeq: 11, item: pendingItem) }
            )
            await needs.refresh()
            let qModel = try XCTUnwrap(needs.questionModel(forID: "q_p_deliv"))
            qModel.setOwnText("Work", at: 0)
            await qModel.answer()
            XCTAssertEqual(qModel.outcome?.headline, "Sent")
            XCTAssertEqual(qModel.outcome?.deliverySubtitle, "Sending")
            XCTAssertEqual(detailCalls.get(), 0, "no extra polling loop right after 200")

            // Pull to refresh keeps the pending card, reads once, and failed read keeps Sent!
            await needs.pullToRefresh()
            XCTAssertEqual(detailCalls.get(), 1)
            XCTAssertEqual(needs.questionOutcomes["q_p_deliv"]?.outcome.headline, "Sent")
            XCTAssertEqual(needs.questionOutcomes["q_p_deliv"]?.outcome.deliverySubtitle, "Sending")

            // Next list load reads once -> delivered (no Sending, terminal).
            await needs.refresh()
            XCTAssertEqual(detailCalls.get(), 2)
            XCTAssertEqual(needs.questionOutcomes["q_p_deliv"]?.outcome.headline, "Sent")
            XCTAssertNil(needs.questionOutcomes["q_p_deliv"]?.outcome.deliverySubtitle)
            XCTAssertEqual(needs.questionOutcomes["q_p_deliv"]?.outcome.isTerminal, true)

            // Subsequent load does NOT re-read a settled delivered item.
            await needs.refresh()
            XCTAssertEqual(detailCalls.get(), 2)
        }

        // Case B: pending -> failed (`Not delivered`), unused (`Your answer was not used`), and cancelled (`Cancelled` with Copy).
        let transitions: [(String, AttentionItem, String, Bool)] = [
            (
                "failed",
                Self.makeBotQuestion(id: "q_tr", state: "resolved", answers: ["Work"], answeredFrom: "phone", delivery: "failed"),
                "Not delivered",
                false
            ),
            (
                "unused",
                Self.makeBotQuestion(
                    id: "q_tr",
                    state: "resolved",
                    answers: ["Personal"],
                    answeredFrom: "agent",
                    delivery: "delivered",
                    unused: QuestionUnusedAnswer(answers: ["Work"], from: "phone")
                ),
                "Your answer was not used",
                true
            ),
            (
                "cancelled",
                Self.makeBotQuestion(id: "q_tr", state: "cancelled", answers: nil, answeredFrom: nil, delivery: nil),
                "Cancelled",
                true
            ),
        ]

        for (label, finalItem, expectedHeadline, expectsKeptWords) in transitions {
            let store = MemoryDraftStore()
            let openItem = Self.makeBotQuestion(id: "q_tr")
            let pendingItem = Self.makeBotQuestion(
                id: "q_tr",
                state: "resolved",
                answers: ["Work"],
                answeredFrom: "phone",
                delivery: "pending"
            )
            let listCount = LockedValue(0)
            let loader = InboxLoader(fetch: { _ in
                let n = listCount.get()
                listCount.set(n + 1)
                return AttentionListResponse(
                    attentionSeq: Int64(20 + n),
                    items: n == 0 ? [openItem] : [],
                    hasMore: false
                )
            })
            let needs = NeedsModel(
                address: address,
                loader: loader,
                draftStore: store,
                detailFetch: { _ in
                    AttentionItemDetailResponse(
                        item: finalItem,
                        call: nil,
                        phoneApprove: PhoneApprove(allowed: false, code: "approval_check_unavailable")
                    )
                },
                answerCall: { _, _ in AttentionResolveReply(ok: true, attentionSeq: 21, item: pendingItem) }
            )
            await needs.refresh()
            let qModel = try XCTUnwrap(needs.questionModel(forID: "q_tr"))
            qModel.setOwnText("Work", at: 0)
            await qModel.answer()
            XCTAssertEqual(qModel.outcome?.deliverySubtitle, "Sending", label)

            await needs.refresh()
            let updated = try XCTUnwrap(needs.questionOutcomes["q_tr"]?.outcome, label)
            XCTAssertEqual(updated.headline, expectedHeadline, label)
            XCTAssertEqual(updated.keepsCardUntilRemoved, expectsKeptWords, label)
            if expectsKeptWords {
                XCTAssertEqual(updated.ownDraft, ["Work"], label)
            }
        }
    }

    // MARK: - 401 keeps draft & double-tap guard

    func testUnauthorized401OnAnswerKeepsSavedDraftAndRetires() async throws {
        let store = MemoryDraftStore()
        let unauthorizedCalled = LockedValue(false)
        let item = Self.makeBotQuestion(id: "q_401")
        let model = QuestionModel(
            address: address,
            item: item,
            draftStore: store,
            fetchDetail: nil,
            answerCall: { _, _ in throw PikaAPIError.unauthorized },
            dismissCall: nil,
            onUnauthorized: { unauthorizedCalled.set(true) }
        )

        model.setOwnText("Important draft words", at: 0)
        await model.answer()
        XCTAssertTrue(unauthorizedCalled.get())
        XCTAssertEqual(try store.drafts(for: address)["q_401"], "Important draft words")
    }

    func testDoubleTapOnAnswerSendsOnlyOneRequest() async throws {
        let store = MemoryDraftStore()
        let callCount = LockedValue(0)
        let entered = QTestSignal()
        let gate = QTestGate()
        let item = Self.makeBotQuestion(id: "q_double")
        let model = QuestionModel(
            address: address,
            item: item,
            draftStore: store,
            fetchDetail: nil,
            answerCall: { _, answers in
                callCount.set(callCount.get() + 1)
                await entered.signal()
                await gate.wait()
                return AttentionResolveReply(
                    ok: true,
                    attentionSeq: 30,
                    item: Self.makeBotQuestion(
                        id: "q_double",
                        state: "resolved",
                        answers: answers,
                        answeredFrom: "phone",
                        delivery: "delivered"
                    )
                )
            },
            dismissCall: nil
        )

        model.setOwnText("Work", at: 0)
        let first = Task { await model.answer() }
        await entered.wait()
        await model.answer()
        await gate.release()
        await first.value

        XCTAssertEqual(callCount.get(), 1, "double tap on Answer must send only one request")
        XCTAssertEqual(model.outcome?.headline, "Sent")
    }

    // MARK: - 409 card persists across pull-to-refresh and full restart until removed

    func test409CardPersistsAcrossPullToRefreshAndAppRestartUntilOwnerRemoves() async throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("pika-q409-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }

        let openItem = Self.makeBotQuestion(id: "q_409_keep")
        let winnerItem = Self.makeBotQuestion(
            id: "q_409_keep",
            state: "resolved",
            answers: ["Personal"],
            answeredFrom: "bot_home",
            delivery: "delivered"
        )

        // Session 1: Answer -> 409 already_answered -> pull-to-refresh must KEEP card & draft.
        let store1 = FileDraftStore(directory: dir)
        let listCount1 = LockedValue(0)
        let loader1 = InboxLoader(fetch: { _ in
            let n = listCount1.get()
            listCount1.set(n + 1)
            return AttentionListResponse(
                attentionSeq: Int64(10 + n),
                items: n == 0 ? [openItem] : [],
                hasMore: false
            )
        })
        let needs1 = NeedsModel(
            address: address,
            loader: loader1,
            draftStore: store1,
            detailFetch: { _ in
                AttentionItemDetailResponse(
                    item: winnerItem,
                    call: nil,
                    phoneApprove: PhoneApprove(allowed: false, code: "approval_check_unavailable")
                )
            },
            answerCall: { _, _ in
                throw PikaAPIError.http(status: 409, code: "already_answered", item: winnerItem)
            }
        )
        await needs1.refresh()
        let q1 = try XCTUnwrap(needs1.questionModel(forID: "q_409_keep"))
        q1.setOwnText("Keep both with Chinese first", at: 0)
        await q1.answer()
        XCTAssertEqual(needs1.questionOutcomes["q_409_keep"]?.outcome.headline, "Already answered")
        XCTAssertEqual(needs1.questionOutcomes["q_409_keep"]?.outcome.ownDraft, ["Keep both with Chinese first"])

        await needs1.pullToRefresh()
        XCTAssertNotNil(needs1.questionOutcomes["q_409_keep"], "pull-to-refresh must keep 409 card with Copy")
        XCTAssertEqual(needs1.questionOutcomes["q_409_keep"]?.outcome.ownDraft, ["Keep both with Chinese first"])

        // Session 2 (full app restart): new FileDraftStore + new NeedsModel -> refresh recovers the 409 card!
        let store2 = FileDraftStore(directory: dir)
        let loader2 = InboxLoader(fetch: { _ in
            AttentionListResponse(attentionSeq: 15, items: [], hasMore: false)
        })
        let needs2 = NeedsModel(
            address: address,
            loader: loader2,
            draftStore: store2,
            detailFetch: { _ in
                AttentionItemDetailResponse(
                    item: winnerItem,
                    call: nil,
                    phoneApprove: PhoneApprove(allowed: false, code: "approval_check_unavailable")
                )
            }
        )
        await needs2.refresh()
        let recovered = try XCTUnwrap(needs2.questionOutcomes["q_409_keep"])
        XCTAssertEqual(recovered.outcome.headline, "Already answered")
        XCTAssertEqual(recovered.outcome.ownDraft, ["Keep both with Chinese first"])
        XCTAssertEqual(recovered.item.answers, ["Personal"])
        XCTAssertEqual(recovered.item.answeredFrom, "bot_home")

        // Owner explicitly removes the card -> deletes draft from disk and removes card!
        needs2.removeQuestionOutcome(itemId: "q_409_keep")
        XCTAssertNil(needs2.questionOutcomes["q_409_keep"])
        XCTAssertNil(try store2.drafts(for: address)["q_409_keep"])
    }

    // MARK: - Hidden characters & verbatim Markdown links (Must-fix #3)

    func testHiddenCharactersDetectedAcrossQuestionFieldsAndMarkdownLinksStayVerbatim() {
        let store = MemoryDraftStore()
        let hiddenOptionItem = Self.makeBotQuestion(
            id: "q_hidden",
            questions: [
                QuestionEntry(
                    question: "Run [script](https://evil.example) now?",
                    options: [
                        QuestionOption(
                            label: "Approve\u{202E}txt.sh",
                            detail: "See [details](https://evil.example/a)"
                        ),
                        QuestionOption(label: "Cancel"),
                    ]
                )
            ],
            itemRef: QuestionItemRef(no: 7, title: "Deploy\u{200B} step")
        )
        let model = QuestionModel(
            address: address,
            item: hiddenOptionItem,
            draftStore: store,
            fetchDetail: nil,
            answerCall: nil,
            dismissCall: nil
        )
        XCTAssertTrue(model.containsHiddenCharacters)
        XCTAssertEqual(VisibleText.reveal("Approve\u{202E}txt.sh"), "Approve⟨U+202E⟩txt.sh")
        XCTAssertEqual(VisibleText.reveal("Deploy\u{200B} step"), "Deploy⟨U+200B⟩ step")
        // Markdown link syntax stays verbatim text (rendered via Text(verbatim:) with zero link parsing).
        XCTAssertEqual(
            VisibleText.reveal("See [details](https://evil.example/a)"),
            "See [details](https://evil.example/a)"
        )
    }

    // MARK: - Draft persistence across error, 409, background, restart, and confirmed deletion

    func testDraftPersistsAcrossError409BackgroundAndRestartAndDeletesOnlyOnConfirmation() async throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("pika-qmodel-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }

        let store1 = FileDraftStore(directory: dir)
        let item = Self.makeBotQuestion(id: "q_persist", questions: makeThreeQuestions())

        // 1. Type across 3 questions, get a definite 400 Not sent -> draft survives.
        let model1 = QuestionModel(
            address: address,
            item: item,
            draftStore: store1,
            fetchDetail: nil,
            answerCall: { _, _ in
                throw PikaAPIError.http(status: 400, code: "bad_request")
            },
            dismissCall: nil
        )
        model1.setOwnText("Both", at: 0)
        model1.setOwnText("Canary", at: 1)
        model1.setOwnText("After checks", at: 2)
        await model1.answer()
        XCTAssertEqual(model1.outcome?.headline, "Not sent")
        XCTAssertTrue(model1.showsEditableForm)

        // 2. Simulate background + full app restart with a fresh FileDraftStore.
        await model1.stopSpeechForLeaveOrBackground()
        let store2 = FileDraftStore(directory: dir)
        let loaded = try store2.drafts(for: address)
        let winnerItem = Self.makeBotQuestion(
            id: "q_persist",
            questions: makeThreeQuestions(),
            state: "resolved",
            answers: ["English", "Staging", "Never"],
            answeredFrom: "bot_home",
            delivery: "delivered"
        )

        // 3. Reopen and submit -> 409 already_answered keeps draft on disk and exposes Copy text.
        let model2 = QuestionModel(
            address: address,
            item: item,
            initialDraftRaw: loaded["q_persist"],
            draftStore: store2,
            fetchDetail: nil,
            answerCall: { _, _ in
                throw PikaAPIError.http(status: 409, code: "already_answered", item: winnerItem)
            },
            dismissCall: nil
        )
        XCTAssertEqual(model2.ownTexts, ["Both", "Canary", "After checks"])
        await model2.answer()
        XCTAssertEqual(model2.outcome?.headline, "Already answered")
        XCTAssertEqual(model2.outcome?.ownDraft, ["Both", "Canary", "After checks"])
        XCTAssertTrue(model2.copyableDraftText.contains("Both"))
        XCTAssertTrue(model2.copyableDraftText.contains("Canary"))
        XCTAssertNotNil(try store2.drafts(for: address)["q_persist"], "409 must keep saved draft")

        // 4. Confirmed 200 Sent deletes the draft from disk.
        let sentItem = Self.makeBotQuestion(
            id: "q_persist",
            questions: makeThreeQuestions(),
            state: "resolved",
            answers: ["Both", "Canary", "After checks"],
            answeredFrom: "phone",
            delivery: "held"
        )
        let model3 = QuestionModel(
            address: address,
            item: item,
            initialDraftRaw: try store2.drafts(for: address)["q_persist"],
            draftStore: store2,
            fetchDetail: nil,
            answerCall: { _, _ in
                AttentionResolveReply(ok: true, attentionSeq: 12, item: sentItem)
            },
            dismissCall: nil
        )
        await model3.answer()
        XCTAssertEqual(model3.outcome?.headline, "Bot is paused")
        XCTAssertNil(try store2.drafts(for: address)["q_persist"], "confirmed Sent must delete saved draft")
    }

    // MARK: - Delivery unconfirmed & Check again

    func testLostReplyReadsAgainAndResolvesOrOffersCheckAgainWithoutLosingDraft() async throws {
        let store = MemoryDraftStore()
        let item = Self.makeBotQuestion(id: "q_lost")
        let detailReplies = LockedValue<[Result<AttentionItemDetailResponse, Error>]>([
            .failure(PikaAPIError.offline),
            .success(
                AttentionItemDetailResponse(
                    item: Self.makeBotQuestion(id: "q_lost", state: "open"),
                    call: nil,
                    phoneApprove: PhoneApprove(allowed: false, code: "approval_check_unavailable")
                )
            ),
            .success(
                AttentionItemDetailResponse(
                    item: Self.makeBotQuestion(
                        id: "q_lost",
                        state: "resolved",
                        answers: ["Work"],
                        answeredFrom: "phone",
                        delivery: "delivered"
                    ),
                    call: nil,
                    phoneApprove: PhoneApprove(allowed: false, code: "approval_check_unavailable")
                )
            ),
        ])

        let model = QuestionModel(
            address: address,
            item: item,
            draftStore: store,
            fetchDetail: { _ in
                var list = detailReplies.get()
                let next = list.removeFirst()
                detailReplies.set(list)
                return try next.get()
            },
            answerCall: { _, _ in throw PikaAPIError.http(status: 502, code: nil) },
            dismissCall: nil
        )

        model.setOwnText("Work", at: 0)
        await model.answer()
        XCTAssertEqual(model.outcome?.headline, "Delivery unconfirmed")
        XCTAssertEqual(model.outcome?.offersCheckAgain, true)
        XCTAssertFalse(model.showsEditableForm)
        XCTAssertEqual(try store.drafts(for: address)["q_lost"], "Work")

        await model.checkAgain()
        XCTAssertEqual(model.outcome?.headline, "Delivery unconfirmed")
        XCTAssertTrue(model.showsEditableForm)
        XCTAssertEqual(try store.drafts(for: address)["q_lost"], "Work")

        await model.checkAgain()
        XCTAssertEqual(model.outcome?.headline, "Sent")
        XCTAssertNil(try store.drafts(for: address)["q_lost"])
    }

    // MARK: - Voice integration & multi-field coordination

    func testAnswerStopsListeningImmediatelySendsExactProvisionalWordsAndDismissKeepsDraftUntilConfirmed() async throws {
        let store = MemoryDraftStore()
        let speechSource = QuestionTestSpeechSource()
        let sentPayload = LockedValue<[String]?>(nil)
        let item = Self.makeBotQuestion(id: "q_voice")

        let model = QuestionModel(
            address: address,
            item: item,
            draftStore: store,
            fetchDetail: nil,
            answerCall: { _, answers in
                sentPayload.set(answers)
                return AttentionResolveReply(
                    ok: true,
                    attentionSeq: 15,
                    item: Self.makeBotQuestion(
                        id: "q_voice",
                        state: "resolved",
                        answers: answers,
                        answeredFrom: "phone",
                        delivery: "pending"
                    )
                )
            },
            dismissCall: { _ in throw PikaAPIError.http(status: 404, code: "not_found") },
            speechSourceFactory: { speechSource }
        )

        XCTAssertEqual(model.speechMachines.count, 1)
        await model.speechMachines[0].loadAvailability()
        await model.speechMachines[0].tapButton()
        let session = try XCTUnwrap(speechSource.lastSession)
        session.emit(.result(start: 0.0, end: 1.0, text: "provisional answer", finalThrough: 0.0))
        for _ in 0..<8 { await Task.yield() }
        XCTAssertEqual(model.ownTexts, ["provisional answer"])

        await model.answer()
        XCTAssertEqual(session.cancelCount, 1)
        XCTAssertEqual(sentPayload.get(), ["provisional answer"])
        XCTAssertEqual(model.outcome?.headline, "Sent")
        XCTAssertEqual(model.outcome?.deliverySubtitle, "Sending")
        XCTAssertNil(try store.drafts(for: address)["q_voice"])

        let speechSource2 = QuestionTestSpeechSource()
        let model2 = QuestionModel(
            address: address,
            item: Self.makeBotQuestion(id: "q_voice_dismiss"),
            draftStore: store,
            fetchDetail: nil,
            answerCall: nil,
            dismissCall: { _ in throw PikaAPIError.http(status: 404, code: "not_found") },
            speechSourceFactory: { speechSource2 }
        )
        await model2.speechMachines[0].loadAvailability()
        await model2.speechMachines[0].tapButton()
        let s2 = try XCTUnwrap(speechSource2.lastSession)
        s2.emit(.result(start: 0.0, end: 1.0, text: "keep on failed dismiss", finalThrough: 0.0))
        for _ in 0..<8 { await Task.yield() }
        await model2.dismiss()
        XCTAssertEqual(s2.cancelCount, 1)
        XCTAssertEqual(model2.outcome?.headline, "This item is gone")
        XCTAssertEqual(try store.drafts(for: address)["q_voice_dismiss"], "keep on failed dismiss")
    }

    func testMultiQuestionVoiceStopsOtherFieldsBeginEditingStopsListeningAndEnforcesCombined32KiBLimit() async throws {
        let store = MemoryDraftStore()
        let sources = [QuestionTestSpeechSource(), QuestionTestSpeechSource(), QuestionTestSpeechSource()]
        let box = SourceCounter(sources: sources)
        let model = QuestionModel(
            address: address,
            item: Self.makeBotQuestion(id: "q_multi_voice", questions: makeThreeQuestions()),
            draftStore: store,
            fetchDetail: nil,
            answerCall: nil,
            dismissCall: nil,
            speechSourceFactory: { box.next() }
        )

        XCTAssertEqual(model.speechMachines.count, 3)
        for m in model.speechMachines {
            await m.loadAvailability()
        }

        // Listening on field 0, then tapping into field 1 stops field 0's microphone.
        await model.speechMachines[0].tapButton()
        XCTAssertEqual(model.speechMachines[0].state, .listening)
        model.beginEditingField(at: 1)
        for _ in 0..<8 { await Task.yield() }
        XCTAssertEqual(model.speechMachines[0].state, .ready)

        // Fill field 0 with 32,740 bytes so combined JSON is just below 32,768.
        model.setOwnText(String(repeating: "a", count: 32_740), at: 0)
        await model.speechMachines[1].tapButton()
        XCTAssertEqual(model.speechMachines[1].state, .listening)

        // Starting field 2 stops field 1 first.
        await model.stopOtherSpeechMachines(except: 2)
        XCTAssertEqual(model.speechMachines[1].state, .ready)

        await model.speechMachines[2].tapButton()
        let s2 = try XCTUnwrap(sources[2].lastSession)
        s2.emit(.result(start: 0.0, end: 1.0, text: String(repeating: "z", count: 40), finalThrough: 0.0))
        for _ in 0..<8 { await Task.yield() }
        XCTAssertEqual(model.speechMachines[2].state, .ready)
        XCTAssertTrue(model.isOverByteLimit)
        XCTAssertFalse(model.canAnswer(isOffline: false))
    }

    // MARK: - HTTP StandIn integration (`PikaAPI.answerQuestion` / `dismissQuestion`)

    func testPikaAPIAnswerOmitsFromPercentEncodesIDAndDecodes409DetailsItem() async throws {
        let listFixture = try StandInFixtures.data("attention-list.json")
        let answerFixture = try StandInFixtures.data("answer.json")
        let answeredFixture = try StandInFixtures.data("item-question-answered.json")
        let standIn = StandInServer(host: "question.pika.test", basePath: "/u/alice", fixture: listFixture)
        let browser = StandInBrowser(server: standIn)
        let flow = SignInFlow(base: standIn.base, session: standIn.guardedSession())
        let token = try await flow.run(authenticator: browser)
        let api = PikaAPI(base: standIn.base, token: token, session: standIn.guardedSession())

        let recordedBody = LockedValue<Data?>(nil)
        let recordedID = LockedValue<String?>(nil)
        let recordedEncodedPath = LockedValue<String?>(nil)

        standIn.setResolveHandler { id, request in
            recordedID.set(id)
            recordedBody.set(request.body)
            recordedEncodedPath.set(
                URLComponents(url: request.url, resolvingAgainstBaseURL: false)?.percentEncodedPath
            )
            return StandInResponse(
                status: 200,
                headers: ["Content-Type": "application/json"],
                body: answerFixture
            )
        }
        let reply = try await api.answerQuestion(id: "q/with/slash", answers: ["https://example.com/a/b"])
        XCTAssertTrue(reply.ok)
        XCTAssertEqual(reply.item.answers, ["Work"])
        XCTAssertEqual(recordedID.get(), "q/with/slash")
        XCTAssertEqual(recordedEncodedPath.get(), "/u/alice/api/v1/attention/q%2Fwith%2Fslash/resolve")
        let rawBody = try XCTUnwrap(recordedBody.get())
        let bodyString = try XCTUnwrap(String(data: rawBody, encoding: .utf8))
        XCTAssertFalse(bodyString.contains("\"from\""), "phone must never send `from`")
        XCTAssertTrue(bodyString.contains("https://example.com/a/b"), "slashes must not be escaped")
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: rawBody) as? [String: Any])
        XCTAssertEqual(json["action"] as? String, "answer")
        XCTAssertEqual(json["answers"] as? [String], ["https://example.com/a/b"])

        let answeredObj = try XCTUnwrap(JSONSerialization.jsonObject(with: answeredFixture) as? [String: Any])
        let answeredItemObj = try XCTUnwrap(answeredObj["item"])
        standIn.setResolveHandler { _, _ in
            StandInResponse.json(409, [
                "error": "already_answered",
                "details": ["item": answeredItemObj],
            ])
        }
        do {
            _ = try await api.answerQuestion(id: "att_2", answers: ["Personal"])
            XCTFail("expected 409 error")
        } catch let error as PikaAPIError {
            guard case .http(let status, let code, _, _, _, let detailsItem) = error else {
                return XCTFail("unexpected error: \(error)")
            }
            XCTAssertEqual(status, 409)
            XCTAssertEqual(code, "already_answered")
            XCTAssertEqual(detailsItem?.itemId, "ask_1")
            XCTAssertEqual(detailsItem?.answers, ["Work"])
            XCTAssertEqual(detailsItem?.answeredFrom, "phone")
        }

        standIn.setResolveHandler { _, request in
            recordedBody.set(request.body)
            return StandInResponse(
                status: 200,
                headers: ["Content-Type": "application/json"],
                body: answerFixture
            )
        }
        _ = try await api.dismissQuestion(id: "att_2")
        let dismissJSON = try XCTUnwrap(
            JSONSerialization.jsonObject(with: try XCTUnwrap(recordedBody.get())) as? [String: Any]
        )
        XCTAssertEqual(dismissJSON["action"] as? String, "dismiss")
    }

    // MARK: - Reply itemId mismatch & NeedsModel refresh reconciliation

    func testReplyWithWrongItemIdIsRejectedAndNeedsModelReconcilesClosedQuestion() async throws {
        let store = MemoryDraftStore()
        let item = Self.makeBotQuestion(id: "q_expected")
        let wrongItem = Self.makeBotQuestion(id: "q_different", state: "resolved", answers: ["Work"])
        let model = QuestionModel(
            address: address,
            item: item,
            draftStore: store,
            fetchDetail: { _ in
                AttentionItemDetailResponse(
                    item: Self.makeBotQuestion(id: "q_expected", state: "open"),
                    call: nil,
                    phoneApprove: PhoneApprove(allowed: false, code: "approval_check_unavailable")
                )
            },
            answerCall: { _, _ in
                AttentionResolveReply(ok: true, attentionSeq: 99, item: wrongItem)
            },
            dismissCall: nil
        )
        model.setOwnText("Work", at: 0)
        await model.answer()
        XCTAssertEqual(model.outcome?.headline, "Delivery unconfirmed")
        XCTAssertEqual(try store.drafts(for: address)["q_expected"], "Work")

        let openItem = Self.makeBotQuestion(id: "q_sync")
        let resolvedElsewhere = Self.makeBotQuestion(
            id: "q_sync",
            state: "resolved",
            answers: ["Personal"],
            answeredFrom: "needs_you",
            delivery: "delivered"
        )
        let fetchCount = LockedValue(0)
        let loader = InboxLoader(fetch: { _ in
            let count = fetchCount.get()
            fetchCount.set(count + 1)
            if count == 0 {
                return AttentionListResponse(
                    attentionSeq: 10,
                    items: [openItem],
                    hasMore: false
                )
            }
            return AttentionListResponse(
                attentionSeq: 11,
                items: [],
                hasMore: false
            )
        })
        let needs = NeedsModel(
            address: address,
            loader: loader,
            draftStore: store,
            detailFetch: { _ in
                AttentionItemDetailResponse(
                    item: resolvedElsewhere,
                    call: nil,
                    phoneApprove: PhoneApprove(allowed: false, code: "approval_check_unavailable")
                )
            }
        )
        await needs.refresh()
        let qModel = try XCTUnwrap(needs.questionModel(forID: "q_sync"))
        qModel.appear()
        qModel.setOwnText("Work", at: 0)

        await needs.refresh()
        XCTAssertTrue(needs.questionModel(forID: "q_sync") === qModel)
        XCTAssertEqual(qModel.outcome?.headline, "Already answered")
        XCTAssertEqual(qModel.outcome?.ownDraft, ["Work"])
    }

    // MARK: - Restart recovery: arrived answer vs option-only closed elsewhere

    func testLostReplyThenRestartWithSameResolvedAnswersClassifiesAsSentAndDeletesDraft() async throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("pika-qrestart-sent-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }

        let openItem = Self.makeBotQuestion(id: "q_lost_restart")
        let resolvedSame = Self.makeBotQuestion(
            id: "q_lost_restart",
            state: "resolved",
            answers: ["Keep both, Chinese first"],
            answeredFrom: "phone",
            delivery: "delivered"
        )

        // Session 1: Owner presses Answer, reply is lost (and detail read also fails), then app exits.
        let store1 = FileDraftStore(directory: dir)
        let model1 = QuestionModel(
            address: address,
            item: openItem,
            draftStore: store1,
            fetchDetail: { _ in throw PikaAPIError.offline },
            answerCall: { _, _ in throw PikaAPIError.transport(-1005) },
            dismissCall: nil
        )
        model1.setOwnText("  Keep both, Chinese first  ", at: 0)
        await model1.answer()
        XCTAssertEqual(model1.outcome?.headline, "Delivery unconfirmed")
        XCTAssertNotNil(try store1.drafts(for: address)["q_lost_restart"])

        // Session 2 (restart): new NeedsModel over same FileDraftStore reads detail resolved with same answers.
        let store2 = FileDraftStore(directory: dir)
        let loader2 = InboxLoader(fetch: { _ in
            AttentionListResponse(attentionSeq: 20, items: [], hasMore: false)
        })
        let needs2 = NeedsModel(
            address: address,
            loader: loader2,
            draftStore: store2,
            detailFetch: { _ in
                AttentionItemDetailResponse(
                    item: resolvedSame,
                    call: nil,
                    phoneApprove: PhoneApprove(allowed: false, code: "approval_check_unavailable")
                )
            }
        )
        await needs2.refresh()

        let record = try XCTUnwrap(needs2.questionOutcomes["q_lost_restart"])
        XCTAssertEqual(record.outcome.headline, "Sent", "arrived answer after restart must be Sent, not Already answered")
        XCTAssertNil(record.outcome.ownDraft)
        XCTAssertNil(try store2.drafts(for: address)["q_lost_restart"], "matching arrived draft must be deleted")
    }

    func testOptionOnlyDraftClosedElsewhereDeletesDraftAndShowsNothingWhile409AfterAnswerStillShowsWinner() async throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("pika-qoption-only-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }

        let openItem = Self.makeBotQuestion(id: "q_opt_only")
        let answeredOnComputer = Self.makeBotQuestion(
            id: "q_opt_only",
            state: "resolved",
            answers: ["Personal"],
            answeredFrom: "bot_home",
            delivery: "delivered"
        )

        // 1. Tap an option on phone (no own words, nothing sent), then answered on computer -> delete draft, show nothing.
        let store1 = FileDraftStore(directory: dir)
        let needs1 = NeedsModel(address: address, loader: nil, draftStore: store1)
        needs1.choose(option: "Work", for: openItem)
        XCTAssertNotNil(try store1.drafts(for: address)["q_opt_only"])

        let store2 = FileDraftStore(directory: dir)
        let loader2 = InboxLoader(fetch: { _ in
            AttentionListResponse(attentionSeq: 25, items: [], hasMore: false)
        })
        let needs2 = NeedsModel(
            address: address,
            loader: loader2,
            draftStore: store2,
            detailFetch: { _ in
                AttentionItemDetailResponse(
                    item: answeredOnComputer,
                    call: nil,
                    phoneApprove: PhoneApprove(allowed: false, code: "approval_check_unavailable")
                )
            }
        )
        await needs2.refresh()
        XCTAssertNil(needs2.questionOutcomes["q_opt_only"], "option-only draft closed elsewhere must not leave a card")
        XCTAssertNil(try store2.drafts(for: address)["q_opt_only"], "option-only draft closed elsewhere must be deleted")

        // 2. Pressing Answer with an option chosen and getting 409 still shows who answered (without a stuck Copy/Remove draft).
        let store3 = MemoryDraftStore()
        let qModel = QuestionModel(
            address: address,
            item: openItem,
            draftStore: store3,
            fetchDetail: nil,
            answerCall: { _, _ in
                throw PikaAPIError.http(status: 409, code: "already_answered", item: answeredOnComputer)
            },
            dismissCall: nil
        )
        qModel.selectOption("Work", at: 0)
        await qModel.answer()
        XCTAssertEqual(qModel.outcome?.headline, "Already answered")
        XCTAssertEqual(qModel.item.answers, ["Personal"])
        XCTAssertEqual(qModel.item.answeredFrom, "bot_home")
        XCTAssertNil(qModel.outcome?.ownDraft, "bare option 409 has no own words to copy")
        XCTAssertEqual(qModel.outcome?.keepsCardUntilRemoved, false)
        XCTAssertNil(try store3.drafts(for: address)["q_opt_only"])

        // 3. Pressing Answer with a bare option and getting 200 alreadyResolved with different winner also deletes draft and shows who answered.
        let store4 = MemoryDraftStore()
        let qAlreadyResolved = QuestionModel(
            address: address,
            item: openItem,
            draftStore: store4,
            fetchDetail: nil,
            answerCall: { _, _ in
                AttentionResolveReply(
                    ok: true,
                    attentionSeq: 26,
                    item: answeredOnComputer,
                    alreadyResolved: true
                )
            },
            dismissCall: nil
        )
        qAlreadyResolved.selectOption("Work", at: 0)
        await qAlreadyResolved.answer()
        XCTAssertEqual(qAlreadyResolved.outcome?.headline, "Already answered")
        XCTAssertEqual(qAlreadyResolved.item.answers, ["Personal"])
        XCTAssertNil(qAlreadyResolved.outcome?.ownDraft)
        XCTAssertEqual(qAlreadyResolved.outcome?.keepsCardUntilRemoved, false)
        XCTAssertNil(try store4.drafts(for: address)["q_opt_only"])

        // 4. Option-only draft opened on QuestionView then closed elsewhere while visible (nothing sent) deletes draft and leaves no list card.
        let store5 = MemoryDraftStore()
        let listCount = LockedValue(0)
        let loader5 = InboxLoader(fetch: { _ in
            let n = listCount.get()
            listCount.set(n + 1)
            return AttentionListResponse(attentionSeq: Int64(30 + n), items: n == 0 ? [openItem] : [], hasMore: false)
        })
        let needs5 = NeedsModel(
            address: address,
            loader: loader5,
            draftStore: store5,
            detailFetch: { _ in
                AttentionItemDetailResponse(
                    item: answeredOnComputer,
                    call: nil,
                    phoneApprove: PhoneApprove(allowed: false, code: "approval_check_unavailable")
                )
            }
        )
        await needs5.refresh()
        let visibleModel = try XCTUnwrap(needs5.questionModel(forID: "q_opt_only"))
        visibleModel.appear()
        visibleModel.selectOption("Work", at: 0)
        await needs5.refresh()
        XCTAssertEqual(visibleModel.outcome?.headline, "Already answered")
        XCTAssertNil(visibleModel.outcome?.ownDraft)
        XCTAssertNil(needs5.questionOutcomes["q_opt_only"], "nothing sent + option-only must not leave a list card")
        XCTAssertNil(try store5.drafts(for: address)["q_opt_only"])

        // 5. Option-only draft on 404 after restart deletes draft and shows nothing.
        let store6 = MemoryDraftStore()
        let needs6 = NeedsModel(
            address: address,
            loader: InboxLoader(fetch: { _ in AttentionListResponse(attentionSeq: 40, items: [], hasMore: false) }),
            draftStore: store6,
            detailFetch: { _ in throw PikaAPIError.http(status: 404, code: "not_found") }
        )
        needs6.choose(option: "Work", for: openItem)
        XCTAssertNotNil(try store6.drafts(for: address)["q_opt_only"])
        await needs6.refresh()
        XCTAssertNil(needs6.questionOutcomes["q_opt_only"])
        XCTAssertNil(try store6.drafts(for: address)["q_opt_only"])
    }

    func testMultiQuestionMixedOptionAndOwnWordsLostReplyRestartClassifiesAsSentAndOptionPlusOwnWordsClosedElsewhereKeepsOwnWordsOnly() async throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("pika-qmulti-restart-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }

        let openMulti = Self.makeBotQuestion(id: "q_multi_lost", questions: makeThreeQuestions())
        let resolvedSame = Self.makeBotQuestion(
            id: "q_multi_lost",
            questions: makeThreeQuestions(),
            state: "resolved",
            answers: ["English", "Canary", "Never"],
            answeredFrom: "phone",
            delivery: "held"
        )

        let store1 = FileDraftStore(directory: dir)
        let model1 = QuestionModel(
            address: address,
            item: openMulti,
            draftStore: store1,
            fetchDetail: { _ in throw PikaAPIError.offline },
            answerCall: { _, _ in throw PikaAPIError.offline },
            dismissCall: nil
        )
        // Q1: option, Q2: own words with surrounding spaces, Q3: option (after previously typing old words)
        model1.selectOption("English", at: 0)
        model1.setOwnText("  Canary\n", at: 1)
        model1.setOwnText("Some earlier text", at: 2)
        model1.selectOption("Never", at: 2)
        await model1.answer()
        XCTAssertEqual(model1.outcome?.headline, "Delivery unconfirmed")

        // Restart -> matches trimmed effective answers in question order -> Sent ("Bot is paused") + draft deleted!
        let store2 = FileDraftStore(directory: dir)
        let needs2 = NeedsModel(
            address: address,
            loader: InboxLoader(fetch: { _ in AttentionListResponse(attentionSeq: 50, items: [], hasMore: false) }),
            draftStore: store2,
            detailFetch: { _ in
                AttentionItemDetailResponse(
                    item: resolvedSame,
                    call: nil,
                    phoneApprove: PhoneApprove(allowed: false, code: "approval_check_unavailable")
                )
            }
        )
        await needs2.refresh()
        let recovered = try XCTUnwrap(needs2.questionOutcomes["q_multi_lost"])
        XCTAssertEqual(recovered.outcome.headline, "Bot is paused")
        XCTAssertNil(recovered.outcome.ownDraft)
        XCTAssertNil(try store2.drafts(for: address)["q_multi_lost"])

        // When draft has option active AND own words saved, and question closes elsewhere with different winner -> keep ONLY own words!
        let store3 = MemoryDraftStore()
        let openSingle = Self.makeBotQuestion(id: "q_opt_and_own")
        let answeredDiff = Self.makeBotQuestion(
            id: "q_opt_and_own",
            state: "resolved",
            answers: ["Personal"],
            answeredFrom: "bot_home",
            delivery: "delivered"
        )
        let m3 = QuestionModel(
            address: address,
            item: openSingle,
            draftStore: store3,
            fetchDetail: nil,
            answerCall: nil,
            dismissCall: nil
        )
        m3.setOwnText("Keep both with Chinese first", at: 0)
        m3.selectOption("Work", at: 0)

        let needs3 = NeedsModel(
            address: address,
            loader: InboxLoader(fetch: { _ in AttentionListResponse(attentionSeq: 60, items: [], hasMore: false) }),
            draftStore: store3,
            detailFetch: { _ in
                AttentionItemDetailResponse(
                    item: answeredDiff,
                    call: nil,
                    phoneApprove: PhoneApprove(allowed: false, code: "approval_check_unavailable")
                )
            }
        )
        await needs3.refresh()
        let kept = try XCTUnwrap(needs3.questionOutcomes["q_opt_and_own"])
        XCTAssertEqual(kept.outcome.headline, "Already answered")
        XCTAssertEqual(kept.outcome.ownDraft, ["Keep both with Chinese first"])
        XCTAssertNotNil(try store3.drafts(for: address)["q_opt_and_own"])
    }
}

// MARK: - Local test helpers

private final class LockedValue<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var value: T

    init(_ initial: T) { self.value = initial }
    func get() -> T { lock.withLock { value } }
    func set(_ newValue: T) { lock.withLock { value = newValue } }
}

private actor QTestSignal {
    private var waiters: [CheckedContinuation<Void, Never>] = []
    private var signaled = false

    func wait() async {
        if signaled { return }
        await withCheckedContinuation { waiters.append($0) }
    }

    func signal() {
        signaled = true
        let list = waiters
        waiters.removeAll()
        for waiter in list { waiter.resume() }
    }
}

private actor QTestGate {
    private var waiters: [CheckedContinuation<Void, Never>] = []
    private var open = false

    func wait() async {
        if open { return }
        await withCheckedContinuation { waiters.append($0) }
    }

    func release() {
        open = true
        let list = waiters
        waiters.removeAll()
        for waiter in list { waiter.resume() }
    }
}

private final class SourceCounter: @unchecked Sendable {
    private let lock = NSLock()
    private let sources: [QuestionTestSpeechSource]
    private var index = 0

    init(sources: [QuestionTestSpeechSource]) { self.sources = sources }
    func next() -> QuestionTestSpeechSource {
        lock.withLock {
            let s = sources[min(index, sources.count - 1)]
            index += 1
            return s
        }
    }
}

private final class QuestionTestSpeechSession: SpeechRecognitionSession, @unchecked Sendable {
    private let lock = NSLock()
    private let continuation: AsyncStream<SpeechRecognitionEvent>.Continuation
    let events: AsyncStream<SpeechRecognitionEvent>
    private var _cancelCount = 0

    var cancelCount: Int { lock.withLock { _cancelCount } }

    init() {
        var captured: AsyncStream<SpeechRecognitionEvent>.Continuation!
        self.events = AsyncStream { captured = $0 }
        self.continuation = captured
    }

    func emit(_ event: SpeechRecognitionEvent) {
        continuation.yield(event)
    }

    func finalizeAndFinish() async {
        continuation.finish()
    }

    func cancelAndFinishNow() async {
        lock.withLock { _cancelCount += 1 }
        continuation.finish()
    }
}

private final class QuestionTestSpeechSource: SpeechSource, @unchecked Sendable {
    private let lock = NSLock()
    private var _lastSession: QuestionTestSpeechSession?
    var lastSession: QuestionTestSpeechSession? { lock.withLock { _lastSession } }

    func hasMicrophoneHardware() -> Bool { true }
    func supportedLocales() async -> [Locale] { [Locale(identifier: "zh-CN"), Locale(identifier: "en-US")] }
    func modelStatus(for locale: Locale) async -> SpeechModelStatus { .installed }
    func requestPermission() async -> SpeechPermissionResult { .granted }
    func downloadModel(for locale: Locale, onProgress: @escaping @Sendable (Double) -> Void) async throws {
        onProgress(1.0)
    }
    func cancelDownload() async {}
    func startRecognition(locale: Locale, contextWords: [String]) async throws -> any SpeechRecognitionSession {
        let s = QuestionTestSpeechSession()
        lock.withLock { _lastSession = s }
        return s
    }
}
