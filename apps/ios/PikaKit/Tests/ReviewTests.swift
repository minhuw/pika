import XCTest
@testable import PikaKit

final class ReviewTests: XCTestCase {
    private var utcCalendar: Calendar {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(secondsFromGMT: 0)!
        return cal
    }

    // 2026-01-02 14:32:00 UTC
    private let nowMs: Int64 = 1_767_364_320_000

    // MARK: - Hidden and direction-changing characters

    func testVisibleTextRevealsControlBidiAndZeroWidthCharacters() {
        // Bidi override (Trojan Source RLO)
        XCTAssertEqual(
            VisibleText.reveal("invoice_\u{202E}gpj.exe"),
            "invoice_⟨U+202E⟩gpj.exe"
        )
        // Other bidi controls: LRE, RLE, PDF, LRO, LRI, RLI, FSI, PDI, LRM, RLM, ALM
        let bidi = "\u{202A}\u{202B}\u{202C}\u{202D}\u{2066}\u{2067}\u{2068}\u{2069}\u{200E}\u{200F}\u{061C}"
        XCTAssertEqual(
            VisibleText.reveal(bidi),
            "⟨U+202A⟩⟨U+202B⟩⟨U+202C⟩⟨U+202D⟩⟨U+2066⟩⟨U+2067⟩⟨U+2068⟩⟨U+2069⟩⟨U+200E⟩⟨U+200F⟩⟨U+061C⟩"
        )

        // Zero-width and invisible format characters
        let zeroWidth = "a\u{200B}b\u{200C}c\u{200D}d\u{FEFF}e\u{00AD}f\u{034F}g\u{2060}h"
        XCTAssertEqual(
            VisibleText.reveal(zeroWidth),
            "a⟨U+200B⟩b⟨U+200C⟩c⟨U+200D⟩d⟨U+FEFF⟩e⟨U+00AD⟩f⟨U+034F⟩g⟨U+2060⟩h"
        )

        // Unicode Tag characters (invisible prompt/call smuggling)
        let tags = "ok\u{E0041}\u{E0042}"
        XCTAssertEqual(VisibleText.reveal(tags), "ok⟨U+E0041⟩⟨U+E0042⟩")

        // Variation selector smuggling
        XCTAssertEqual(VisibleText.reveal("x\u{FE0F}y\u{E0100}z"), "x⟨U+FE0F⟩y⟨U+E0100⟩z")

        // Control characters: NUL, BEL, BS, CR, ESC, DEL, NEL, CSI
        let controls = "\u{0000}\u{0007}\u{0008}\r\u{001B}\u{007F}\u{0085}\u{009B}"
        XCTAssertEqual(
            VisibleText.reveal(controls),
            "⟨U+0000⟩⟨U+0007⟩⟨U+0008⟩⟨U+000D⟩⟨U+001B⟩⟨U+007F⟩⟨U+0085⟩⟨U+009B⟩"
        )

        // Line and paragraph separators
        XCTAssertEqual(
            VisibleText.reveal("one\u{2028}two\u{2029}three"),
            "one⟨U+2028⟩two⟨U+2029⟩three"
        )
    }

    func testVisibleTextPreservesNewlineTabChineseAndNormalText() {
        let normal = "Line 1\n\tIndented line 2\n发布说明先写中文还是英文？ cafe\u{0301}"
        XCTAssertFalse(VisibleText.containsHiddenCharacters(normal))
        XCTAssertEqual(VisibleText.reveal(normal), normal)
        XCTAssertEqual(VisibleText.segments(normal), [.plain(normal)])
    }

