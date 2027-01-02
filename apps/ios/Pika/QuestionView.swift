import SwiftUI
import UIKit

/// Question screen for `bot_question` and `agent_question` (`ios-design-v3-question.png`,
/// `bot-board-build.md` sections 7 & 11, and `ios-design-v3.md` section F).
///
/// Supports 1 to 3 questions with 0 to 4 options each, `SpeakButton` beside every answer field,
/// separate chosen-option and own-words drafts, hidden/bidi character disclosure, `Answer`, and
/// `Dismiss`.
struct QuestionView: View {
    let model: QuestionModel
    let nowMs: Int64
    let isOffline: Bool
    let onBack: () -> Void
    var onRemoveOutcome: (() -> Void)? = nil
    var scrollToBottomOnAppear: Bool = false
    var initialFocusedQuestionIndex: Int? = nil
    var initialScrollToQuestionIndex: Int? = nil

    @State private var viewID = UUID()
    @State private var focusedQuestionIndex: Int?
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    private let theme = PikaTheme.current

    private var stacked: Bool {
        dynamicTypeSize >= .xxxLarge
    }

    private var isSingleQuestion: Bool {
        model.questions.count <= 1
    }

    private var pinsSingleFieldToBottom: Bool {
        isSingleQuestion
            && model.showsEditableForm
            && !dynamicTypeSize.isAccessibilitySize
    }

