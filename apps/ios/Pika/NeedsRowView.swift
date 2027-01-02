import SwiftUI

struct NeedsRowView: View {
    let item: AttentionItem
    let nowMs: Int64
    let draft: String?
    let disabled: Bool
    let onChoose: (String) -> Void
    var onOpen: (() -> Void)? = nil

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    private let theme = PikaTheme.current

    private var stacked: Bool {
        dynamicTypeSize >= .xxxLarge
    }

    private var timeLeft: String? {
        item.expiresAt.flatMap { TimeText.timeLeft(expiresAtMs: $0, nowMs: nowMs) }
    }

    private var hasInlineQuickChoices: Bool {
        item.isQuestion && item.effectiveQuestions.count <= 1 && !item.firstQuestionOptionLabels.isEmpty
    }

    private var openHint: LocalizedStringKey {
        item.isQuestion ? "Opens question" : "Opens approval summary"
    }

    var body: some View {
        Group {
            if let onOpen, !hasInlineQuickChoices {
                Button(action: onOpen) {
                    rowContent
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text(accessibilityLabel))
                .accessibilityHint(Text(openHint))
            } else {
                rowContent
            }
        }
    }

    private var rowContent: some View {
        Group {
            if stacked {
                stackedLayout
            } else {
                inlineLayout
            }
        }
        .padding(.leading, 22)
        .padding(.trailing, 20)
        .padding(.vertical, 12)
    }