    func testVisibleTextExemptsValidEmojiSequencesOnly() {
        let validEmoji = [
            "❤️",
            "⚠️",
            "☀️",
            "✈️",
            "🛡️",
            "⚡️",
            "⭐️",
            "❗️",
            "😀\u{FE0F}",
            "1️⃣",
            "#️⃣",
            "*️⃣",
            "👩‍💻",
            "👨‍👩‍👧‍👦",
            "🏳️‍🌈",
            "🏃‍♂️‍➡️",
            "🐻‍❄️",
            "❤️‍🔥",
            "👩🏽‍❤️‍💋‍👨🏻",
            "Release ready ❤️ 👩‍💻 1️⃣ ⚠️",
        ]
        for sample in validEmoji {
            XCTAssertFalse(VisibleText.containsHiddenCharacters(sample), "valid emoji should be exempt: \(sample)")
            XCTAssertEqual(VisibleText.reveal(sample), sample, "valid emoji should pass through: \(sample)")
            XCTAssertEqual(VisibleText.segments(sample), [.plain(sample)], "valid emoji should be plain: \(sample)")
        }

        // Every non-emoji or malformed use of U+FE0F / U+200D / hidden chars stays marked.
        let adversarial: [(String, String)] = [
            ("x\u{FE0F}y", "x⟨U+FE0F⟩y"),
            ("1\u{FE0F}", "1⟨U+FE0F⟩"),
            ("a\u{FE0F}\u{20E3}", "a⟨U+FE0F⟩\u{20E3}"),
            ("😀\u{FE0F}\u{FE0F}", "😀⟨U+FE0F⟩⟨U+FE0F⟩"),
            ("⚡️\u{FE0F}", "⚡⟨U+FE0F⟩⟨U+FE0F⟩"),
            ("❤️\u{FE0F}", "❤⟨U+FE0F⟩⟨U+FE0F⟩"),
            ("a\u{200D}b", "a⟨U+200D⟩b"),
            ("1\u{200D}2", "1⟨U+200D⟩2"),
            ("🔥\u{200D}", "🔥⟨U+200D⟩"),
            ("\u{200D}🔥", "⟨U+200D⟩🔥"),
            ("🔥\u{200D}\u{200D}🔥", "🔥⟨U+200D⟩⟨U+200D⟩🔥"),
            ("👩\u{200D}a", "👩⟨U+200D⟩a"),
            ("❤️\u{200B}", "❤️⟨U+200B⟩"),
            ("👩‍💻\u{202E}sh", "👩‍💻⟨U+202E⟩sh"),
            ("ok\u{E0041}", "ok⟨U+E0041⟩"),
            ("x\u{E0100}z", "x⟨U+E0100⟩z"),
        ]
        for (input, expected) in adversarial {
            XCTAssertTrue(VisibleText.containsHiddenCharacters(input), "must flag \(expected)")
            XCTAssertEqual(VisibleText.reveal(input), expected)
        }
    }

    func testVisibleTextSegmentsSeparatePlainAndEscapedRuns() {
        let segments = VisibleText.segments("rm \u{202E}txt.sh\u{200B}!")
        XCTAssertEqual(segments, [
            .plain("rm "),
            .escaped("⟨U+202E⟩"),
            .plain("txt.sh"),
            .escaped("⟨U+200B⟩"),
            .plain("!"),
        ])
    }

    func testVisibleTextChunks256KiBWithoutDataLoss() {
        let line = String(repeating: "a", count: 80) + "\n"
        let big = String(repeating: line, count: 3200) // ~259 KiB
        let chunks = VisibleText.chunks(big, maxChunkCharacters: 2000)
        XCTAssertGreaterThan(chunks.count, 100)
        XCTAssertTrue(chunks.allSatisfy { $0.count <= 2000 })
        XCTAssertEqual(chunks.joined(), big)

        // Single huge line with no newlines is also chunked cleanly.
        let oneLine = String(repeating: "x", count: 5000)
        let split = VisibleText.chunks(oneLine, maxChunkCharacters: 2000)
        XCTAssertEqual(split.map(\.count), [2000, 2000, 1000])
        XCTAssertEqual(split.joined(), oneLine)
    }

    // MARK: - Review and summary presentation

