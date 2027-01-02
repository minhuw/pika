import Foundation

/// Human-readable explanations for server refusal codes on `phoneApprove` and `resolve`.
/// Unknown codes from a newer server are kept verbatim so the owner always sees the reason.
public enum ApprovalRefusalText {
    public static func message(for code: String?) -> String {
        guard let raw = code?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return "Could not complete this request."
        }
        switch raw {
        case "tool_not_allowed":
            return "This tool cannot be approved on iPhone."
        case "destination_changed":
            return "The settings of this tool changed after you were asked, so the approval was cancelled."
        case "destination_not_recorded":
            return "The server address was not recorded for this call."
        case "call_too_large":
            return "This call is too large to review on iPhone."
        case "call_not_readable":
            return "This call could not be read on iPhone."
        case "approval_check_unavailable":
            return "Could not verify this call with the server."
        case "destination_unavailable":
            return "Could not verify the server address."
        case "approval_not_open":
            return "This call is no longer open."
        case "cloud_conv_drain_mode":
            return "Approvals are temporarily paused on the server."
        case "forbidden":
            return "This iPhone is not allowed to perform this action."
        case "conversation_initializing":
            return "The conversation is still starting."
        case "conversation_sealed":
            return "The conversation is closed."
        case "conversation_released":
            return "The conversation has ended."
        case "conversation_deleted":
            return "The conversation was deleted."
        case "cloud_conv_disabled":
            return "Cloud conversations are disabled on the server."
        case "unsupported_cloud_uid":
            return "This account does not support cloud approvals."
        case "approval_binding_mismatch":
            return "The call details did not match this approval."
        case "approval_not_found", "not_found":
            return "This approval is no longer on the server."
        case "bad_request":
            return "The server rejected this request."
        case "payload_too_large":
            return "The request was too large."
        case "approval_owned_by_conversation_do":
            return "This approval cannot be resolved directly."
        default:
            return "Refused by the server (\(VisibleText.reveal(raw)))."
        }
    }
}

/// One key-value argument or policy-target entry on the review screen.
public struct ReviewField: Equatable, Sendable, Identifiable {
    public let id: String
    public let name: String
    public let value: String
    public let isMultiline: Bool
    public let isMonospace: Bool
    public let isLong: Bool
    public let preview: String
    public let hasHiddenCharacters: Bool

    public init(name: String, value: String, isMultiline: Bool, isMonospace: Bool) {
        self.id = name
        self.name = name
        self.value = value
        self.isMultiline = isMultiline
        self.isMonospace = isMonospace
        self.hasHiddenCharacters = VisibleText.containsHiddenCharacters(name)
            || VisibleText.containsHiddenCharacters(value)
        if value.count > VisibleText.inlineCharacterLimit {
            self.isLong = true
            self.preview = String(value.prefix(VisibleText.inlineCharacterLimit))
        } else {
            self.isLong = false
            self.preview = value
        }
    }
}

/// One row on the Approval Summary card opened from the list.
public struct SummaryRow: Equatable, Sendable, Identifiable {
    public let id: String
    public let label: String
    public let value: String
    public let amberSuffix: String?
    public let isMonospace: Bool

    public init(
        id: String,
        label: String,
        value: String,
        amberSuffix: String? = nil,
        isMonospace: Bool = false
    ) {
        self.id = id
        self.label = label
        self.value = value
        self.amberSuffix = amberSuffix
        self.isMonospace = isMonospace
    }
}

/// Server destination presentation on the Review screen.
public enum ServerAddressDisplay: Equatable, Sendable {
    case recorded(url: String, hasQuery: Bool)
    case notRecorded
    case notApplicable
}

/// Argument display state on the Review screen.
public enum ReviewArgumentsState: Equatable, Sendable {
    case loaded([ReviewField])
    case tooLarge(argsBytes: Int)
    case unreadable(rawValue: String?)
    case closedCall
    case unavailable
}

/// Structured, deterministic data for the Approval Summary card (panel 1 of `-review.png`).
public struct ApprovalSummaryPresentation: Equatable, Sendable {
    public let botName: String?
    public let title: String
    public let rows: [SummaryRow]
    public let containsHiddenCharacters: Bool
}