    var body: some View {
        VStack(spacing: 0) {
            topBar

            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        contextHeader

                        if model.containsHiddenCharacters {
                            hiddenCharacterNotice
                        }

                        if isSingleQuestion {
                            Text(verbatim: VisibleText.reveal(singleQuestionEntry.question))
                                .font(.title2.bold())
                                .foregroundStyle(theme.ink)
                                .multilineTextAlignment(.leading)
                                .fixedSize(horizontal: false, vertical: true)
                                .accessibilityAddTraits(.isHeader)
                        } else if let title = cleaned(model.item.title),
                                  title != model.questions.first?.question {
                            Text(verbatim: VisibleText.reveal(title))
                                .font(.title2.bold())
                                .foregroundStyle(theme.ink)
                                .multilineTextAlignment(.leading)
                                .fixedSize(horizontal: false, vertical: true)
                                .accessibilityAddTraits(.isHeader)
                        }

                        if let outcome = model.outcome {
                            QuestionOutcomeBanner(
                                outcome: outcome,
                                questions: model.questions,
                                copyText: model.copyableDraftText,
                                isChecking: model.isCheckingAgain,
                                isOffline: isOffline,
                                onCheckAgain: {
                                    Task { await model.checkAgain() }
                                },
                                onRemove: outcome.keepsCardUntilRemoved ? onRemoveOutcome : nil
                            )
                        }

                        if let draftError = model.draftError {
                            inlineErrorNotice(draftError)
                        }

                        if model.showsEditableForm {
                            if isSingleQuestion {
                                singleQuestionScrollBody
                            } else {
                                multiQuestionScrollBody
                            }

                            if model.isOverByteLimit && !pinsSingleFieldToBottom {
                                inlineErrorNotice(String(localized: "Your answer is too long. Shorten it before sending."))
                            }

                            if dynamicTypeSize.isAccessibilitySize {
                                actionButtons
                                    .padding(.top, 4)
                            }
                        }
                    }
                    .padding(.horizontal, 20)
                    .padding(.top, 8)
                    .padding(.bottom, 20)
                }
                .defaultScrollAnchor(scrollToBottomOnAppear ? .bottom : .top)
                .task(id: initialScrollToQuestionIndex) {
                    if let target = initialScrollToQuestionIndex {
                        try? await Task.sleep(for: .milliseconds(150))
                        let anchor: UnitPoint = initialFocusedQuestionIndex == target ? .bottom : .top
                        let id = initialFocusedQuestionIndex == target
                            ? "question-field-\(target)"
                            : "question-\(target)"
                        proxy.scrollTo(id, anchor: anchor)
                    }
                }
                .onChange(of: focusedQuestionIndex) { _, target in
                    guard let target, !isSingleQuestion else { return }
                    Task {
                        try? await Task.sleep(for: .milliseconds(250))
                        withAnimation(.easeOut(duration: 0.2)) {
                            proxy.scrollTo("question-field-\(target)", anchor: .bottom)
                        }
                    }
                }
            }

            if model.showsEditableForm && !dynamicTypeSize.isAccessibilitySize {
                bottomDock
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

    // MARK: - Top bar

    private var topBar: some View {
        HStack(alignment: .center, spacing: 10) {
            CircleBackButton(action: onBack)

            senderBadge

            VStack(alignment: .leading, spacing: 1) {
                Text(verbatim: VisibleText.reveal(senderTitle))
                    .font(.headline)
                    .foregroundStyle(theme.ink)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                Text(verbatim: topSubtitle)
                    .font(.footnote)
                    .foregroundStyle(topSubtitleColor)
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

    private var senderBadge: some View {
        ZStack {
            Circle()
                .fill(theme.soft)
            Circle()
                .stroke(theme.hairline, lineWidth: 1)
            Image(systemName: model.item.kind == AttentionKind.agentQuestion ? "terminal" : "sparkles")
                .font(.footnote.weight(.medium))
                .dynamicTypeSize(.large ... .xxxLarge)
                .foregroundStyle(theme.amber)
        }
        .frame(width: 34, height: 34)
        .accessibilityHidden(true)
    }

    private var senderTitle: String {
        if model.item.kind == AttentionKind.agentQuestion {
            if let name = cleaned(model.item.agent?.name) {
                return name
            }
            return String(localized: "Question from agent")
        }
        return cleaned(model.item.botName) ?? String(localized: "Bot")
    }

    private var topSubtitle: String {
        if let outcome = model.outcome {
            if let sub = outcome.deliverySubtitle {
                return "\(outcome.headline) · \(sub)"
            }
            return outcome.headline
        }
        let age = TimeText.age(createdAtMs: model.item.createdAt, nowMs: nowMs)
        return String(localized: "Waiting for you · \(age)")
    }

    private var topSubtitleColor: Color {
        if let outcome = model.outcome {
            return QuestionOutcomeVisual.make(for: outcome, theme: theme).headlineColor
        }
        return theme.amberText
    }

    // MARK: - Context header (Board Item / Agent offline notice)

    @ViewBuilder
    private var contextHeader: some View {
        if let itemRef = model.item.item {
            let label: String = {
                if let title = cleaned(itemRef.title) {
                    return String(localized: "Item \(itemRef.no)") + " · " + VisibleText.reveal(title)
                }
                return String(localized: "Item \(itemRef.no)")
            }()
            HStack(spacing: 6) {
                Image(systemName: "square.text.square")
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(theme.muted)
                    .accessibilityHidden(true)
                Text(verbatim: label)
                    .font(.subheadline)
                    .foregroundStyle(theme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(
                RoundedRectangle(cornerRadius: stacked ? 14 : 20, style: .continuous)
                    .fill(theme.soft)
            )
            .accessibilityElement(children: .combine)
        }

        if model.item.kind == AttentionKind.agentQuestion {
            if let botName = cleaned(model.item.botName) {
                Text(verbatim: String(localized: "Via \(VisibleText.reveal(botName))"))
                    .font(.subheadline)
                    .foregroundStyle(theme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if model.item.agent?.online == false {
                HStack(alignment: .center, spacing: 8) {
                    Image(systemName: "wifi.slash")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(theme.amber)
                        .accessibilityHidden(true)
                    Text("Machine offline")
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(theme.amberText)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(theme.amberSoft)
                )
                .accessibilityElement(children: .combine)
            }
        }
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

    // MARK: - Single question layout

    private var singleQuestionEntry: QuestionEntry {
        model.questions.first ?? QuestionEntry(question: model.item.displayTitle, options: [])
    }

    @ViewBuilder
    private var singleQuestionScrollBody: some View {
        let entry = singleQuestionEntry
        if let body = cleaned(model.item.body), body != entry.question {
            VStack(alignment: .leading, spacing: 12) {
                ForEach(Array(paragraphs(from: body).enumerated()), id: \.offset) { _, paragraph in
                    Text(verbatim: VisibleText.reveal(paragraph))
                        .font(.body)
                        .foregroundStyle(theme.ink)
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }

        if !entry.options.isEmpty {
            optionsList(for: entry, questionIndex: 0)
        }

        if dynamicTypeSize.isAccessibilitySize {
            answerField(at: 0)
                .padding(.top, 4)
        }
    }

    // MARK: - Multi-question layout (2–3 questions)

    @ViewBuilder
    private var multiQuestionScrollBody: some View {
        if let body = cleaned(model.item.body) {
            VStack(alignment: .leading, spacing: 10) {
                ForEach(Array(paragraphs(from: body).enumerated()), id: \.offset) { _, paragraph in
                    Text(verbatim: VisibleText.reveal(paragraph))
                        .font(.body)
                        .foregroundStyle(theme.muted)
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }

        ForEach(Array(model.questions.enumerated()), id: \.offset) { index, entry in
            if index > 0 {
                Rectangle()
                    .fill(theme.hairline)
                    .frame(height: 1)
                    .padding(.vertical, 4)
            }
            VStack(alignment: .leading, spacing: 12) {
                Text(verbatim: "\(index + 1). \(VisibleText.reveal(entry.question))")
                    .font(.title3.bold())
                    .foregroundStyle(theme.ink)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityAddTraits(.isHeader)

                if !entry.options.isEmpty {
                    optionsList(for: entry, questionIndex: index)
                }

                answerField(at: index)
                    .id("question-field-\(index)")
            }
            .id("question-\(index)")
        }
    }

    // MARK: - Options & answer fields

    private func optionsList(for entry: QuestionEntry, questionIndex: Int) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(entry.options.enumerated()), id: \.offset) { optIndex, option in
                let isSelected = model.selectedOption(at: questionIndex) == option.label
                let isRecommended = optIndex == 0 && entry.options.count >= 2
                optionRow(
                    option: option,
                    isSelected: isSelected,
                    isRecommended: isRecommended
                ) {
                    model.selectOption(option.label, at: questionIndex)
                }
            }
        }
    }

    private func optionRow(
        option: QuestionOption,
        isSelected: Bool,
        isRecommended: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
                    .font(.body.weight(.medium))
                    .foregroundStyle(isSelected ? theme.accent : theme.subtle)
                    .padding(.top, 2)
                    .accessibilityHidden(true)

                VStack(alignment: .leading, spacing: 4) {
                    if stacked {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(verbatim: VisibleText.reveal(option.label))
                                .font(.body.weight(isSelected ? .semibold : .medium))
                                .foregroundStyle(theme.ink)
                                .multilineTextAlignment(.leading)
                                .fixedSize(horizontal: false, vertical: true)
                            if isRecommended {
                                recommendedTag
                            }
                        }
                    } else {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text(verbatim: VisibleText.reveal(option.label))
                                .font(.body.weight(isSelected ? .semibold : .medium))
                                .foregroundStyle(theme.ink)
                                .multilineTextAlignment(.leading)
                                .fixedSize(horizontal: false, vertical: true)
                            if isRecommended {
                                recommendedTag
                            }
                            Spacer(minLength: 0)
                        }
                    }

                    if let detail = cleaned(option.detail) {
                        Text(verbatim: VisibleText.reveal(detail))
                            .font(.subheadline)
                            .foregroundStyle(theme.muted)
                            .multilineTextAlignment(.leading)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .frame(minHeight: 44, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .fill(isSelected ? theme.raised : theme.soft)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .stroke(isSelected ? theme.accent : theme.hairline, lineWidth: isSelected ? 1.5 : 1)
            )
            .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .accessibilityLabel(Text(verbatim: optionAccessibilityLabel(option: option, isRecommended: isRecommended)))
    }

    private var recommendedTag: some View {
        Text("Recommended")
            .font(.caption.weight(.medium))
            .foregroundStyle(theme.muted)
            .padding(.horizontal, 8)
            .padding(.vertical, 2)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(theme.softFill)
            )
    }

    private func optionAccessibilityLabel(option: QuestionOption, isRecommended: Bool) -> String {
        var parts = [VisibleText.reveal(option.label)]
        if isRecommended {
            parts.append(String(localized: "Recommended"))
        }
        if let detail = cleaned(option.detail) {
            parts.append(VisibleText.reveal(detail))
        }
        return parts.joined(separator: ", ")
    }

    @ViewBuilder
    private func answerField(at index: Int) -> some View {
        let binding = ownTextBinding(at: index)
        let optionChosen = model.selectedOption(at: index) != nil
        if index < model.speechMachines.count {
            SpeechAnswerField(
                draft: binding,
                machine: model.speechMachines[index],
                placeholder: fieldPlaceholder(at: index),
                isDimmedByOption: optionChosen,
                focusOnAppear: initialFocusedQuestionIndex == index,
                onDidBeginEditing: {
                    focusedQuestionIndex = index
                    model.beginEditingField(at: index)
                },
                onWillStartListening: {
                    await model.stopOtherSpeechMachines(except: index)
                }
            )
        } else {
            TextField(fieldPlaceholder(at: index), text: binding, axis: .vertical)
                .font(.body)
                .foregroundStyle(theme.ink)
                .lineLimit(3...8)
                .padding(.horizontal, 14)
                .padding(.vertical, 12)
                .frame(minHeight: 84, alignment: .topLeading)
                .background(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .fill(theme.raised)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .stroke(optionChosen ? theme.hairline : theme.fieldBorder, lineWidth: 1)
                )
                .accessibilityLabel(Text("Answer"))
        }
    }

    private func fieldPlaceholder(at index: Int) -> String {
        if model.questions.count > 1 {
            return String(localized: "Answer \(index + 1)")
        }
        return String(localized: "Write your answer")
    }

    private func ownTextBinding(at index: Int) -> Binding<String> {
        Binding(
            get: { model.ownText(at: index) },
            set: { model.setOwnText($0, at: index) }
        )
    }

    // MARK: - Bottom dock & action buttons

    private var bottomDock: some View {
        VStack(alignment: .leading, spacing: 12) {
            if pinsSingleFieldToBottom {
                answerField(at: 0)
            }
            if model.isOverByteLimit {
                inlineErrorNotice(String(localized: "Your answer is too long. Shorten it before sending."))
            }
            actionButtons
        }
        .padding(.horizontal, 20)
        .padding(.top, 10)
        .padding(.bottom, 16)
        .background(theme.paper)
        .overlay(alignment: .top) {
            Rectangle()
                .fill(theme.hairline)
                .frame(height: 1)
        }
    }

    @ViewBuilder
    private var actionButtons: some View {
        if stacked {
            VStack(spacing: 10) {
                answerButton
                dismissButton
            }
        } else {
            HStack(spacing: 12) {
                dismissButton
                answerButton
            }
        }
    }

    private var dismissButton: some View {
        let enabled = model.canDismiss(isOffline: isOffline)
        return Button {
            Task { await model.dismiss(isOffline: isOffline) }
        } label: {
            HStack(spacing: 8) {
                if model.submittingAction == .dismiss {
                    ProgressView()
                        .controlSize(.small)
                        .tint(theme.ink)
                    Text("Dismissing…")
                } else {
                    Text("Dismiss")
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
        .accessibilityLabel(Text(model.submittingAction == .dismiss ? "Dismissing…" : "Dismiss"))
    }

    private var answerButton: some View {
        let enabled = model.canAnswer(isOffline: isOffline)
        return Button {
            Task { await model.answer(isOffline: isOffline) }
        } label: {
            HStack(spacing: 8) {
                if model.submittingAction == .answer {
                    ProgressView()
                        .controlSize(.small)
                        .tint(theme.onAccent)
                    Text("Sending…")
                } else {
                    Text("Answer")
                }
            }
            .font(.body.weight(.semibold))
            .foregroundStyle(enabled ? theme.onAccent : theme.subtle)
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, minHeight: 48)
            .background(Capsule(style: .continuous).fill(enabled ? theme.accent : theme.softFill))
            .overlay(
                Capsule(style: .continuous)
                    .stroke(enabled ? Color.clear : theme.softBorder, lineWidth: 1)
            )
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .accessibilityLabel(Text(model.submittingAction == .answer ? "Sending…" : "Answer"))
    }

    private func inlineErrorNotice(_ message: String) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: "exclamationmark.triangle")
                .font(.footnote.weight(.medium))
                .foregroundStyle(theme.redGlyph)
                .accessibilityHidden(true)
            Text(verbatim: VisibleText.reveal(message))
                .font(.subheadline)
                .foregroundStyle(theme.red)
                .fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .combine)
    }

    private func paragraphs(from raw: String) -> [String] {
        raw.components(separatedBy: "\n\n")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }

    private func cleaned(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
}