    func testItemApprovalOpenFixtureIsAllowedAndShowsDestination() throws {
        let data = try StandInFixtures.data("item-approval-open.json")
        let detail = try JSONDecoder().decode(AttentionItemDetailResponse.self, from: data)
        let review = ReviewPresentation.review(
            item: detail.item,
            detail: detail,
            nowMs: 1_767_001_000_000,
            calendar: utcCalendar
        )
        XCTAssertTrue(review.phoneApprove.allowed)
        XCTAssertNil(review.refusalReason)
        XCTAssertEqual(review.serverName, "github")
        XCTAssertEqual(
            review.serverAddress,
            .recorded(url: "https://mcp.example.com/github", hasQuery: false)
        )
        XCTAssertEqual(review.displayToolName, "create_issue")
        guard case .loaded(let fields) = review.arguments else {
            return XCTFail("expected loaded arguments")
        }
        XCTAssertEqual(fields.map(\.name), ["title"])
        XCTAssertEqual(fields.first?.value, "Bug")
    }

    func testWebSearchDestinationWithNullServerIdAndQueryFlagDisplaysAddress() {
        let item = AttentionItem(
            itemId: "apr_search",
            kind: AttentionKind.hostApproval,
            source: "conv",
            state: "open",
            attentionSeq: 22,
            convId: "cc_1",
            toolName: "mcp__magpie_web_search__web_search",
            title: "Search the web",
            createdAt: nowMs,
            expiresAt: nowMs + 3_600_000,
            botName: "Research Bot"
        )
        let call = ApprovalCall(
            approvalId: "apr_search",
            conversationId: "cc_1",
            toolName: "mcp__magpie_web_search__web_search",
            state: "open",
            createdAt: nowMs,
            updatedAt: nowMs,
            expiresAt: nowMs + 3_600_000,
            complete: true,
            argsBytes: 40,
            args: .object(["query": .string("swift 6 concurrency")]),
            target: .object([
                "toolName": .string("mcp__magpie_web_search__web_search"),
                "triggerKind": .string("owner_chat"),
            ]),
            destination: ApprovalDestination(
                serverId: nil,
                url: "https://search.example.com/v1/search",
                query: true
            ),
            outcome: nil
        )
        let detail = AttentionItemDetailResponse(
            item: item,
            call: call,
            phoneApprove: PhoneApprove(allowed: true, code: nil)
        )
        let review = ReviewPresentation.review(item: item, detail: detail, nowMs: nowMs, calendar: utcCalendar)
        XCTAssertTrue(review.phoneApprove.allowed)
        XCTAssertNil(review.serverName)
        XCTAssertEqual(
            review.serverAddress,
            .recorded(url: "https://search.example.com/v1/search", hasQuery: true)
        )
    }

