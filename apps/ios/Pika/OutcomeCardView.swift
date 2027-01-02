import SwiftUI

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
            Text(VisibleText.reveal(record.item.displayTitle))
                .font(.headline)
                .foregroundStyle(theme.ink)
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)

            if let bot {
                Text(VisibleText.reveal(bot))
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
                Text(headline)
                    .font(.subheadline)
                    .foregroundStyle(visual.headlineColor)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.top, 2)

            if let detail = record.outcome.detail, !detail.isEmpty {
                Text(VisibleText.reveal(detail))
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