/// Structured, deterministic data for the full Review screen (panel 2 & 3 of `-review.png`).
public struct ApprovalReviewPresentation: Equatable, Sendable {
    public let approvalId: String
    public let title: String
    public let botName: String?
    public let serverName: String?
    public let serverAddress: ServerAddressDisplay
    public let displayToolName: String?
    public let rawToolName: String?
    public let trigger: String?
    public let expiresAtMs: Int64?
    public let validUntilText: String?
    public let validUntilAmberSuffix: String?
    public let arguments: ReviewArgumentsState
    public let targetFields: [ReviewField]
    public let argsBytes: Int?
    public let callState: String?
    public let callOutcome: String?
    public let phoneApprove: PhoneApprove
    public let refusalReason: String?
    public let containsHiddenCharacters: Bool
}

public enum ReviewPresentation {
    public static func isRemoteTool(_ toolName: String?) -> Bool {
        guard let toolName else { return false }
        return toolName == "cloud_mcp_call"
            || toolName == "cloud_mcp_list_tools"
            || toolName.hasPrefix("mcp__")
    }

    public static func formatTrigger(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        switch trimmed {
        case "owner_chat": return "Owner chat"
        case "owner_schedule": return "Schedule"
        case "owner_doc_batch": return "Document comments"
        case "look_around": return "Look around"
        case "room_mention_owner": return "Room mention (owner)"
        case "room_mention_non_owner": return "Room mention (external)"
        case "external_webhook": return "External webhook"
        default: return trimmed
        }
    }

    public static func summary(
        item: AttentionItem,
        detail: AttentionItemDetailResponse?,
        nowMs: Int64,
        calendar: Calendar = .current
    ) -> ApprovalSummaryPresentation {
        let effectiveItem = detail?.item.preservingBotName(from: item) ?? item
        let call = detail?.call
        let targetObj = call?.target?.objectValue ?? effectiveItem.frozenPolicyTarget?.objectValue
        let argsObj = call?.args?.objectValue
        let rawTool = call?.toolName ?? effectiveItem.toolName ?? targetObj?["toolName"]?.stringValue
        let serverName = resolveServerName(call: call, target: targetObj, args: argsObj)
        let displayTool = resolveDisplayToolName(rawTool: rawTool, target: targetObj, args: argsObj)

        var rows: [SummaryRow] = []
        if let serverName {
            rows.append(SummaryRow(id: "server", label: "Server", value: serverName, isMonospace: true))
        }
        if let displayTool {
            rows.append(SummaryRow(id: "tool", label: "Tool", value: displayTool, isMonospace: true))
        }

        if let call, !call.complete {
            rows.append(
                SummaryRow(
                    id: "arguments-size",
                    label: "Arguments",
                    value: "Too large (\(TimeText.byteCount(call.argsBytes)))",
                    isMonospace: false
                )
            )
        } else if let extracted = extractDisplayedArgs(
            rawTool: rawTool,
            serverName: serverName,
            displayTool: displayTool,
            args: argsObj
        ) {
            var remaining = extracted
            if let owner = remaining["owner"]?.stringValue,
               let repo = remaining["repo"]?.stringValue,
               !owner.contains("\n"), !repo.contains("\n") {
                rows.append(
                    SummaryRow(
                        id: "arg-repository",
                        label: "Repository",
                        value: "\(owner)/\(repo)",
                        isMonospace: true
                    )
                )
                remaining.removeValue(forKey: "owner")
                remaining.removeValue(forKey: "repo")
            }
            if let head = remaining["head"]?.stringValue,
               let base = remaining["base"]?.stringValue,
               !head.contains("\n"), !base.contains("\n") {
                rows.append(
                    SummaryRow(
                        id: "arg-branch",
                        label: "Branch",
                        value: "\(head) into \(base)",
                        isMonospace: true
                    )
                )
                remaining.removeValue(forKey: "head")
                remaining.removeValue(forKey: "base")
            }

            let shortPreviewBudget = max(0, 2 - (rows.count - (serverName == nil ? 0 : 1) - (displayTool == nil ? 0 : 1)))
            if shortPreviewBudget > 0 {
                let shortKeys = remaining.keys.sorted().filter { key in
                    guard let val = remaining[key] else { return false }
                    let text = formatValue(val)
                    return !text.contains("\n") && text.count <= 48
                }
                for key in shortKeys.prefix(shortPreviewBudget) {
                    if let val = remaining.removeValue(forKey: key) {
                        rows.append(
                            SummaryRow(
                                id: "arg-\(key)",
                                label: humanizeSummaryKey(key),
                                value: formatValue(val),
                                isMonospace: isTechnicalValue(val)
                            )
                        )
                    }
                }
            }
            if !remaining.isEmpty {
                let count = remaining.count
                rows.append(
                    SummaryRow(
                        id: "arguments-more",
                        label: "Arguments",
                        value: "\(count) more",
                        isMonospace: false
                    )
                )
            }
        } else if let summaryBody = nonEmpty(effectiveItem.body) ?? nonEmpty(effectiveItem.targetSummary) {
            rows.append(SummaryRow(id: "summary", label: "Summary", value: summaryBody, isMonospace: false))
        }

        let createdAt = call?.createdAt ?? effectiveItem.createdAt
        rows.append(
            SummaryRow(
                id: "asked",
                label: "Asked",
                value: TimeText.dayAndTime(createdAt, nowMs: nowMs, calendar: calendar),
                isMonospace: false
            )
        )

        if let expiresAt = call?.expiresAt ?? effectiveItem.expiresAt {
            let dayTime = TimeText.dayAndTime(expiresAt, nowMs: nowMs, calendar: calendar)
            let remaining = TimeText.timeLeft(expiresAtMs: expiresAt, nowMs: nowMs)
            rows.append(
                SummaryRow(
                    id: "valid-until",
                    label: "Valid until",
                    value: dayTime,
                    amberSuffix: remaining,
                    isMonospace: false
                )
            )
        }

        let botName = nonEmpty(effectiveItem.botName)
        let title = effectiveItem.displayTitle
        let hasHidden = VisibleText.containsHiddenCharacters(title)
            || (botName.map(VisibleText.containsHiddenCharacters) ?? false)
            || rows.contains { VisibleText.containsHiddenCharacters($0.label) || VisibleText.containsHiddenCharacters($0.value) }

        return ApprovalSummaryPresentation(
            botName: botName,
            title: title,
            rows: rows,
            containsHiddenCharacters: hasHidden
        )
    }