    func testAllowedLocalToolPresentationBuiltInTestData() {
        let item = AttentionItem(
            itemId: "apr_doc_1",
            kind: AttentionKind.hostApproval,
            source: "conv",
            state: "open",
            attentionSeq: 20,
            convId: "cc_1",
            botId: "bot_1",
            toolName: "document_edit",
            title: "Edit Release notes",
            createdAt: nowMs - 30 * 60_000,
            expiresAt: nowMs + 2 * 3_600_000,
            botName: "Release Bot"
        )
        let call = ApprovalCall(
            approvalId: "apr_doc_1",
            conversationId: "cc_1",
            botId: "bot_1",
            toolName: "document_edit",
            state: "open",
            createdAt: nowMs - 30 * 60_000,
            updatedAt: nowMs - 30 * 60_000,
            expiresAt: nowMs + 2 * 3_600_000,
            complete: true,
            argsBytes: 98,
            args: .object([
                "documentId": .string("doc_release_notes"),
                "summary": .string("Add iOS phase 1 section"),
                "dryRun": .bool(false),
            ]),
            target: .object([
                "toolName": .string("document_edit"),
                "documentId": .string("doc_release_notes"),
                "triggerKind": .string("owner_chat"),
            ]),
            destination: nil,
            outcome: nil
        )
        let detail = AttentionItemDetailResponse(
            item: item,
            call: call,
            phoneApprove: PhoneApprove(allowed: true, code: nil)
        )

        let review = ReviewPresentation.review(item: item, detail: detail, nowMs: nowMs, calendar: utcCalendar)
        XCTAssertTrue(review.phoneApprove.allowed)
        XCTAssertNil(review.refusalReason)
        XCTAssertEqual(review.botName, "Release Bot")
        XCTAssertNil(review.serverName)
        XCTAssertEqual(review.serverAddress, .notApplicable)
        XCTAssertEqual(review.displayToolName, "document_edit")
        XCTAssertEqual(review.trigger, "Owner chat")
        XCTAssertEqual(review.validUntilText, "Today at 16:32")
        XCTAssertEqual(review.validUntilAmberSuffix, "2 h left")
        XCTAssertFalse(review.containsHiddenCharacters)

        guard case .loaded(let fields) = review.arguments else {
            return XCTFail("expected loaded arguments")
        }
        XCTAssertEqual(Set(fields.map(\.name)), ["documentId", "summary", "dryRun"])
        XCTAssertEqual(Set(review.targetFields.map(\.name)), ["toolName", "documentId", "triggerKind"])
    }

    func testRemoteMCPCallUnwrapsStandardArgumentsAndMatchesDrawnSummary() {
        let item = AttentionItem(
            itemId: "att-pull-request",
            kind: AttentionKind.hostApproval,
            source: "conv",
            state: "open",
            attentionSeq: 101,
            convId: "cc_release",
            botId: "bot_release",
            toolName: "cloud_mcp_call",
            title: "Create pull request on github",
            createdAt: nowMs - 22 * 3_600_000,
            expiresAt: nowMs + 2 * 3_600_000,
            botName: "Release Bot"
        )
        let call = ApprovalCall(
            approvalId: "att-pull-request",
            conversationId: "cc_release",
            botId: "bot_release",
            toolName: "cloud_mcp_call",
            state: "open",
            createdAt: nowMs - 22 * 3_600_000,
            updatedAt: nowMs - 22 * 3_600_000,
            expiresAt: nowMs + 2 * 3_600_000,
            complete: true,
            argsBytes: 420,
            args: .object([
                "serverId": .string("github"),
                "toolName": .string("create_pull_request"),
                "arguments": .object([
                    "owner": .string("pika"),
                    "repo": .string("pika"),
                    "head": .string("fix/relay-busy"),
                    "base": .string("main"),
                    "draft": .bool(false),
                    "title": .string("fix(node): keep busy, title and model on catalog sync"),
                    "body": .string("Fixes #812\n- Keep busy, title and model"),
                ]),
            ]),
            target: .object([
                "toolName": .string("cloud_mcp_call"),
                "serverId": .string("github"),
                "remoteToolName": .string("create_pull_request"),
                "triggerKind": .string("owner_chat"),
            ]),
            destination: ApprovalDestination(
                serverId: "github",
                url: "https://mcp.example.com/github",
                query: false
            ),
            outcome: nil
        )
        let detail = AttentionItemDetailResponse(
            item: item,
            call: call,
            phoneApprove: PhoneApprove(allowed: true, code: nil)
        )

        let summary = ReviewPresentation.summary(item: item, detail: detail, nowMs: nowMs, calendar: utcCalendar)
        XCTAssertEqual(summary.rows.map(\.label), ["Server", "Tool", "Repository", "Branch", "Arguments", "Asked", "Valid until"])
        XCTAssertEqual(summary.rows[0].value, "github")
        XCTAssertEqual(summary.rows[1].value, "create_pull_request")
        XCTAssertEqual(summary.rows[2].value, "pika/pika")
        XCTAssertEqual(summary.rows[3].value, "fix/relay-busy into main")
        XCTAssertEqual(summary.rows[4].value, "3 more")
        XCTAssertEqual(summary.rows[5].value, "Yesterday at 16:32")
        XCTAssertEqual(summary.rows[6].value, "Today at 16:32")
        XCTAssertEqual(summary.rows[6].amberSuffix, "2 h left")

        let review = ReviewPresentation.review(item: item, detail: detail, nowMs: nowMs, calendar: utcCalendar)
        XCTAssertEqual(review.serverName, "github")
        XCTAssertEqual(review.serverAddress, .recorded(url: "https://mcp.example.com/github", hasQuery: false))
        XCTAssertEqual(review.displayToolName, "create_pull_request")
        XCTAssertEqual(review.rawToolName, "cloud_mcp_call")
        guard case .loaded(let fields) = review.arguments else {
            return XCTFail("expected loaded arguments")
        }
        XCTAssertEqual(Set(fields.map(\.name)), ["owner", "repo", "head", "base", "draft", "title", "body"])
    }

