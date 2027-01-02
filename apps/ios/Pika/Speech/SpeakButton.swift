import SwiftUI
import UIKit

/// Round 44 pt microphone button placed at the lower-right edge of an answer field (`Voice input` + `A5`).
///
/// Takes a binding to the draft so A3 only has to place it. Speech only fills the draft; it never sends.
struct SpeakButton: View {
    @Binding var draft: String
    let machine: SpeechMachine
    var insertionOffsetUTF16: Int? = nil
    var onDismissKeyboard: () -> Void = {}
    var onWillStartListening: (@MainActor () async -> Void)? = nil

    private let theme = PikaTheme.current

    var body: some View {
        Group {
            if machine.isVisible {
                Button {
                    let willStart = machine.state == .ready || machine.state == .failed || isNoPermission
                    if willStart {
                        UIApplication.shared.sendAction(
                            #selector(UIResponder.resignFirstResponder),
                            to: nil,
                            from: nil,
                            for: nil
                        )
                        onDismissKeyboard()
                    }
                    Task {
                        if willStart, let onWillStartListening {
                            await onWillStartListening()
                        }
                        await machine.tapButton(insertionOffsetUTF16: insertionOffsetUTF16)
                    }
                } label: {
                    buttonFace
                        .frame(width: 44, height: 44)
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .allowsHitTesting(machine.state != .finishing && !isDownloading)
                .accessibilityLabel(Text(LocalizedStringKey(machine.buttonAccessibilityLabel)))
                .onAppear {
                    if !machine.isFieldLockedForSpeech && draft != machine.draftText {
                        machine.userEditedDraft(draft)
                    }
                }
                .onChange(of: machine.draftText) { _, newValue in
                    if draft != newValue {
                        draft = newValue
                    }
                }
                .onChange(of: draft) { _, newValue in
                    if !machine.isFieldLockedForSpeech && newValue != machine.draftText {
                        machine.userEditedDraft(newValue)
                    }
                }
            }
        }
    }

    private var isNoPermission: Bool {
        if case .noPermission = machine.state { return true }
        return false
    }

    private var isDownloading: Bool {
        if case .downloading = machine.state { return true }
        return false
    }

    @ViewBuilder
    private var buttonFace: some View {
        switch machine.state {
        case .listening:
            ZStack {
                Circle()
                    .fill(theme.blueGlyph)
                Image(systemName: "stop.fill")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(theme.onBlue)
                    .accessibilityHidden(true)
            }
        case .finishing:
            ZStack {
                Circle()
                    .fill(theme.blueGlyph)
                ProgressView()
                    .controlSize(.small)
                    .dynamicTypeSize(.large ... .xxxLarge)
                    .tint(theme.onBlue)
                    .accessibilityHidden(true)
            }
        case .downloading:
            ZStack {
                Circle()
                    .fill(theme.softFill)
                Circle()
                    .stroke(theme.softBorder, lineWidth: 1)
                ProgressView()
                    .controlSize(.small)
                    .dynamicTypeSize(.large ... .xxxLarge)
                    .tint(theme.muted)
                    .accessibilityHidden(true)
            }
        case .ready, .noPermission, .needsDownload, .downloadFailed, .failed:
            ZStack {
                Circle()
                    .fill(theme.softFill)
                Circle()
                    .stroke(theme.softBorder, lineWidth: 1)
                Image(systemName: "mic")
                    .font(.title3.weight(.regular))
                    .dynamicTypeSize(.large ... .xxxLarge)
                    .foregroundStyle(theme.ink)
                    .accessibilityHidden(true)
            }
        }
    }
}

/// The single line below the answer field: `中文` / `English` while listening (when both exist),
/// or the status text + action button (`Open Settings`, `Download`, `Cancel`, `Try again`, `Undo`).
struct SpeechStatusStrip: View {
    let machine: SpeechMachine
    var insertionOffsetUTF16: Int? = nil
    var onDismissKeyboard: () -> Void = {}
    var onWillStartListening: (@MainActor () async -> Void)? = nil

    @Environment(\.openURL) private var openURL
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    private let theme = PikaTheme.current

    private var stacked: Bool {
        dynamicTypeSize >= .xxxLarge
    }

    var body: some View {
        if machine.showsLanguagePicker {
            languagePicker
        } else if let line = machine.statusLine {
            statusRow(line)
        }
    }