    public static func review(
        item: AttentionItem,
        detail: AttentionItemDetailResponse?,
        nowMs: Int64,
        calendar: Calendar = .current
    ) -> ApprovalReviewPresentation {
        let effectiveItem = detail?.item.preservingBotName(from: item) ?? item
        let call = detail?.call
        let targetObj = call?.target?.objectValue ?? effectiveItem.frozenPolicyTarget?.objectValue
        let argsObj = call?.args?.objectValue
        let rawTool = call?.toolName ?? effectiveItem.toolName ?? targetObj?["toolName"]?.stringValue
        let serverName = resolveServerName(call: call, target: targetObj, args: argsObj)
        let displayTool = resolveDisplayToolName(rawTool: rawTool, target: targetObj, args: argsObj)

        let serverAddress: ServerAddressDisplay
        if let destination = call?.destination {
            serverAddress = .recorded(url: destination.url, hasQuery: destination.query)
        } else if serverName != nil || isRemoteTool(rawTool) {
            serverAddress = .notRecorded
        } else {
            serverAddress = .notApplicable
        }

        let trigger = formatTrigger(targetObj?["triggerKind"]?.stringValue)
        let expiresAt = call?.expiresAt ?? effectiveItem.expiresAt
        let validUntilText = expiresAt.map { TimeText.dayAndTime($0, nowMs: nowMs, calendar: calendar) }
        let validUntilAmberSuffix = expiresAt.flatMap { TimeText.timeLeft(expiresAtMs: $0, nowMs: nowMs) }

        let arguments: ReviewArgumentsState
        if let call {
            if !call.complete {
                arguments = .tooLarge(argsBytes: call.argsBytes)
            } else if call.state != "open" && call.state != "executing" && call.args == nil {
                arguments = .closedCall
            } else if let argsObj {
                let displayed = extractDisplayedArgs(
                    rawTool: rawTool,
                    serverName: serverName,
                    displayTool: displayTool,
                    args: argsObj
                ) ?? argsObj
                arguments = .loaded(makeReviewFields(from: displayed, preferShortFirst: true))
            } else {
                let rawValue = call.args.map { formatValue($0) }
                arguments = .unreadable(rawValue: rawValue)
            }
        } else {
            arguments = .unavailable
        }

        let targetFields: [ReviewField]
        if let targetObj {
            targetFields = makeReviewFields(from: targetObj, preferShortFirst: false)
        } else {
            targetFields = []
        }

        let phoneApprove = detail?.phoneApprove ?? PhoneApprove(
            allowed: false,
            code: "approval_check_unavailable"
        )
        let refusalReason: String? = if let detail, !detail.phoneApprove.allowed {
            ApprovalRefusalText.message(for: detail.phoneApprove.code)
        } else {
            nil
        }

        let botName = nonEmpty(effectiveItem.botName)
        let title = effectiveItem.displayTitle

        var hasHidden = VisibleText.containsHiddenCharacters(title)
            || (botName.map(VisibleText.containsHiddenCharacters) ?? false)
            || (serverName.map(VisibleText.containsHiddenCharacters) ?? false)
            || (displayTool.map(VisibleText.containsHiddenCharacters) ?? false)
            || (rawTool.map(VisibleText.containsHiddenCharacters) ?? false)
            || (trigger.map(VisibleText.containsHiddenCharacters) ?? false)
            || targetFields.contains(where: \.hasHiddenCharacters)

        if case .recorded(let url, _) = serverAddress, VisibleText.containsHiddenCharacters(url) {
            hasHidden = true
        }
        switch arguments {
        case .loaded(let fields):
            if fields.contains(where: \.hasHiddenCharacters) { hasHidden = true }
        case .unreadable(let rawValue):
            if let rawValue, VisibleText.containsHiddenCharacters(rawValue) { hasHidden = true }
        case .tooLarge, .closedCall, .unavailable:
            break
        }

        return ApprovalReviewPresentation(
            approvalId: call?.approvalId ?? effectiveItem.itemId,
            title: title,
            botName: botName,
            serverName: serverName,
            serverAddress: serverAddress,
            displayToolName: displayTool,
            rawToolName: rawTool,
            trigger: trigger,
            expiresAtMs: expiresAt,
            validUntilText: validUntilText,
            validUntilAmberSuffix: validUntilAmberSuffix,
            arguments: arguments,
            targetFields: targetFields,
            argsBytes: call?.argsBytes,
            callState: call?.state ?? effectiveItem.state,
            callOutcome: call?.outcome,
            phoneApprove: phoneApprove,
            refusalReason: refusalReason,
            containsHiddenCharacters: hasHidden
        )
    }