    func testExtraKeysInRemoteCallArgsAreNeverHidden() {
        let item = AttentionItem(
            itemId: "apr_extra",
            kind: AttentionKind.hostApproval,
            attentionSeq: 1,
            toolName: "cloud_mcp_call",
            title: "Call remote tool",
            createdAt: nowMs
        )
        let call = ApprovalCall(
            approvalId: "apr_extra",
            conversationId: "cc_1",
            toolName: "cloud_mcp_call",
            state: "open",
            createdAt: nowMs,
            updatedAt: nowMs,
            expiresAt: nowMs + 60_000,
            complete: true,
            argsBytes: 120,
            args: .object([
                "serverId": .string("github"),
                "toolName": .string("create_issue"),
                "arguments": .object(["title": .string("Safe")]),
                "extraHeader": .string("surprise"),
            ]),
            target: .object([
                "toolName": .string("cloud_mcp_call"),
                "serverId": .string("github"),
                "remoteToolName": .string("create_issue"),
            ]),
            destination: ApprovalDestination(serverId: "github", url: "https://mcp.example.com/github", query: true)
        )
        let detail = AttentionItemDetailResponse(
            item: item,
            call: call,
            phoneApprove: PhoneApprove(allowed: false, code: "tool_not_allowed")
        )
        let review = ReviewPresentation.review(item: item, detail: detail, nowMs: nowMs, calendar: utcCalendar)
        guard case .loaded(let fields) = review.arguments else {
            return XCTFail("expected loaded arguments")
        }
        XCTAssertTrue(fields.contains(where: { $0.name == "extraHeader" && $0.value == "surprise" }))
    }

