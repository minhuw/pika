import SwiftUI

/// Panel 1 of `ios-design-v3-review.png`: opened from the Needs you list, showing a concise
/// summary card of the approval with `Deny` and `Review`.
struct ApprovalSummaryView: View {
    let model: ApprovalModel
    let isOffline: Bool
    let onBack: () -> Void
    let onReview: () -> Void

    @State private var viewID = UUID()
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.colorScheme) private var colorScheme
    private let theme = PikaTheme.current

    private var stacked: Bool {
        dynamicTypeSize >= .xxxLarge
    }

    var body: some View {
        let presentation = model.summaryPresentation()
        VStack(spacing: 0) {
            topBar(presentation: presentation)
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    summaryCard(presentation: presentation)
                }
                .padding(.horizontal, 16)
                .padding(.top, 12)
                .padding(.bottom, 24)
            }
        }
        .background(theme.paper.ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
        .onAppear {
            model.appear(token: viewID)
        }
        .onDisappear {
            model.disappear(token: viewID)
        }
    }

    private func topBar(presentation: ApprovalSummaryPresentation) -> some View {
        HStack(alignment: .center, spacing: 10) {
            CircleBackButton(action: onBack)

            botBadge(name: presentation.botName)

            VStack(alignment: .leading, spacing: 1) {
                Text(VisibleText.reveal(presentation.botName ?? "Bot"))
                    .font(.headline)
                    .foregroundStyle(theme.ink)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                Text(statusSubtitle)
                    .font(.footnote)
                    .foregroundStyle(statusSubtitleColor)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .accessibilityElement(children: .combine)

            Spacer(minLength: 8)
        }
        .padding(.horizontal, 16)
        .padding(.top, 4)
        .padding(.bottom, 8)
    }

    private var statusSubtitle: String {
        if let outcome = model.outcome {
            return outcome.headline()
        }
        return String(localized: "Waiting for you")
    }

    private var statusSubtitleColor: Color {
        if let outcome = model.outcome {
            return OutcomeVisual.make(for: outcome, theme: theme).headlineColor
        }
        return theme.amberText
    }

    private func botBadge(name: String?) -> some View {
        ZStack {
            Circle()
                .fill(theme.soft)
            Circle()
                .stroke(theme.hairline, lineWidth: 1)
            Image(systemName: "sparkles")
                .font(.footnote.weight(.medium))
                .dynamicTypeSize(.large ... .xxxLarge)
                .foregroundStyle(theme.amber)
        }
        .frame(width: 34, height: 34)
        .accessibilityHidden(true)
    }

    private func summaryCard(presentation: ApprovalSummaryPresentation) -> some View {
        VStack(alignment: .leading, spacing: 16) {
            if stacked {
                VStack(alignment: .leading, spacing: 6) {
                    Image(systemName: "exclamationmark.shield")
                        .font(.title3.weight(.medium))
                        .foregroundStyle(model.outcome?.isTerminal == true ? theme.subtle : theme.amber)
                        .accessibilityHidden(true)
                    VisibleTextView(presentation.title, style: .headline, color: theme.ink)
                        .accessibilityAddTraits(.isHeader)
                }
            } else {
                HStack(alignment: .top, spacing: 10) {
                    Image(systemName: "exclamationmark.shield")
                        .font(.title3.weight(.medium))
                        .foregroundStyle(model.outcome?.isTerminal == true ? theme.subtle : theme.amber)
                        .accessibilityHidden(true)
                    VisibleTextView(presentation.title, style: .headline, color: theme.ink)
                        .accessibilityAddTraits(.isHeader)
                }
            }

            if presentation.containsHiddenCharacters {
                hiddenCharacterNotice
            }

            VStack(alignment: .leading, spacing: 9) {
                ForEach(presentation.rows) { row in
                    summaryRow(row)
                }
            }

            if model.detailLoadState == .loading && model.detail == nil {
                HStack(spacing: 8) {
                    ProgressView()
                        .controlSize(.small)
                        .tint(theme.muted)
                    Text("Loading call details…")
                        .font(.footnote)
                        .foregroundStyle(theme.muted)
                }
            } else if case .failed(let offline) = model.detailLoadState, model.detail == nil {
                HStack(spacing: 10) {
                    Text(offline ? "Offline. Could not load call details." : "Could not load call details.")
                        .font(.footnote)
                        .foregroundStyle(theme.red)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 8)
                    Button {
                        Task { await model.reloadDetail() }
                    } label: {
                        Text("Try again")
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(theme.ink)
                            .padding(.horizontal, 12)
                            .frame(minHeight: 44)
                            .background(Capsule().fill(theme.softFill))
                            .overlay(Capsule().stroke(theme.softBorder, lineWidth: 1))
                            .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                }
            }

            if let outcome = model.outcome {
                ApprovalOutcomeBanner(
                    outcome: outcome,
                    isChecking: model.isCheckingAgain,
                    isOffline: isOffline
                ) {
                    Task { await model.checkAgain() }
                }
            }

            if model.showsDenyButton || model.outcome == nil {
                cardButtons
            }
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 18)
        .background(
            RoundedRectangle(cornerRadius: 20, style: .continuous)
                .fill(theme.raised)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 20, style: .continuous)
                .stroke(theme.hairline, lineWidth: 1)
        )
        .shadow(
            color: colorScheme == .light ? .black.opacity(0.05) : .clear,
            radius: 10,
            x: 0,
            y: 3
        )
    }

    @ViewBuilder
    private func summaryRow(_ row: SummaryRow) -> some View {
        let valueStyle: VisibleTextStyle = row.isMonospace ? .subheadlineMonospace : .subheadline
        let valueFont: Font = row.isMonospace ? .subheadline.monospaced() : .subheadline
        if stacked {
            VStack(alignment: .leading, spacing: 2) {
                Text(VisibleText.reveal(row.label))
                    .font(.subheadline)
                    .foregroundStyle(theme.muted)
                rowValue(row, style: valueStyle, font: valueFont)
            }
            .accessibilityElement(children: .combine)
        } else {
            HStack(alignment: .top, spacing: 12) {
                Text(VisibleText.reveal(row.label))
                    .font(.subheadline)
                    .foregroundStyle(theme.muted)
                    .frame(width: 92, alignment: .leading)
                rowValue(row, style: valueStyle, font: valueFont)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .accessibilityElement(children: .combine)
        }
    }

    @ViewBuilder
    private func rowValue(_ row: SummaryRow, style: VisibleTextStyle, font: Font) -> some View {
        if let amberSuffix = row.amberSuffix {
            Text(validUntilAttributed(dayTime: row.value, remaining: amberSuffix))
                .font(font)
                .fixedSize(horizontal: false, vertical: true)
        } else {
            VisibleTextView(row.value, style: style, color: theme.ink)
        }
    }

    private func validUntilAttributed(dayTime: String, remaining: String) -> AttributedString {
        var result = AttributedString(dayTime)
        result.foregroundColor = theme.ink
        var dot = AttributedString(" · ")
        dot.foregroundColor = theme.muted
        result += dot
        var tail = AttributedString(remaining)
        tail.foregroundColor = theme.amberText
        result += tail
        return result
    }

    @ViewBuilder
    private var cardButtons: some View {
        if stacked {
            VStack(spacing: 10) {
                reviewButton
                if model.showsDenyButton {
                    denyButton
                }
            }
            .padding(.top, 4)
        } else {
            HStack(spacing: 12) {
                if model.showsDenyButton {
                    denyButton
                }
                reviewButton
            }
            .padding(.top, 4)
        }
    }

    private var denyButton: some View {
        let enabled = model.canDeny(isOffline: isOffline)
        return Button {
            Task { await model.deny(isOffline: isOffline) }
        } label: {
            HStack(spacing: 8) {
                if model.submittingAction == .deny {
                    ProgressView()
                        .controlSize(.small)
                        .tint(theme.ink)
                    Text("Denying…")
                } else {
                    Text("Deny")
                }
            }
            .font(.body.weight(.medium))
            .foregroundStyle(enabled ? theme.ink : theme.subtle)
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, minHeight: 48)
            .background(Capsule(style: .continuous).fill(theme.softFill))
            .overlay(Capsule(style: .continuous).stroke(theme.softBorder, lineWidth: 1))
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .accessibilityLabel(Text(model.submittingAction == .deny ? "Denying…" : "Deny"))
    }

    private var reviewButton: some View {
        Button {
            onReview()
        } label: {
            Text("Review")
                .font(.body.weight(.semibold))
                .foregroundStyle(theme.onAccent)
                .padding(.horizontal, 16)
                .padding(.vertical, 10)
                .frame(maxWidth: .infinity, minHeight: 48)
                .background(Capsule(style: .continuous).fill(theme.accent))
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .disabled(model.isSubmitting)
        .accessibilityLabel(Text("Review"))
    }

    private var hiddenCharacterNotice: some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: "exclamationmark.triangle")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(theme.amber)
                .accessibilityHidden(true)
            Text("Contains hidden or direction-changing characters. They are shown as ⟨U+XXXX⟩.")
                .font(.footnote)
                .foregroundStyle(theme.amberText)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(theme.amberSoft)
        )
        .accessibilityElement(children: .combine)
    }
}

/// Circular 44×44 back button matching the Account button and iOS 27 drawings.
struct CircleBackButton: View {
    let action: () -> Void
    private let theme = PikaTheme.current

    var body: some View {
        Button(action: action) {
            Image(systemName: "chevron.left")
                .font(.body.weight(.semibold))
                .dynamicTypeSize(.large ... .xxxLarge)
                .foregroundStyle(theme.ink)
                .frame(width: 44, height: 44)
                .background(Circle().fill(theme.accountFill))
                .overlay(Circle().stroke(theme.accountBorder, lineWidth: 1))
                .shadow(color: .black.opacity(0.05), radius: 6, x: 0, y: 2)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text("Back"))
    }
}