    /// Formats any `JSONValue` deterministically with raw Unicode scalars preserved so `VisibleText`
    /// reveals control, bidi and zero-width characters even inside nested arrays and objects.
    public static func formatValue(_ value: JSONValue, indent: Int = 0) -> String {
        switch value {
        case .null:
            return "null"
        case .bool(let flag):
            return flag ? "true" : "false"
        case .number(let number):
            if number.isFinite, number.rounded() == number, abs(number) <= 9_007_199_254_740_991 {
                return String(Int64(number))
            }
            return String(number)
        case .string(let text):
            return text
        case .array(let elements):
            if elements.isEmpty { return "[]" }
            let pad = String(repeating: " ", count: indent + 2)
            let closePad = String(repeating: " ", count: indent)
            let lines = elements.map { "\(pad)\(formatNestedJSON($0, indent: indent + 2))" }
            return "[\n" + lines.joined(separator: ",\n") + "\n\(closePad)]"
        case .object(let dict):
            if dict.isEmpty { return "{}" }
            let pad = String(repeating: " ", count: indent + 2)
            let closePad = String(repeating: " ", count: indent)
            let lines = dict.keys.sorted().map { key in
                "\(pad)\"\(escapeJSONQuotes(key))\": \(formatNestedJSON(dict[key]!, indent: indent + 2))"
            }
            return "{\n" + lines.joined(separator: ",\n") + "\n\(closePad)}"
        }
    }

