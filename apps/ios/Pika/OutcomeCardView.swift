import SwiftUI
import UIKit

/// Visual styling for an `ApprovalOutcome`, shared between list outcome cards and detail banners.
struct OutcomeVisual {
    let symbol: String
    let isSpinner: Bool
    let headlineColor: Color
    let glyphColor: Color
    let itemIconColor: Color

    static func make(for outcome: ApprovalOutcome, theme: PikaTheme) -> OutcomeVisual {
        switch outcome.kind {
        case .running:
            return OutcomeVisual(
                symbol: "clock",
                isSpinner: true,
                headlineColor: theme.blue,
                glyphColor: theme.blueGlyph,
                itemIconColor: theme.blueGlyph
            )
        case .approved:
            return OutcomeVisual(
                symbol: "checkmark.circle",
                isSpinner: false,
                headlineColor: theme.green,
                glyphColor: theme.greenGlyph,
                itemIconColor: theme.subtle
            )
        case .denied:
            return OutcomeVisual(
                symbol: "xmark.circle",
                isSpinner: false,
                headlineColor: theme.ink,
                glyphColor: theme.muted,
                itemIconColor: theme.subtle
            )
        case .expired:
            return OutcomeVisual(
                symbol: "clock",
                isSpinner: false,
                headlineColor: theme.ink,
                glyphColor: theme.muted,
                itemIconColor: theme.subtle
            )
        case .cancelled:
            return OutcomeVisual(
                symbol: "pause.circle",
                isSpinner: false,
                headlineColor: theme.ink,
                glyphColor: theme.muted,
                itemIconColor: theme.subtle
            )
        case .resultUnknown:
            return OutcomeVisual(
                symbol: "questionmark.circle",
                isSpinner: false,
                headlineColor: theme.ink,
                glyphColor: theme.muted,
                itemIconColor: theme.subtle
            )
        case .phoneCannotApprove:
            return OutcomeVisual(
                symbol: "laptopcomputer",
                isSpinner: false,
                headlineColor: theme.muted,
                glyphColor: theme.muted,
                itemIconColor: theme.amber
            )
        case .notApproved, .notDenied:
            return OutcomeVisual(
                symbol: "xmark.circle",
                isSpinner: false,
                headlineColor: theme.red,
                glyphColor: theme.redGlyph,
                itemIconColor: theme.redGlyph
            )
        case .deliveryUnconfirmed:
            return OutcomeVisual(
                symbol: "exclamationmark.circle",
                isSpinner: false,
                headlineColor: theme.amberText,
                glyphColor: theme.amber,
                itemIconColor: theme.amber
            )
        case .gone:
            return OutcomeVisual(
                symbol: "slash.circle",
                isSpinner: false,
                headlineColor: theme.muted,
                glyphColor: theme.muted,
                itemIconColor: theme.subtle
            )
        }
    }
}

/// Inline status banner shown on Approval Summary / Review after an action is taken.
struct ApprovalOutcomeBanner: View {
    let outcome: ApprovalOutcome
    let isChecking: Bool
    let isOffline: Bool
    let onCheckAgain: () -> Void

    private let theme = PikaTheme.current