    private var inlineLayout: some View {
        HStack(alignment: .top, spacing: 14) {
            iconView
                .frame(width: 22, height: 22, alignment: .center)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                tappableHeader {
                    headerBlock
                }
                questionSection
            }
        }
    }

    private var stackedLayout: some View {
        VStack(alignment: .leading, spacing: 4) {
            tappableHeader {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .center) {
                        iconView
                        Spacer(minLength: 8)
                        ageText
                    }
                    Text(verbatim: VisibleText.reveal(item.displayTitle))
                        .font(.headline)
                        .foregroundStyle(theme.ink)
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                    metaRow
                    bodyText
                }
            }
            questionSection
        }
    }

    @ViewBuilder
    private func tappableHeader<Content: View>(@ViewBuilder content: () -> Content) -> some View {
        if let onOpen, hasInlineQuickChoices {
            Button(action: onOpen) {
                content()
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text(accessibilityLabel))
            .accessibilityHint(Text(openHint))
        } else {
            content()
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(Text(accessibilityLabel))
        }
    }

    private var headerBlock: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(verbatim: VisibleText.reveal(item.displayTitle))
                    .font(.headline)
                    .foregroundStyle(theme.ink)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 8)
                ageText
            }
            metaRow
            bodyText
        }
    }

    private var iconView: some View {
        Image(systemName: item.symbolName)
            .font(.title3.weight(.medium))
            .foregroundStyle(item.iconIsRed ? theme.redGlyph : theme.amber)
            .accessibilityHidden(true)
    }

    private var ageText: some View {
        Text(TimeText.age(createdAtMs: item.createdAt, nowMs: nowMs))
            .font(.footnote)
            .foregroundStyle(theme.subtle)
            .fixedSize()
    }

    @ViewBuilder
    private var metaRow: some View {
        let bot = cleaned(item.botName)
        let extra = metaExtra
        if bot != nil || extra != nil {
            Text(metaAttributedString(bot: bot, extra: extra))
                .font(.subheadline)
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    @ViewBuilder
    private var bodyText: some View {
        if item.kind == AttentionKind.hostApproval || item.isQuestion,
           let body = cleaned(item.body) {
            Text(verbatim: VisibleText.reveal(body))
                .font(.subheadline)
                .foregroundStyle(theme.muted)
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var metaExtra: (text: String, amber: Bool)? {
        switch item.kind {
        case AttentionKind.hostApproval:
            if let timeLeft { return (timeLeft, true) }
            return nil
        case AttentionKind.botQuestion:
            if let itemNo = item.item?.no { return ("Item \(itemNo)", false) }
            if item.effectiveQuestions.count > 1 { return ("\(item.effectiveQuestions.count) questions", false) }
            if let timeLeft { return (timeLeft, true) }
            return nil
        case AttentionKind.agentQuestion:
            if item.agent?.online == false { return ("Machine offline", true) }
            if item.effectiveQuestions.count > 1 { return ("\(item.effectiveQuestions.count) questions", false) }
            if let name = cleaned(item.agent?.name) { return (name, false) }
            return nil
        default:
            if let body = cleaned(item.body) { return (body, false) }
            if let timeLeft { return (timeLeft, true) }
            return nil
        }
    }

    private func metaAttributedString(bot: String?, extra: (text: String, amber: Bool)?) -> AttributedString {
        var result = AttributedString()
        if let bot {
            var part = AttributedString(VisibleText.reveal(bot))
            part.foregroundColor = theme.muted
            result += part
        }
        if let extra {
            if bot != nil {
                var separator = AttributedString(" · ")
                separator.foregroundColor = theme.muted
                result += separator
            }
            var part = AttributedString(VisibleText.reveal(extra.text))
            part.foregroundColor = extra.amber ? theme.amberText : theme.muted
            result += part
        }
        return result
    }

    @ViewBuilder
    private var questionSection: some View {
        if item.isQuestion {
            let options = item.effectiveQuestions.count <= 1 ? item.firstQuestionOptionLabels : []
            let preview = QuestionDraft.listPreview(raw: draft)
            let draftText = preview.ownPreview
            if !options.isEmpty || draftText != nil {
                VStack(alignment: .leading, spacing: 10) {
                    if !options.isEmpty {
                        if stacked {
                            VStack(spacing: 10) {
                                ForEach(options, id: \.self) { option in
                                    choiceButton(
                                        option,
                                        selected: preview.chosenOption == option,
                                        fillWidth: true
                                    )
                                }
                            }
                        } else {
                            FlowLayout(spacing: 10, lineSpacing: 10) {
                                ForEach(options, id: \.self) { option in
                                    choiceButton(
                                        option,
                                        selected: preview.chosenOption == option,
                                        fillWidth: false
                                    )
                                }
                            }
                        }
                    }
                    if let draftText {
                        draftPreviewView(draftText)
                    }
                }
                .padding(.top, 10)
            }
        }
    }

    @ViewBuilder
    private func draftPreviewView(_ draftText: String) -> some View {
        let revealed = VisibleText.reveal(draftText)
        let label = Text(verbatim: revealed)
            .font(.callout)
            .foregroundStyle(disabled ? theme.subtle : theme.ink)
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity)
            .padding(.horizontal, 18)
            .padding(.vertical, 10)
            .background(
                RoundedRectangle(cornerRadius: 24, style: .continuous)
                    .fill(theme.softFill)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 24, style: .continuous)
                    .stroke(theme.softBorder, lineWidth: 1)
            )
            .fixedSize(horizontal: false, vertical: true)

        if let onOpen, hasInlineQuickChoices {
            Button(action: onOpen) {
                label
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text(verbatim: String(localized: "Answer draft: \(revealed)")))
            .accessibilityHint(Text(openHint))
        } else {
            label
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(Text(verbatim: String(localized: "Answer draft: \(revealed)")))
        }
    }

    private func choiceButton(_ option: String, selected: Bool, fillWidth: Bool) -> some View {
        let revealed = VisibleText.reveal(option)
        return Button {
            onChoose(option)
        } label: {
            Text(verbatim: revealed)
                .font(.body.weight(selected ? .semibold : .regular))
                .foregroundStyle(disabled ? theme.subtle : theme.ink)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 15)
                .padding(.vertical, 10)
                .frame(maxWidth: fillWidth ? .infinity : nil, minHeight: 44)
                .background(Capsule(style: .continuous).fill(selected ? theme.raised : theme.softFill))
                .overlay(
                    Capsule(style: .continuous)
                        .stroke(selected ? theme.accent : theme.softBorder, lineWidth: selected ? 1.5 : 1)
                )
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityLabel(Text(verbatim: revealed))
    }

    private var accessibilityLabel: String {
        var parts: [String] = [item.kindLabel, item.displayTitle]
        if let bot = cleaned(item.botName) {
            parts.append(bot)
        }
        if let timeLeft {
            parts.append(timeLeft)
        }
        if let itemNo = item.item?.no {
            parts.append("Item \(itemNo)")
        }
        if item.kind == AttentionKind.agentQuestion {
            if let name = cleaned(item.agent?.name) {
                parts.append(name)
            }
            if item.agent?.online == false {
                parts.append("Machine offline")
            }
        }
        if let body = cleaned(item.body), item.iconIsRed || item.isQuestion {
            parts.append(body)
        }
        if item.state != "open" {
            parts.append(stateWord)
        }
        return parts.joined(separator: ", ")
    }

    private var stateWord: String {
        switch item.state {
        case "approved": return "Approved"
        case "executing": return "Running"
        case "completed": return "Completed"
        case "denied": return "Denied"
        case "expired": return "Expired"
        case "cancelled": return "Cancelled"
        case "unknown": return "Result unknown"
        case "resolved": return "Resolved"
        case "dismissed": return "Dismissed"
        default: return item.state
        }
    }

    private func cleaned(_ value: String?) -> String? {
        guard let value else { return nil }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
}

extension AttentionItem {
    var symbolName: String {
        switch kind {
        case AttentionKind.hostApproval: return "exclamationmark.shield"
        case AttentionKind.botQuestion, AttentionKind.agentQuestion: return "questionmark.circle"
        case AttentionKind.botMemoryProposal: return "bookmark"
        case AttentionKind.docProposal, AttentionKind.docMention: return "doc.text"
        case AttentionKind.botFailure: return "exclamationmark.triangle"
        case AttentionKind.botPaused: return "pause.circle"
        case AttentionKind.nodeOffline: return "wifi.slash"
        case AttentionKind.isolatedQuotaFull: return "gauge"
        case AttentionKind.botNeed: return "bell"
        default: return "circle"
        }
    }

    var iconIsRed: Bool {
        kind == AttentionKind.botFailure || kind == AttentionKind.nodeOffline
    }
}