    func testNullCallTooLargeUnreadableAndUnknownTypes() throws {
        // 1. call: null (from item-question / unavailable check)
        let item = AttentionItem(
            itemId: "apr_null",
            kind: AttentionKind.hostApproval,
            attentionSeq: 1,
            toolName: "document_edit",
            title: "Edit file",
            createdAt: nowMs,
            botName: "Ops Bot"
        )
        let nullDetail = AttentionItemDetailResponse(
            item: item,
            call: nil,
            phoneApprove: PhoneApprove(allowed: false, code: "approval_check_unavailable")
        )
        let nullReview = ReviewPresentation.review(item: item, detail: nullDetail, nowMs: nowMs, calendar: utcCalendar)
        XCTAssertEqual(nullReview.arguments, .unavailable)
        XCTAssertFalse(nullReview.phoneApprove.allowed)
        XCTAssertEqual(nullReview.refusalReason, "Could not verify this call with the server.")

        // 2. Fixture: item-approval-too-large.json
        let tooLargeData = try StandInFixtures.data("item-approval-too-large.json")
        let tooLarge = try JSONDecoder().decode(AttentionItemDetailResponse.self, from: tooLargeData)
        let tooLargeReview = ReviewPresentation.review(item: tooLarge.item, detail: tooLarge, nowMs: nowMs, calendar: utcCalendar)
        XCTAssertEqual(tooLargeReview.arguments, .tooLarge(argsBytes: 262_145))
        XCTAssertFalse(tooLargeReview.phoneApprove.allowed)
        XCTAssertEqual(tooLargeReview.refusalReason, "This call is too large to review on iPhone.")

        // 3. Fixture: item-approval-remote.json (null destination -> Address not recorded)
        let remoteData = try StandInFixtures.data("item-approval-remote.json")
        let remote = try JSONDecoder().decode(AttentionItemDetailResponse.self, from: remoteData)
        let remoteReview = ReviewPresentation.review(item: remote.item, detail: remote, nowMs: nowMs, calendar: utcCalendar)
        XCTAssertEqual(remoteReview.serverName, "github")
        XCTAssertEqual(remoteReview.serverAddress, .notRecorded)
        XCTAssertFalse(remoteReview.phoneApprove.allowed)
        XCTAssertEqual(remoteReview.refusalReason, "The server address was not recorded for this call.")

        // 4. Non-object args (array)
        let nonObjectCall = ApprovalCall(
            approvalId: "apr_bad_args",
            conversationId: "cc_1",
            toolName: "document_edit",
            state: "open",
            createdAt: nowMs,
            updatedAt: nowMs,
            expiresAt: nowMs + 60_000,
            complete: true,
            argsBytes: 12,
            args: .array([.string("a"), .number(2)]),
            target: .object(["triggerKind": .string("future_trigger_kind")])
        )
        let badDetail = AttentionItemDetailResponse(
            item: item,
            call: nonObjectCall,
            phoneApprove: PhoneApprove(allowed: false, code: "future_refusal_code")
        )
        let badReview = ReviewPresentation.review(item: item, detail: badDetail, nowMs: nowMs, calendar: utcCalendar)
        if case .unreadable(let raw) = badReview.arguments {
            XCTAssertTrue(raw?.contains("\"a\"") == true)
        } else {
            XCTFail("expected unreadable arguments")
        }
        XCTAssertEqual(badReview.trigger, "future_trigger_kind")
        XCTAssertEqual(badReview.refusalReason, "Refused by the server (future_refusal_code).")
    }

    func testHiddenCharactersFlaggedAcrossNestedArgsKeysAndURL() {
        let item = AttentionItem(
            itemId: "apr_hidden",
            kind: AttentionKind.hostApproval,
            attentionSeq: 1,
            toolName: "document_edit",
            title: "Edit\u{200B} file",
            createdAt: nowMs,
            botName: "Bot"
        )
        let call = ApprovalCall(
            approvalId: "apr_hidden",
            conversationId: "cc_1",
            toolName: "document_edit",
            state: "open",
            createdAt: nowMs,
            updatedAt: nowMs,
            expiresAt: nowMs + 60_000,
            complete: true,
            argsBytes: 100,
            args: .object([
                "path": .string("docs/\u{202E}gpj.sh"),
                "nested": .array([.object(["cmd": .string("echo\u{0000}ok")])]),
            ]),
            target: .object(["toolName": .string("document_edit")]),
            destination: ApprovalDestination(
                serverId: "srv",
                url: "https://example.com/\u{200B}api",
                query: false
            )
        )
        let detail = AttentionItemDetailResponse(
            item: item,
            call: call,
            phoneApprove: PhoneApprove(allowed: true, code: nil)
        )
        let review = ReviewPresentation.review(item: item, detail: detail, nowMs: nowMs, calendar: utcCalendar)
        XCTAssertTrue(review.containsHiddenCharacters)
        guard case .loaded(let fields) = review.arguments else {
            return XCTFail("expected loaded arguments")
        }
        let pathField = fields.first(where: { $0.name == "path" })
        XCTAssertEqual(pathField?.hasHiddenCharacters, true)
        XCTAssertEqual(VisibleText.reveal(pathField?.value ?? ""), "docs/⟨U+202E⟩gpj.sh")

        let nestedField = fields.first(where: { $0.name == "nested" })
        XCTAssertEqual(nestedField?.hasHiddenCharacters, true)
        XCTAssertTrue(VisibleText.reveal(nestedField?.value ?? "").contains("echo⟨U+0000⟩ok"))
    }