    private var languagePicker: some View {
        let layout = stacked
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
            : AnyLayout(HStackLayout(spacing: 4))
        return layout {
            ForEach(SpeechLanguage.allCases, id: \.self) { language in
                let selected = machine.selectedLanguage == language
                Button {
                    Task { await machine.switchLanguage(to: language) }
                } label: {
                    Text(language.shortLabel)
                        .font(.subheadline.weight(selected ? .medium : .regular))
                        .foregroundStyle(selected ? theme.ink : theme.muted)
                        .padding(.horizontal, 16)
                        .padding(.vertical, 8)
                        .frame(maxWidth: stacked ? .infinity : nil, minHeight: 44)
                        .background(
                            Capsule(style: .continuous)
                                .fill(selected ? theme.raised : Color.clear)
                        )
                        .overlay(
                            Capsule(style: .continuous)
                                .stroke(selected ? theme.fieldBorder : Color.clear, lineWidth: 1)
                        )
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .disabled(machine.state == .finishing)
                .accessibilityAddTraits(selected ? .isSelected : [])
                .accessibilityLabel(Text(language.shortLabel))
            }
        }
        .padding(3)
        .background(
            RoundedRectangle(cornerRadius: stacked ? 18 : 26, style: .continuous)
                .fill(theme.soft)
        )
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func statusRow(_ line: SpeechMachine.StatusLine) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if let progress = line.progress {
                GeometryReader { proxy in
                    ZStack(alignment: .leading) {
                        Capsule()
                            .fill(theme.softFill)
                        Capsule()
                            .fill(theme.blueGlyph)
                            .frame(width: max(4, proxy.size.width * progress))
                    }
                }
                .frame(height: 4)
                .accessibilityHidden(true)
            }

            if line.message.isEmpty {
                actionButton(line)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else if stacked {
                VStack(alignment: .leading, spacing: 10) {
                    statusMessageText
                        .font(.subheadline)
                        .foregroundStyle(theme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                    actionButton(line)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                HStack(alignment: .center, spacing: 8) {
                    statusMessageText
                        .font(.subheadline)
                        .foregroundStyle(theme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 4)
                    actionButton(line)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private var statusMessageText: some View {
        switch machine.state {
        case .noPermission(.microphone):
            Text("Microphone access is off")
        case .noPermission(.speechRecognition):
            Text("Speech recognition is off")
        case .needsDownload(.chinese):
            Text("Chinese speech is not downloaded")
        case .needsDownload(.english):
            Text("English speech is not downloaded")
        case .downloading(.chinese, let progress):
            let pct = Int((max(0, min(1, progress)) * 100).rounded())
            Text("Downloading Chinese speech, \(pct)%")
        case .downloading(.english, let progress):
            let pct = Int((max(0, min(1, progress)) * 100).rounded())
            Text("Downloading English speech, \(pct)%")
        case .downloadFailed(_, true):
            Text("Offline. Could not download")
        case .downloadFailed(_, false):
            Text("Could not download")
        case .failed:
            Text("Could not hear you")
        case .ready, .listening, .finishing:
            EmptyView()
        }
    }

    private func actionButton(_ line: SpeechMachine.StatusLine) -> some View {
        Button {
            switch line.action {
            case .openSettings:
                if let url = URL(string: UIApplication.openSettingsURLString) {
                    openURL(url)
                }
            case .retryListening:
                UIApplication.shared.sendAction(
                    #selector(UIResponder.resignFirstResponder),
                    to: nil,
                    from: nil,
                    for: nil
                )
                onDismissKeyboard()
                Task {
                    if let onWillStartListening {
                        await onWillStartListening()
                    }
                    await machine.performStatusAction(line.action, insertionOffsetUTF16: insertionOffsetUTF16)
                }
            default:
                Task { await machine.performStatusAction(line.action, insertionOffsetUTF16: insertionOffsetUTF16) }
            }
        } label: {
            Text(LocalizedStringKey(line.actionTitle))
                .font(.subheadline.weight(.medium))
                .foregroundStyle(theme.ink)
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .frame(minHeight: 44)
                .background(Capsule(style: .continuous).fill(theme.softFill))
                .overlay(Capsule(style: .continuous).stroke(theme.softBorder, lineWidth: 1))
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(LocalizedStringKey(line.actionTitle)))
    }
}

/// Complete answer field + lower-right `SpeakButton` + single status/language line beneath it.
/// Uses the native `UITextView` (no custom `inputView`, so iOS keyboard dictation stays intact),
/// locks keyboard input while listening, renders provisional words muted with a dotted underline,
/// and stops listening gracefully when tapped.
struct SpeechAnswerField: View {
    @Binding var draft: String
    let machine: SpeechMachine
    var placeholder: String = String(localized: "Write your answer")
    var isDimmedByOption: Bool = false
    var focusOnAppear: Bool = false
    var onDidBeginEditing: (() -> Void)? = nil
    var onWillStartListening: (@MainActor () async -> Void)? = nil

    @State private var isFocused = false
    @State private var insertionOffsetUTF16: Int?
    @State private var dismissToken = 0
    @State private var pendingFocus = false

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.scenePhase) private var scenePhase
    private let theme = PikaTheme.current

    private var fieldMaxHeight: CGFloat {
        dynamicTypeSize.isAccessibilitySize ? 320 : 200
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .bottom, spacing: 10) {
                fieldBox
                SpeakButton(
                    draft: $draft,
                    machine: machine,
                    insertionOffsetUTF16: isFocused ? insertionOffsetUTF16 : nil,
                    onDismissKeyboard: {
                        dismissToken += 1
                    },
                    onWillStartListening: onWillStartListening
                )
            }

            SpeechStatusStrip(
                machine: machine,
                insertionOffsetUTF16: isFocused ? insertionOffsetUTF16 : nil,
                onDismissKeyboard: {
                    dismissToken += 1
                },
                onWillStartListening: onWillStartListening
            )
        }
        .task(id: ObjectIdentifier(machine)) {
            await machine.loadAvailability()
            if focusOnAppear && !machine.isFieldLockedForSpeech {
                pendingFocus = true
            }
        }
        .onDisappear {
            Task { await machine.stopForLeaveOrBackground() }
        }
        .onChange(of: scenePhase) { _, newPhase in
            switch newPhase {
            case .background:
                Task { await machine.stopForLeaveOrBackground() }
            case .inactive:
                if !machine.isRequestingPermission {
                    Task { await machine.stopForLeaveOrBackground() }
                }
            case .active:
                break
            @unknown default:
                break
            }
        }
        .onChange(of: machine.keyboardDismissCount) { _, _ in
            dismissToken += 1
        }
        .onChange(of: machine.openKeyboardCount) { _, _ in
            pendingFocus = true
        }
        .onChange(of: machine.isFieldLockedForSpeech) { _, locked in
            if locked {
                pendingFocus = false
            }
        }
    }

    private var fieldBox: some View {
        ZStack(alignment: .topLeading) {
            if machine.isFieldLockedForSpeech {
                listeningTextOverlay
            } else {
                ZStack(alignment: .topLeading) {
                    if draft.isEmpty {
                        Text(placeholder)
                            .font(.body)
                            .foregroundStyle(theme.faint)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 12)
                            .allowsHitTesting(false)
                    }
                    DraftUITextView(
                        text: $draft,
                        isFocused: $isFocused,
                        insertionOffsetUTF16: $insertionOffsetUTF16,
                        pendingFocus: $pendingFocus,
                        dismissToken: dismissToken,
                        dynamicTypeSize: dynamicTypeSize,
                        onDidBeginEditing: onDidBeginEditing
                    )
                    .accessibilityLabel(Text("Answer"))
                }
            }
        }
        .frame(maxWidth: .infinity, minHeight: 84, alignment: .topLeading)
        .background(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .fill(theme.raised)
        )
        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(isDimmedByOption ? theme.hairline : theme.fieldBorder, lineWidth: 1)
        )
    }

    private var listeningTextOverlay: some View {
        CappedScrollLayout(minHeight: 84, maxHeight: fieldMaxHeight) {
            listeningTextContent
                .hidden()
                .accessibilityHidden(true)
            ScrollView {
                Button {
                    Task { await machine.tapField() }
                } label: {
                    listeningTextContent
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text("Answer, listening. Tap to stop and edit."))
            }
            .defaultScrollAnchor(.bottom)
            .scrollBounceBehavior(.basedOnSize)
        }
    }

    private var listeningTextContent: some View {
        Group {
            if machine.displayedSegments.isEmpty {
                Color.clear
                    .frame(maxWidth: .infinity, minHeight: 60, maxHeight: 60)
            } else {
                Text(provisionalAttributedString(from: machine.displayedSegments))
                    .font(.body)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .frame(maxWidth: .infinity, minHeight: 60, alignment: .topLeading)
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
    }

    private func provisionalAttributedString(from segments: [SpokenDraftSegment]) -> AttributedString {
        var result = AttributedString()
        for segment in segments {
            var part = AttributedString(segment.text)
            switch segment.kind {
            case .existing, .finalSpoken:
                part.foregroundColor = theme.ink
            case .provisional:
                part.foregroundColor = theme.muted
                part.underlineStyle = Text.LineStyle(pattern: .dot, color: theme.muted)
            }
            result += part
        }
        return result
    }
}

/// Thin `UITextView` wrapper keeping the standard system keyboard and dictation key untouched
/// (never sets `inputView`) while reporting exact cursor / end-of-selection UTF-16 offset.
private struct DraftUITextView: UIViewRepresentable {
    @Binding var text: String
    @Binding var isFocused: Bool
    @Binding var insertionOffsetUTF16: Int?
    @Binding var pendingFocus: Bool
    let dismissToken: Int
    let dynamicTypeSize: DynamicTypeSize
    var onDidBeginEditing: (() -> Void)? = nil

    func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.backgroundColor = .clear
        view.font = UIFont.preferredFont(forTextStyle: .body)
        view.adjustsFontForContentSizeCategory = true
        view.textColor = UIColor { traits in
            traits.userInterfaceStyle == .dark
                ? UIColor(red: 0xEE / 255.0, green: 0xEE / 255.0, blue: 0xEA / 255.0, alpha: 1)
                : UIColor(red: 0x18 / 255.0, green: 0x18 / 255.0, blue: 0x16 / 255.0, alpha: 1)
        }
        view.textContainerInset = UIEdgeInsets(top: 12, left: 10, bottom: 12, right: 10)
        view.isScrollEnabled = false
        view.keyboardDismissMode = .interactive
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        view.delegate = context.coordinator
        view.text = text
        return view
    }

    func updateUIView(_ uiView: UITextView, context: Context) {
        context.coordinator.parent = self
        if uiView.text != text {
            uiView.text = text
            uiView.invalidateIntrinsicContentSize()
        }
        if context.coordinator.lastDismissToken != dismissToken {
            context.coordinator.lastDismissToken = dismissToken
            if uiView.isFirstResponder {
                uiView.resignFirstResponder()
            }
        }
        if pendingFocus {
            let coordinator = context.coordinator
            Task { @MainActor in
                guard coordinator.parent.pendingFocus else { return }
                coordinator.parent.pendingFocus = false
                if uiView.window != nil && !uiView.isFirstResponder {
                    uiView.becomeFirstResponder()
                }
            }
        }
    }

    func sizeThatFits(
        _ proposal: ProposedViewSize,
        uiView: UITextView,
        context: Context
    ) -> CGSize? {
        if let w = proposal.width, w <= 0 {
            return CGSize(width: 0, height: 84)
        }
        let width = proposal.width.flatMap { $0.isFinite && $0 > 0 ? $0 : nil } ?? 280
        let fitting = uiView.sizeThatFits(
            CGSize(width: width, height: .greatestFiniteMagnitude)
        )
        let minHeight: CGFloat = 84
        let maxHeight: CGFloat = dynamicTypeSize.isAccessibilitySize ? 320 : 200
        let desired = ceil(fitting.height)
        uiView.isScrollEnabled = desired > maxHeight
        return CGSize(width: width, height: min(max(desired, minHeight), maxHeight))
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: DraftUITextView
        var lastDismissToken: Int

        init(parent: DraftUITextView) {
            self.parent = parent
            self.lastDismissToken = parent.dismissToken
        }

        func textViewDidBeginEditing(_ textView: UITextView) {
            parent.isFocused = true
            updateSelection(textView)
            parent.onDidBeginEditing?()
        }

        func textViewDidEndEditing(_ textView: UITextView) {
            parent.isFocused = false
            parent.insertionOffsetUTF16 = nil
        }

        func textViewDidChange(_ textView: UITextView) {
            parent.text = textView.text ?? ""
            updateSelection(textView)
            textView.invalidateIntrinsicContentSize()
        }

        func textViewDidChangeSelection(_ textView: UITextView) {
            guard textView.isFirstResponder else { return }
            updateSelection(textView)
        }

        private func updateSelection(_ textView: UITextView) {
            let range = textView.selectedRange
            guard range.location != NSNotFound else {
                parent.insertionOffsetUTF16 = nil
                return
            }
            // Spoken words go after any selection, never replacing it.
            parent.insertionOffsetUTF16 = range.location + range.length
        }
    }
}

/// Sizes a scroll box to its content height clamped to `minHeight...maxHeight`, matching
/// `DraftUITextView` so short listening drafts stay compact and long dictations scroll cleanly.
private struct CappedScrollLayout: Layout {
    let minHeight: CGFloat
    let maxHeight: CGFloat

    func sizeThatFits(
        proposal: ProposedViewSize,
        subviews: Subviews,
        cache: inout ()
    ) -> CGSize {
        let width = proposal.width.flatMap { $0.isFinite && $0 > 0 ? $0 : nil } ?? 280
        guard let measurer = subviews.first else {
            return CGSize(width: width, height: minHeight)
        }
        let ideal = measurer.sizeThatFits(ProposedViewSize(width: width, height: nil))
        let clamped = min(max(ceil(ideal.height), minHeight), maxHeight)
        return CGSize(width: width, height: clamped)
    }

    func placeSubviews(
        in bounds: CGRect,
        proposal: ProposedViewSize,
        subviews: Subviews,
        cache: inout ()
    ) {
        if let measurer = subviews.first {
            measurer.place(
                at: bounds.origin,
                anchor: .topLeading,
                proposal: ProposedViewSize(width: 0, height: 0)
            )
        }
        if subviews.count > 1 {
            subviews[1].place(
                at: bounds.origin,
                anchor: .topLeading,
                proposal: ProposedViewSize(width: bounds.width, height: bounds.height)
            )
        }
    }
}