    var body: some View {
        let visual = OutcomeVisual.make(for: outcome, theme: theme)
        let headline = outcome.headline()
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                if visual.isSpinner {
                    ProgressView()
                        .controlSize(.small)
                        .tint(visual.glyphColor)
                        .accessibilityHidden(true)
                } else {
                    Image(systemName: visual.symbol)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(visual.glyphColor)
                        .accessibilityHidden(true)
                }
                Text(headline)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(visual.headlineColor)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let detail = outcome.detail, !detail.isEmpty {
                VisibleTextView(detail, style: .subheadline, color: theme.muted)
            }
            if outcome.offersCheckAgain {
                Button {
                    onCheckAgain()
                } label: {
                    HStack(spacing: 8) {
                        if isChecking {
                            ProgressView()
                                .controlSize(.small)
                                .tint(theme.ink)
                        }
                        Text("Check again")
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(isOffline ? theme.subtle : theme.ink)
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                    .frame(minHeight: 44)
                    .background(Capsule(style: .continuous).fill(theme.softFill))
                    .overlay(Capsule(style: .continuous).stroke(theme.softBorder, lineWidth: 1))
                    .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .disabled(isChecking || isOffline)
                .padding(.top, 2)
                .accessibilityLabel(Text("Check again"))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .background(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(theme.soft)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(theme.hairline, lineWidth: 1)
        )
        .accessibilityElement(children: outcome.offersCheckAgain ? .contain : .combine)
    }
}

/// Acted-on item card in the Needs you list (column 5 of `ios-design-v3-states.png`).
struct NeedsOutcomeCardView: View {
    let record: NeedsOutcomeRecord
    let isChecking: Bool
    let isOffline: Bool
    let onCheckAgain: () -> Void
    let onOpen: (() -> Void)?

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    private let theme = PikaTheme.current

    private var stacked: Bool {
        dynamicTypeSize >= .xxxLarge
    }

    var body: some View {
        let visual = OutcomeVisual.make(for: record.outcome, theme: theme)
        let headline = record.outcome.headline()
        let bot = cleaned(record.item.botName)

        VStack(alignment: .leading, spacing: 0) {
            if stacked {
                VStack(alignment: .leading, spacing: 6) {
                    Image(systemName: record.item.symbolName)
                        .font(.body.weight(.medium))
                        .foregroundStyle(visual.itemIconColor)
                        .accessibilityHidden(true)
                    cardDetails(visual: visual, headline: headline, bot: bot)
                }
            } else {
                HStack(alignment: .top, spacing: 12) {
                    Image(systemName: record.item.symbolName)
                        .font(.body.weight(.medium))
                        .foregroundStyle(visual.itemIconColor)
                        .frame(width: 22, height: 22, alignment: .center)
                        .accessibilityHidden(true)
                    cardDetails(visual: visual, headline: headline, bot: bot)
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
        .background(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .fill(theme.raised)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(theme.hairline, lineWidth: 1)
        )
        .shadow(
            color: colorScheme == .light ? .black.opacity(0.04) : .clear,
            radius: 8,
            x: 0,
            y: 2
        )
        .contentShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        .onTapGesture {
            onOpen?()
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 5)
        .accessibilityElement(children: record.outcome.offersCheckAgain ? .contain : .combine)
        .accessibilityAddTraits(onOpen != nil && !record.outcome.offersCheckAgain ? .isButton : [])
    }

    private func cardDetails(visual: OutcomeVisual, headline: String, bot: String?) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: VisibleText.reveal(record.item.displayTitle))
                .font(.headline)
                .foregroundStyle(theme.ink)
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)

            if let bot {
                Text(verbatim: VisibleText.reveal(bot))
                    .font(.subheadline)
                    .foregroundStyle(theme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }

            HStack(alignment: .firstTextBaseline, spacing: 6) {
                if visual.isSpinner {
                    ProgressView()
                        .controlSize(.small)
                        .tint(visual.glyphColor)
                        .accessibilityHidden(true)
                } else {
                    Image(systemName: visual.symbol)
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(visual.glyphColor)
                        .accessibilityHidden(true)
                }
                Text(verbatim: headline)
                    .font(.subheadline)
                    .foregroundStyle(visual.headlineColor)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.top, 2)

            if let detail = record.outcome.detail, !detail.isEmpty {
                Text(verbatim: VisibleText.reveal(detail))
                    .font(.subheadline)
                    .foregroundStyle(theme.muted)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if record.outcome.offersCheckAgain {
                Button {
                    onCheckAgain()
                } label: {
                    HStack(spacing: 8) {
                        if isChecking {
                            ProgressView()
                                .controlSize(.small)
                                .tint(theme.ink)
                        }
                        Text("Check again")
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(isOffline ? theme.subtle : theme.ink)
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                    .frame(minHeight: 44)
                    .background(Capsule(style: .continuous).fill(theme.softFill))
                    .overlay(Capsule(style: .continuous).stroke(theme.softBorder, lineWidth: 1))
                    .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .disabled(isChecking || isOffline)
                .padding(.top, 6)
                .accessibilityLabel(Text("Check again"))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func cleaned(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
}

// MARK: - Question outcomes

struct QuestionOutcomeVisual {
    let symbol: String
    let headlineColor: Color
    let glyphColor: Color
    let itemIconColor: Color

    static func make(for outcome: QuestionOutcome, theme: PikaTheme) -> QuestionOutcomeVisual {
        switch outcome.kind {
        case .sent(_, let delivery):
            switch delivery {
            case "held":
                return QuestionOutcomeVisual(
                    symbol: "pause.circle",
                    headlineColor: theme.amberText,
                    glyphColor: theme.amber,
                    itemIconColor: theme.amber
                )
            case "failed":
                return QuestionOutcomeVisual(
                    symbol: "exclamationmark.circle",
                    headlineColor: theme.red,
                    glyphColor: theme.redGlyph,
                    itemIconColor: theme.redGlyph
                )
            default:
                return QuestionOutcomeVisual(
                    symbol: "checkmark.circle",
                    headlineColor: theme.green,
                    glyphColor: theme.greenGlyph,
                    itemIconColor: theme.subtle
                )
            }
        case .dismissed:
            return QuestionOutcomeVisual(
                symbol: "xmark.circle",
                headlineColor: theme.ink,
                glyphColor: theme.muted,
                itemIconColor: theme.subtle
            )
        case .alreadyAnswered:
            return QuestionOutcomeVisual(
                symbol: "checkmark.circle",
                headlineColor: theme.ink,
                glyphColor: theme.muted,
                itemIconColor: theme.subtle
            )
        case .closedElsewhere:
            return QuestionOutcomeVisual(
                symbol: "pause.circle",
                headlineColor: theme.ink,
                glyphColor: theme.muted,
                itemIconColor: theme.subtle
            )
        case .unusedAnswer:
            return QuestionOutcomeVisual(
                symbol: "exclamationmark.circle",
                headlineColor: theme.amberText,
                glyphColor: theme.amber,
                itemIconColor: theme.amber
            )
        case .notSent:
            return QuestionOutcomeVisual(
                symbol: "xmark.circle",
                headlineColor: theme.red,
                glyphColor: theme.redGlyph,
                itemIconColor: theme.redGlyph
            )
        case .deliveryUnconfirmed:
            return QuestionOutcomeVisual(
                symbol: "exclamationmark.circle",
                headlineColor: theme.amberText,
                glyphColor: theme.amber,
                itemIconColor: theme.amber
            )
        case .gone:
            return QuestionOutcomeVisual(
                symbol: "slash.circle",
                headlineColor: theme.muted,
                glyphColor: theme.muted,
                itemIconColor: theme.subtle
            )
        }
    }
}

/// Inline status panel on `QuestionView` showing Sent, Bot is paused, Already answered + winning
/// answer + owner's draft with `Copy` / `Remove`, Delivery unconfirmed + `Check again`, or Not sent.
struct QuestionOutcomeBanner: View {
    let outcome: QuestionOutcome
    let questions: [QuestionEntry]
    let copyText: String
    let isChecking: Bool
    let isOffline: Bool
    let onCheckAgain: () -> Void
    var onRemove: (() -> Void)? = nil

    @State private var copied = false
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    private let theme = PikaTheme.current

    private var stacked: Bool {
        dynamicTypeSize >= .xxxLarge
    }

    var body: some View {
        let visual = QuestionOutcomeVisual.make(for: outcome, theme: theme)
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Image(systemName: visual.symbol)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(visual.glyphColor)
                        .accessibilityHidden(true)
                    Text(LocalizedStringKey(outcome.headline))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(visual.headlineColor)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if let subtitle = detailSubtitle {
                    Text(verbatim: VisibleText.reveal(subtitle))
                        .font(.subheadline)
                        .foregroundStyle(theme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            outcomeContent
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 14)
        .padding(.vertical, 14)
        .background(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(theme.soft)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(theme.hairline, lineWidth: 1)
        )
    }

    private var detailSubtitle: String? {
        switch outcome.kind {
        case .sent(_, let delivery):
            return delivery == "pending" ? String(localized: "Sending") : nil
        case .dismissed(let delivery):
            return delivery == "pending" ? String(localized: "Sending") : nil
        case .alreadyAnswered(let winner, let answeredFrom, let delivery, _):
            if (winner ?? []).isEmpty {
                return nil
            }
            let place = QuestionPlaceText.label(for: answeredFrom)
            if let deliveryText = QuestionDeliveryText.label(for: delivery) {
                return "\(place) · \(deliveryText)"
            }
            return place
        case .unusedAnswer(_, let answeredFrom, _, _):
            return QuestionPlaceText.label(for: answeredFrom)
        case .notSent(_, let detail):
            return detail
        case .deliveryUnconfirmed, .closedElsewhere, .gone:
            return nil
        }
    }

    @ViewBuilder
    private var outcomeContent: some View {
        switch outcome.kind {
        case .sent(let answers, _):
            if !answers.isEmpty {
                answerBox(answers: answers, muted: false)
            }

        case .alreadyAnswered(let winner, _, _, let ownDraft):
            if let winner, !winner.isEmpty {
                answerBox(answers: winner, muted: false)
            }
            if let ownDraft, !ownDraft.isEmpty {
                unsentDraftSection(label: "Your answer was not sent", answers: ownDraft)
            }

        case .unusedAnswer(let winner, _, let unused, _):
            if !winner.isEmpty {
                answerBox(answers: winner, muted: false)
            }
            if !unused.isEmpty {
                unsentDraftSection(label: "Your answer was not used", answers: unused)
            }

        case .closedElsewhere(_, let ownDraft), .gone(let ownDraft):
            if let ownDraft, !ownDraft.isEmpty {
                unsentDraftSection(label: "Your answer was not sent", answers: ownDraft)
            }

        case .deliveryUnconfirmed(_, let sentAnswers, let ownDraft, let offersCheckAgain, let canRetry):
            if !canRetry, let shown = sentAnswers ?? ownDraft, !shown.isEmpty {
                answerBox(answers: shown, muted: false)
            }
            if offersCheckAgain {
                checkAgainButton
            }

        case .dismissed, .notSent:
            EmptyView()
        }
    }

    private func unsentDraftSection(label: String, answers: [String]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Rectangle()
                .fill(theme.hairline)
                .frame(height: 1)
            Text(LocalizedStringKey(label))
                .font(.footnote.weight(.medium))
                .foregroundStyle(theme.muted)
            answerBox(answers: answers, muted: true)
            if stacked {
                VStack(alignment: .leading, spacing: 8) {
                    copyButton
                    if let onRemove {
                        removeButton(action: onRemove)
                    }
                }
            } else {
                HStack(spacing: 10) {
                    copyButton
                    if let onRemove {
                        removeButton(action: onRemove)
                    }
                }
            }
        }
    }

    private func answerBox(answers: [String], muted: Bool) -> some View {
        let nonEmptyPairs = Array(answers.enumerated()).filter {
            !$0.element.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
        return VStack(alignment: .leading, spacing: 8) {
            ForEach(nonEmptyPairs, id: \.offset) { index, text in
                VStack(alignment: .leading, spacing: 2) {
                    if questions.count > 1 && index < questions.count {
                        Text(verbatim: "\(index + 1). \(VisibleText.reveal(questions[index].question))")
                            .font(.footnote)
                            .foregroundStyle(theme.muted)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    Text(verbatim: VisibleText.reveal(text))
                        .font(.body)
                        .foregroundStyle(muted ? theme.muted : theme.ink)
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(theme.raised)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .stroke(theme.hairline, lineWidth: 1)
        )
    }

    private var copyButton: some View {
        Button {
            UIPasteboard.general.string = copyText
            copied = true
        } label: {
            HStack(spacing: 6) {
                Image(systemName: copied ? "checkmark" : "doc.on.doc")
                    .font(.footnote.weight(.medium))
                    .accessibilityHidden(true)
                Text(copied ? "Copied" : "Copy")
                    .font(.subheadline.weight(.medium))
            }
            .foregroundStyle(theme.ink)
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .frame(minHeight: 44)
            .background(Capsule(style: .continuous).fill(theme.softFill))
            .overlay(Capsule(style: .continuous).stroke(theme.softBorder, lineWidth: 1))
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(copied ? "Copied" : "Copy your answer"))
    }

    private func removeButton(action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text("Remove")
                .font(.subheadline.weight(.medium))
                .foregroundStyle(theme.muted)
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .frame(minHeight: 44)
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text("Remove saved answer"))
    }

    private var checkAgainButton: some View {
        Button {
            onCheckAgain()
        } label: {
            HStack(spacing: 8) {
                if isChecking {
                    ProgressView()
                        .controlSize(.small)
                        .tint(theme.ink)
                }
                Text("Check again")
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(isOffline ? theme.subtle : theme.ink)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .frame(minHeight: 44)
            .background(Capsule(style: .continuous).fill(theme.softFill))
            .overlay(Capsule(style: .continuous).stroke(theme.softBorder, lineWidth: 1))
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .disabled(isChecking || isOffline)
        .accessibilityLabel(Text("Check again"))
    }
}

/// Acted-on question card in the Needs you list (bottom card of column 5 in `ios-design-v3-states.png`).
struct NeedsQuestionOutcomeCardView: View {
    let record: NeedsQuestionOutcomeRecord
    let isChecking: Bool
    let isOffline: Bool
    let onCheckAgain: () -> Void
    let onOpen: (() -> Void)?
    var onRemove: (() -> Void)? = nil

    @State private var copied = false
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    private let theme = PikaTheme.current

    private var stacked: Bool {
        dynamicTypeSize >= .xxxLarge
    }

    private var hasActionButtons: Bool {
        record.outcome.offersCheckAgain || record.outcome.keepsCardUntilRemoved
    }

    var body: some View {
        let visual = QuestionOutcomeVisual.make(for: record.outcome, theme: theme)
        let sender = senderName

        VStack(alignment: .leading, spacing: 0) {
            if stacked {
                VStack(alignment: .leading, spacing: 6) {
                    Image(systemName: record.item.symbolName)
                        .font(.body.weight(.medium))
                        .foregroundStyle(visual.itemIconColor)
                        .accessibilityHidden(true)
                    cardDetails(visual: visual, sender: sender)
                }
            } else {
                HStack(alignment: .top, spacing: 12) {
                    Image(systemName: record.item.symbolName)
                        .font(.body.weight(.medium))
                        .foregroundStyle(visual.itemIconColor)
                        .frame(width: 22, height: 22, alignment: .center)
                        .accessibilityHidden(true)
                    cardDetails(visual: visual, sender: sender)
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
        .background(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .fill(theme.raised)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(theme.hairline, lineWidth: 1)
        )
        .shadow(
            color: colorScheme == .light ? .black.opacity(0.04) : .clear,
            radius: 8,
            x: 0,
            y: 2
        )
        .contentShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        .onTapGesture {
            onOpen?()
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 5)
        .accessibilityElement(children: hasActionButtons ? .contain : .combine)
        .accessibilityAddTraits(onOpen != nil && !hasActionButtons ? .isButton : [])
    }

    private func cardDetails(visual: QuestionOutcomeVisual, sender: String?) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: VisibleText.reveal(record.item.displayTitle))
                .font(.headline)
                .foregroundStyle(theme.ink)
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)

            if let sender {
                Text(verbatim: VisibleText.reveal(sender))
                    .font(.subheadline)
                    .foregroundStyle(theme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }

            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Image(systemName: visual.symbol)
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(visual.glyphColor)
                    .accessibilityHidden(true)
                Text(LocalizedStringKey(record.outcome.headline))
                    .font(.subheadline)
                    .foregroundStyle(visual.headlineColor)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.top, 2)

            if let sub = cardSubtitle {
                Text(verbatim: VisibleText.reveal(sub))
                    .font(.subheadline)
                    .foregroundStyle(theme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if let preview = draftPreviewText {
                Text(verbatim: VisibleText.reveal(preview))
                    .font(.subheadline)
                    .foregroundStyle(theme.ink)
                    .multilineTextAlignment(.leading)
                    .lineLimit(3)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .fill(theme.soft)
                    )
                    .padding(.top, 4)
            }

            if record.outcome.offersCheckAgain {
                Button {
                    onCheckAgain()
                } label: {
                    HStack(spacing: 8) {
                        if isChecking {
                            ProgressView()
                                .controlSize(.small)
                                .tint(theme.ink)
                        }
                        Text("Check again")
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(isOffline ? theme.subtle : theme.ink)
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                    .frame(minHeight: 44)
                    .background(Capsule(style: .continuous).fill(theme.softFill))
                    .overlay(Capsule(style: .continuous).stroke(theme.softBorder, lineWidth: 1))
                    .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .disabled(isChecking || isOffline)
                .padding(.top, 6)
                .accessibilityLabel(Text("Check again"))
            } else if record.outcome.keepsCardUntilRemoved, let own = record.outcome.ownDraft {
                let copyPayload = QuestionDraft.copyableText(
                    questions: record.item.effectiveQuestions,
                    answers: own
                )
                Group {
                    if stacked {
                        VStack(alignment: .leading, spacing: 8) {
                            cardCopyButton(text: copyPayload)
                            if let onRemove {
                                cardRemoveButton(action: onRemove)
                            }
                        }
                    } else {
                        HStack(spacing: 10) {
                            cardCopyButton(text: copyPayload)
                            if let onRemove {
                                cardRemoveButton(action: onRemove)
                            }
                        }
                    }
                }
                .padding(.top, 6)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func cardCopyButton(text: String) -> some View {
        Button {
            UIPasteboard.general.string = text
            copied = true
        } label: {
            HStack(spacing: 6) {
                Image(systemName: copied ? "checkmark" : "doc.on.doc")
                    .font(.footnote.weight(.medium))
                    .accessibilityHidden(true)
                Text(copied ? "Copied" : "Copy")
                    .font(.subheadline.weight(.medium))
            }
            .foregroundStyle(theme.ink)
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .frame(minHeight: 44)
            .background(Capsule(style: .continuous).fill(theme.softFill))
            .overlay(Capsule(style: .continuous).stroke(theme.softBorder, lineWidth: 1))
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(copied ? "Copied" : "Copy your answer"))
    }

    private func cardRemoveButton(action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text("Remove")
                .font(.subheadline.weight(.medium))
                .foregroundStyle(theme.muted)
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .frame(minHeight: 44)
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text("Remove saved answer"))
    }

    private var senderName: String? {
        if record.item.kind == AttentionKind.agentQuestion {
            return cleaned(record.item.agent?.name) ?? cleaned(record.item.botName)
        }
        return cleaned(record.item.botName)
    }

    private var cardSubtitle: String? {
        switch record.outcome.kind {
        case .sent(_, let delivery) where delivery == "pending":
            return "Sending"
        case .dismissed(let delivery) where delivery == "pending":
            return "Sending"
        case .alreadyAnswered(let winner, let answeredFrom, _, _):
            if (winner ?? []).isEmpty { return nil }
            return QuestionPlaceText.label(for: answeredFrom)
        case .unusedAnswer(_, let answeredFrom, _, _):
            return QuestionPlaceText.label(for: answeredFrom)
        case .notSent(_, let detail):
            return detail
        default:
            return nil
        }
    }

    private var draftPreviewText: String? {
        let source: [String]?
        switch record.outcome.kind {
        case .deliveryUnconfirmed(_, let sent, let draft, _, _):
            source = sent ?? draft
        case .alreadyAnswered(_, _, _, let draft),
             .closedElsewhere(_, let draft),
             .gone(let draft):
            source = draft
        case .unusedAnswer(_, _, let unused, _):
            source = unused
        case .sent, .dismissed, .notSent:
            source = nil
        }
        guard let source else { return nil }
        let parts = source
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private func cleaned(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
}