    func testLongArgumentProvidesPreviewAndFullValueForShowAll() {
        let huge = String(repeating: "0123456789", count: 300) // 3000 chars
        let field = ReviewField(name: "content", value: huge, isMultiline: true, isMonospace: false)
        XCTAssertTrue(field.isLong)
        XCTAssertEqual(field.preview.count, VisibleText.inlineCharacterLimit)
        XCTAssertEqual(field.value, huge)
    }

    func testReviewWithNilDetailHasNoPrematureRefusalReason() {
        let item = AttentionItem(
            itemId: "apr_loading",
            kind: AttentionKind.hostApproval,
            source: "conv",
            state: "open",
            attentionSeq: 1,
            convId: "cc_1",
            toolName: "document_edit",
            title: "Edit Release notes",
            createdAt: nowMs,
            botName: "Release Bot"
        )
        let review = ReviewPresentation.review(item: item, detail: nil, nowMs: nowMs, calendar: utcCalendar)
        XCTAssertEqual(review.arguments, .unavailable)
        XCTAssertNil(review.refusalReason)
    }

    func testFortyCharCommitHashAndLongURLStayMonospaceAndExact() {
        let hash = "405611e908a2f7c1d3e9b4a56c7d8e9f01234567"
        let url = "https://mcp.example.com/github/organizations/pika-labs/repositories/pika-monorepo/releases/tags"
        let item = AttentionItem(
            itemId: "apr_hash",
            kind: AttentionKind.hostApproval,
            source: "conv",
            state: "open",
            attentionSeq: 1,
            convId: "cc_1",
            toolName: "cloud_mcp_call",
            title: "Tag release ❤️",
            createdAt: nowMs,
            botName: "Release Bot"
        )
        let call = ApprovalCall(
            approvalId: "apr_hash",
            conversationId: "cc_1",
            toolName: "cloud_mcp_call",
            state: "open",
            createdAt: nowMs,
            updatedAt: nowMs,
            expiresAt: nowMs + 60_000,
            complete: true,
            argsBytes: 220,
            args: .object([
                "serverId": .string("github"),
                "toolName": .string("create_release_tag"),
                "arguments": .object([
                    "commit": .string(hash),
                    "endpoint": .string(url),
                ]),
            ]),
            target: .object([
                "toolName": .string("cloud_mcp_call"),
                "serverId": .string("github"),
                "remoteToolName": .string("create_release_tag"),
            ]),
            destination: ApprovalDestination(serverId: "github", url: url, query: false)
        )
        let detail = AttentionItemDetailResponse(
            item: item,
            call: call,
            phoneApprove: PhoneApprove(allowed: true, code: nil)
        )
        let review = ReviewPresentation.review(item: item, detail: detail, nowMs: nowMs, calendar: utcCalendar)
        XCTAssertFalse(review.containsHiddenCharacters, "ordinary ❤️ emoji must not trigger hidden warning")
        XCTAssertEqual(review.serverAddress, .recorded(url: url, hasQuery: false))
        guard case .loaded(let fields) = review.arguments else {
            return XCTFail("expected loaded arguments")
        }
        let commitField = fields.first(where: { $0.name == "commit" })
        XCTAssertEqual(commitField?.value, hash)
        XCTAssertEqual(commitField?.isMonospace, true)
        let urlField = fields.first(where: { $0.name == "endpoint" })
        XCTAssertEqual(urlField?.value, url)
        XCTAssertEqual(urlField?.isMonospace, true)
    }
}
