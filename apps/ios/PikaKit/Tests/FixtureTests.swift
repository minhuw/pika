import XCTest
@testable import PikaKit

final class FixtureTests: XCTestCase {
    private var fixturesDirectory: URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("docs/specs/phone", isDirectory: true)
    }

    private func fixtureURLs() throws -> [URL] {
        let urls = try FileManager.default.contentsOfDirectory(
            at: fixturesDirectory,
            includingPropertiesForKeys: nil
        )
        .filter { $0.pathExtension == "json" }
        .sorted { $0.lastPathComponent < $1.lastPathComponent }
        XCTAssertFalse(urls.isEmpty, "no phone fixtures under \(fixturesDirectory.path)")
        return urls
    }

    func testEveryFixtureDecodes() throws {
        let urls = try fixtureURLs()
        var seen = Set<String>()
        for url in urls {
            let data = try Data(contentsOf: url)
            let name = url.deletingPathExtension().lastPathComponent
            if name.hasPrefix("attention-list") {
                let decoded = try JSONDecoder().decode(AttentionListResponse.self, from: data)
                XCTAssertFalse(decoded.items.isEmpty || decoded.attentionSeq == 0, "\(name)")
                seen.insert(name)
            } else if name.hasPrefix("item-") {
                let decoded = try JSONDecoder().decode(AttentionItemDetailResponse.self, from: data)
                XCTAssertFalse(decoded.item.itemId.isEmpty, "\(name)")
                XCTAssertFalse(decoded.item.kind.isEmpty, "\(name)")
                seen.insert(name)
            } else if name == "deny" {
                let decoded = try JSONDecoder().decode(DenyReply.self, from: data)
                XCTAssertTrue(decoded.ok, "\(name)")
                XCTAssertEqual(decoded.command, "approval_deny")
                seen.insert(name)
            } else if name == "answer" {
                let decoded = try JSONDecoder().decode(AnswerReply.self, from: data)
                XCTAssertTrue(decoded.ok, "\(name)")
                XCTAssertEqual(decoded.item.kind, "bot_question")
                seen.insert(name)
            } else if name.hasPrefix("approve-") {
                let decoded = try JSONDecoder().decode(ApproveReply.self, from: data)
                XCTAssertTrue(decoded.ok, "\(name)")
                XCTAssertEqual(decoded.approvalId, "apr_1")
                seen.insert(name)
            } else if name == "error-phone-cannot-approve" {
                let decoded = try JSONDecoder().decode(PhoneErrorReply.self, from: data)
                XCTAssertEqual(decoded.error, "phone_cannot_approve")
                XCTAssertEqual(decoded.resolvedReason, "tool_not_allowed")
                seen.insert(name)
            } else {
                XCTFail("No type registered for fixture \(name)")
            }
        }
        for expected in [
            "attention-list",
            "attention-list-page",
            "item-question",
            "item-approval-open",
            "item-approval-remote",
            "item-approval-too-large",
            "deny",
            "answer",
            "approve-completed",
            "approve-executing",
            "error-phone-cannot-approve",
        ] {
            XCTAssertTrue(seen.contains(expected), "missing fixture \(expected)")
        }
    }

    func testEveryFixtureDecodesWithAnAddedUnknownField() throws {
        let urls = try fixtureURLs()
        for url in urls {
            let name = url.deletingPathExtension().lastPathComponent
            let original = try JSONDecoderFixtures.object(from: Data(contentsOf: url))
            var root = try XCTUnwrap(original as? [String: Any])
            root["futureTopLevelField"] = ["nested": true, "count": 2]
            let rewritten: Data
            if name.hasPrefix("attention-list") {
                var items = try XCTUnwrap(root["items"] as? [[String: Any]])
                if !items.isEmpty {
                    items[0]["futureItemField"] = "ignored"
                    root["items"] = items
                }
                rewritten = try JSONSerialization.data(withJSONObject: root)
                let decoded = try JSONDecoder().decode(AttentionListResponse.self, from: rewritten)
                let plain = try JSONDecoder().decode(
                    AttentionListResponse.self,
                    from: Data(contentsOf: url)
                )
                XCTAssertEqual(decoded, plain, "\(name)")
            } else if name.hasPrefix("item-") {
                var item = try XCTUnwrap(root["item"] as? [String: Any])
                item["futureItemField"] = "ignored"
                root["item"] = item
                if var call = root["call"] as? [String: Any] {
                    call["futureCallField"] = "ignored"
                    call["result"] = ["secret": "NEVER_DECODED"]
                    if var destination = call["destination"] as? [String: Any] {
                        destination["digest"] = "deadbeef"
                        call["destination"] = destination
                    }
                    root["call"] = call
                }
                if var phoneApprove = root["phoneApprove"] as? [String: Any] {
                    phoneApprove["futureFlag"] = true
                    root["phoneApprove"] = phoneApprove
                }
                rewritten = try JSONSerialization.data(withJSONObject: root)
                let decoded = try JSONDecoder().decode(AttentionItemDetailResponse.self, from: rewritten)
                let plain = try JSONDecoder().decode(
                    AttentionItemDetailResponse.self,
                    from: Data(contentsOf: url)
                )
                XCTAssertEqual(decoded, plain, "\(name)")
                XCTAssertFalse(String(describing: decoded).contains("NEVER_DECODED"))
                XCTAssertFalse(String(describing: decoded).contains("deadbeef"))
            } else if name == "deny" {
                rewritten = try JSONSerialization.data(withJSONObject: root)
                let decoded = try JSONDecoder().decode(DenyReply.self, from: rewritten)
                let plain = try JSONDecoder().decode(DenyReply.self, from: Data(contentsOf: url))
                XCTAssertEqual(decoded, plain, "\(name)")
            } else if name == "answer" {
                var item = try XCTUnwrap(root["item"] as? [String: Any])
                item["futureItemField"] = "ignored"
                root["item"] = item
                rewritten = try JSONSerialization.data(withJSONObject: root)
                let decoded = try JSONDecoder().decode(AnswerReply.self, from: rewritten)
                let plain = try JSONDecoder().decode(AnswerReply.self, from: Data(contentsOf: url))
                XCTAssertEqual(decoded, plain, "\(name)")
            } else if name.hasPrefix("approve-") {
                root["result"] = ["secret": "NEVER_DECODED"]
                rewritten = try JSONSerialization.data(withJSONObject: root)
                let decoded = try JSONDecoder().decode(ApproveReply.self, from: rewritten)
                let plain = try JSONDecoder().decode(ApproveReply.self, from: Data(contentsOf: url))
                XCTAssertEqual(decoded, plain, "\(name)")
                XCTAssertFalse(String(describing: decoded).contains("NEVER_DECODED"))
            } else if name == "error-phone-cannot-approve" {
                rewritten = try JSONSerialization.data(withJSONObject: root)
                let decoded = try JSONDecoder().decode(PhoneErrorReply.self, from: rewritten)
                let plain = try JSONDecoder().decode(PhoneErrorReply.self, from: Data(contentsOf: url))
                XCTAssertEqual(decoded, plain, "\(name)")
            } else {
                XCTFail("No type registered for fixture \(name)")
            }
        }
    }

    func testItemFixturesCarryTheQuestionBodyAndApproval() throws {
        let question = try JSONDecoder().decode(
            AttentionItemDetailResponse.self,
            from: Data(contentsOf: fixturesDirectory.appendingPathComponent("item-question.json"))
        )
        XCTAssertEqual(question.item.kind, "bot_question")
        XCTAssertEqual(question.item.title, "Which inbox should I clean?")
        XCTAssertEqual(question.item.body, "Two inboxes match your rule.")
        XCTAssertEqual(question.item.options, ["Work", "Personal"])
        XCTAssertNil(question.call)
        XCTAssertFalse(question.phoneApprove.allowed)
        XCTAssertEqual(question.phoneApprove.code, "approval_check_unavailable")

        let approval = try JSONDecoder().decode(
            AttentionItemDetailResponse.self,
            from: Data(contentsOf: fixturesDirectory.appendingPathComponent("item-approval-open.json"))
        )
        XCTAssertEqual(approval.item.kind, "host_approval")
        XCTAssertEqual(approval.item.title, "Call remote MCP github/create_issue")
        XCTAssertEqual(approval.item.body, "Create an issue in acme/web.")
        XCTAssertEqual(approval.call?.destination?.serverId, "github")
        XCTAssertEqual(approval.call?.destination?.url, "https://mcp.example.com/github")
        XCTAssertEqual(approval.call?.destination?.query, false)
        XCTAssertEqual(approval.call?.complete, true)
        XCTAssertTrue(approval.phoneApprove.allowed)
        XCTAssertNil(approval.phoneApprove.code)

        let remote = try JSONDecoder().decode(
            AttentionItemDetailResponse.self,
            from: Data(contentsOf: fixturesDirectory.appendingPathComponent("item-approval-remote.json"))
        )
        XCTAssertNil(remote.call?.destination)
        XCTAssertFalse(remote.phoneApprove.allowed)
        XCTAssertEqual(remote.phoneApprove.code, "destination_not_recorded")

        let tooLarge = try JSONDecoder().decode(
            AttentionItemDetailResponse.self,
            from: Data(contentsOf: fixturesDirectory.appendingPathComponent("item-approval-too-large.json"))
        )
        XCTAssertEqual(tooLarge.call?.complete, false)
        XCTAssertEqual(tooLarge.call?.argsBytes, 262_145)
        XCTAssertNil(tooLarge.call?.args)
        XCTAssertEqual(tooLarge.phoneApprove.code, "call_too_large")
    }

    func testMissingCompleteCountsAsFalse() throws {
        let raw = """
        {
          "approvalId": "apr_missing",
          "conversationId": "cc_1",
          "toolName": "document_edit",
          "state": "open",
          "createdAt": 1,
          "updatedAt": 2,
          "expiresAt": 3,
          "argsBytes": 2,
          "args": {}
        }
        """
        let decoded = try JSONDecoder().decode(ApprovalCall.self, from: Data(raw.utf8))
        XCTAssertFalse(decoded.complete)
    }

    func testAttentionListMatchesTheDrawnList() throws {
        let url = fixturesDirectory.appendingPathComponent("attention-list.json")
        let list = try JSONDecoder().decode(
            AttentionListResponse.self,
            from: Data(contentsOf: url)
        )
        XCTAssertFalse(list.hasMore)
        XCTAssertEqual(
            list.items.map(\.kind),
            ["host_approval", "bot_question", "bot_memory_proposal", "doc_proposal", "bot_failure"]
        )
        XCTAssertEqual(
            list.items.map(\.displayTitle),
            [
                "Create pull request on github",
                "发布说明先写中文还是英文？",
                "Remember: 提交信息用英文，正文写原因",
                "3 proposed changes to RoomDO 草稿",
                "Scheduled run failed: 依赖检查",
            ]
        )
        XCTAssertEqual(list.items[0].botName, "Release Bot")
        XCTAssertEqual(list.items[0].body, "pika/pika, fix/relay-busy into main")
        let question = list.items[1]
        XCTAssertTrue(question.isBoardQuestion)
        XCTAssertEqual(question.boardItemNo, "12")
        XCTAssertEqual(question.options, ["中文", "English"])
        XCTAssertEqual(list.items[4].botName, "Ops Bot")
        XCTAssertEqual(list.items[4].body, "the provider refused twice (529)")
    }

    func testOptionsBelongOnlyToBoardQuestions() throws {
        let plain = AttentionItem(
            itemId: "att-question",
            kind: "bot_question",
            source: "conv",
            attentionSeq: 1,
            convId: "cc_1",
            title: "A conversation question",
            metadata: .object(["options": .array([.string("Yes"), .string("No")])]),
            createdAt: 1
        )
        XCTAssertFalse(plain.isBoardQuestion)
        XCTAssertEqual(plain.options, [])
        XCTAssertNil(plain.boardItemNo)

        let board = AttentionItem(
            itemId: "bot_item_ask:bot_x:12:ask_1",
            kind: "bot_question",
            source: "pika",
            attentionSeq: 2,
            title: "Board question",
            metadata: .object([
                "itemNo": .number(12),
                "options": .array([.string(" A "), .string(""), .string("B"), .string("C"), .string("D"), .string("E")]),
            ]),
            createdAt: 2
        )
        XCTAssertTrue(board.isBoardQuestion)
        XCTAssertEqual(board.boardItemNo, "12")
        XCTAssertEqual(board.options, ["A", "B", "C", "D"])
    }
}

private struct AnswerReply: Decodable, Equatable {
    let ok: Bool
    let attentionSeq: Int64
    let item: AttentionItem
}

private enum JSONDecoderFixtures {
    static func object(from data: Data) throws -> Any {
        try JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])
    }
}