    private static func formatNestedJSON(_ value: JSONValue, indent: Int) -> String {
        switch value {
        case .string(let text):
            return "\"\(escapeJSONQuotes(text))\""
        default:
            return formatValue(value, indent: indent)
        }
    }

    private static func escapeJSONQuotes(_ text: String) -> String {
        var out = ""
        out.reserveCapacity(text.count)
        for scalar in text.unicodeScalars {
            switch scalar {
            case "\"": out.append("\\\"")
            case "\\": out.append("\\\\")
            case "\n": out.append("\\n")
            case "\t": out.append("\\t")
            default: out.unicodeScalars.append(scalar)
            }
        }
        return out
    }

    private static func resolveServerName(
        call: ApprovalCall?,
        target: [String: JSONValue]?,
        args: [String: JSONValue]?
    ) -> String? {
        nonEmpty(call?.destination?.serverId)
            ?? nonEmpty(target?["serverId"]?.stringValue)
            ?? nonEmpty(args?["serverId"]?.stringValue)
    }

    private static func resolveDisplayToolName(
        rawTool: String?,
        target: [String: JSONValue]?,
        args: [String: JSONValue]?
    ) -> String? {
        guard let rawTool = nonEmpty(rawTool) else { return nil }
        if rawTool == "cloud_mcp_call" {
            if let remote = nonEmpty(target?["remoteToolName"]?.stringValue)
                ?? nonEmpty(args?["toolName"]?.stringValue) {
                return remote
            }
        }
        return rawTool
    }

    /// Unwraps `cloud_mcp_call.arguments` ONLY when no other key exists in `args` and `serverId`
    /// and `toolName` match what is already shown in the header. Otherwise keeps every key intact.
    private static func extractDisplayedArgs(
        rawTool: String?,
        serverName: String?,
        displayTool: String?,
        args: [String: JSONValue]?
    ) -> [String: JSONValue]? {
        guard let args else { return nil }
        guard rawTool == "cloud_mcp_call",
              let inner = args["arguments"]?.objectValue
        else {
            return args
        }
        let allowedWrapperKeys: Set<String> = ["serverId", "toolName", "arguments"]
        guard Set(args.keys).isSubset(of: allowedWrapperKeys) else {
            return args
        }
        if let argServer = args["serverId"]?.stringValue, argServer != serverName {
            return args
        }
        if let argTool = args["toolName"]?.stringValue, argTool != displayTool {
            return args
        }
        return inner
    }

    private static func makeReviewFields(
        from dict: [String: JSONValue],
        preferShortFirst: Bool
    ) -> [ReviewField] {
        let fields = dict.keys.sorted().map { key -> ReviewField in
            let value = dict[key]!
            let formatted = formatValue(value)
            let isCompound: Bool
            switch value {
            case .array, .object: isCompound = true
            default: isCompound = false
            }
            let isMultiline = isCompound
                || formatted.contains("\n")
                || formatted.count > 64
                || key.count > 12
                || VisibleText.containsHiddenCharacters(key)
            let isMonospace = isCompound || isTechnicalValue(value)
            return ReviewField(
                name: key,
                value: formatted,
                isMultiline: isMultiline,
                isMonospace: isMonospace
            )
        }
        guard preferShortFirst else { return fields }
        let short = fields.filter { !$0.isMultiline }
        let long = fields.filter(\.isMultiline)
        return short + long
    }

    private static func isTechnicalValue(_ value: JSONValue) -> Bool {
        switch value {
        case .null, .bool, .number, .array, .object:
            return true
        case .string(let text):
            if text.isEmpty || text.contains("\n") { return false }
            return !text.contains(" ")
        }
    }

    private static func humanizeSummaryKey(_ key: String) -> String {
        guard let first = key.first else { return key }
        return first.uppercased() + key.dropFirst()
    }

    private static func nonEmpty(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : raw
    }
}
