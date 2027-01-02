import SwiftUI

/// Panels 2 and 3 of `ios-design-v3-review.png`: full review of the call (Bot, server and address,
/// tool, trigger, valid until, every argument by name, and `target` under `Details`) with
/// Face ID-guarded `Approve` (only when `phoneApprove.allowed`) or `Approve this on a computer`.
struct ApprovalReviewView: View {
    let model: ApprovalModel
    let isOffline: Bool
    let onBack: () -> Void
    let initialExpandLongArgs: Bool
    let scrollToBottomOnAppear: Bool

    @State private var viewID = UUID()
    @State private var showDetails: Bool
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    private let theme = PikaTheme.current

    init(
        model: ApprovalModel,
        isOffline: Bool,
        onBack: @escaping () -> Void,
        initialShowDetails: Bool = false,
        initialExpandLongArgs: Bool = false,
        scrollToBottomOnAppear: Bool = false
    ) {
        self.model = model
        self.isOffline = isOffline
        self.onBack = onBack
        self._showDetails = State(initialValue: initialShowDetails)
        self.initialExpandLongArgs = initialExpandLongArgs
        self.scrollToBottomOnAppear = scrollToBottomOnAppear
    }

    private var stacked: Bool {
        dynamicTypeSize >= .xxxLarge
    }

    var body: some View {
        let presentation = model.reviewPresentation()
        VStack(spacing: 0) {
            topBar
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    VisibleTextView(presentation.title, style: .title2Bold, color: theme.ink)
                        .accessibilityAddTraits(.isHeader)
                        .padding(.top, 4)
                        .padding(.bottom, 16)

                    if presentation.containsHiddenCharacters {
                        hiddenCharacterBanner
                            .padding(.bottom, 16)
                    }

                    if let outcome = model.outcome {
                        ApprovalOutcomeBanner(
                            outcome: outcome,
                            isChecking: model.isCheckingAgain,
                            isOffline: isOffline
                        ) {
                            Task { await model.checkAgain() }
                        }
                        .padding(.bottom, 16)
                    }

                    metadataSection(presentation: presentation)
                        .padding(.bottom, 18)

                    Rectangle()
                        .fill(theme.hairline)
                        .frame(height: 1)
                        .padding(.bottom, 18)

                    argumentsSection(presentation: presentation)
                        .padding(.bottom, 20)

                    detailsSection(presentation: presentation)
                        .padding(.bottom, 24)

                    if showsBottomBar && dynamicTypeSize.isAccessibilitySize {
                        bottomBarContent(presentation: presentation)
                            .padding(.top, 4)
                            .padding(.bottom, 24)
                    }
                }
                .padding(.horizontal, 20)
            }
            .defaultScrollAnchor(scrollToBottomOnAppear ? .bottom : .top)

            if showsBottomBar && !dynamicTypeSize.isAccessibilitySize {
                bottomBar(presentation: presentation)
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

    private var showsBottomBar: Bool {
        model.showsApproveButton || model.showsDenyButton
    }

    private var topBar: some View {
        HStack {
            CircleBackButton(action: onBack)
            Spacer()
        }
        .padding(.horizontal, 16)
        .padding(.top, 4)
        .padding(.bottom, 8)
    }

    private var hiddenCharacterBanner: some View {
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

    private func metadataSection(presentation: ApprovalReviewPresentation) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            if let botName = presentation.botName {
                metaRow(label: "Bot") {
                    VisibleTextView(botName, style: .subheadline, color: theme.ink)
                }
            }

            if presentation.serverName != nil || presentation.serverAddress != .notApplicable {
                metaRow(label: "Server") {
                    VStack(alignment: .leading, spacing: 2) {
                        if let serverName = presentation.serverName {
                            VisibleTextView(serverName, style: .subheadlineMonospace, color: theme.ink)
                        }
                        switch presentation.serverAddress {
                        case .recorded(let url, let hasQuery):
                            VisibleTextView(url, style: .footnoteMonospace, color: theme.muted)
                            if hasQuery {
                                Text("Includes URL query parameters")
                                    .font(.caption)
                                    .foregroundStyle(theme.subtle)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        case .notRecorded:
                            Text("Address not recorded")
                                .font(.footnote)
                                .foregroundStyle(theme.muted)
                                .fixedSize(horizontal: false, vertical: true)
                        case .notApplicable:
                            EmptyView()
                        }
                    }
                }
            }

            if let tool = presentation.displayToolName {
                metaRow(label: "Tool") {
                    VisibleTextView(tool, style: .subheadlineMonospace, color: theme.ink)
                }
            }

            if let trigger = presentation.trigger {
                metaRow(label: "Trigger") {
                    VisibleTextView(trigger, style: .subheadline, color: theme.ink)
                }
            }

            if let validUntil = presentation.validUntilText {
                metaRow(label: "Valid until") {
                    Text(validUntilAttributed(dayTime: validUntil, remaining: presentation.validUntilAmberSuffix))
                        .font(.subheadline)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }

    @ViewBuilder
    private func metaRow<Content: View>(label: String, @ViewBuilder content: () -> Content) -> some View {
        if stacked {
            VStack(alignment: .leading, spacing: 2) {
                Text(LocalizedStringKey(label))
                    .font(.subheadline)
                    .foregroundStyle(theme.muted)
                content()
            }
            .accessibilityElement(children: .combine)
        } else {
            HStack(alignment: .top, spacing: 12) {
                Text(LocalizedStringKey(label))
                    .font(.subheadline)
                    .foregroundStyle(theme.muted)
                    .frame(width: 96, alignment: .leading)
                content()
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .accessibilityElement(children: .combine)
        }
    }

    private func validUntilAttributed(dayTime: String, remaining: String?) -> AttributedString {
        var result = AttributedString(dayTime)
        result.foregroundColor = theme.ink
        if let remaining {
            var dot = AttributedString(" · ")
            dot.foregroundColor = theme.muted
            result += dot
            var tail = AttributedString(remaining)
            tail.foregroundColor = theme.amberText
            result += tail
        }
        return result
    }

    @ViewBuilder
    private func argumentsSection(presentation: ApprovalReviewPresentation) -> some View {
        if model.detailLoadState == .loading && model.detail == nil {
            HStack(spacing: 10) {
                ProgressView()
                    .tint(theme.muted)
                Text("Loading call details…")
                    .font(.subheadline)
                    .foregroundStyle(theme.muted)
            }
            .padding(.vertical, 8)
        } else if case .failed(let offline) = model.detailLoadState, model.detail == nil {
            VStack(alignment: .leading, spacing: 10) {
                Text(offline ? "Offline. Could not load call details." : "Could not load call details.")
                    .font(.subheadline)
                    .foregroundStyle(theme.red)
                    .fixedSize(horizontal: false, vertical: true)
                Button {
                    Task { await model.reloadDetail() }
                } label: {
                    Text("Try again")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(theme.ink)
                        .padding(.horizontal, 16)
                        .frame(minHeight: 44)
                        .background(Capsule().fill(theme.softFill))
                        .overlay(Capsule().stroke(theme.softBorder, lineWidth: 1))
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
            }
        } else {
            switch presentation.arguments {
            case .loaded(let fields):
                if fields.isEmpty {
                    Text("No arguments")
                        .font(.subheadline)
                        .foregroundStyle(theme.muted)
                } else {
                    VStack(alignment: .leading, spacing: 12) {
                        ForEach(fields) { field in
                            argumentRow(field)
                        }
                    }
                }
            case .tooLarge(let argsBytes):
                noticeBlock(
                    symbol: "doc.badge.ellipsis",
                    text: String(localized: "This call is too large to review on iPhone (\(TimeText.byteCount(argsBytes))).")
                )
            case .unreadable(let rawValue):
                VStack(alignment: .leading, spacing: 10) {
                    noticeBlock(
                        symbol: "exclamationmark.triangle",
                        text: String(localized: "This call's arguments could not be read as an object.")
                    )
                    if let rawValue, !rawValue.isEmpty {
                        let rawField = ReviewField(
                            name: "args",
                            value: rawValue,
                            isMultiline: true,
                            isMonospace: true
                        )
                        ExpandableVisibleTextView(
                            field: rawField,
                            initiallyExpanded: initialExpandLongArgs
                        )
                    }
                }
            case .closedCall:
                Text("Arguments are no longer shown for a closed call.")
                    .font(.subheadline)
                    .foregroundStyle(theme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            case .unavailable:
                VStack(alignment: .leading, spacing: 10) {
                    noticeBlock(
                        symbol: "exclamationmark.circle",
                        text: String(localized: "Call details could not be read from the server.")
                    )
                    if !model.isDemo {
                        Button {
                            Task { await model.reloadDetail() }
                        } label: {
                            Text("Try again")
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(theme.ink)
                                .padding(.horizontal, 16)
                                .frame(minHeight: 44)
                                .background(Capsule().fill(theme.softFill))
                                .overlay(Capsule().stroke(theme.softBorder, lineWidth: 1))
                                .contentShape(Capsule())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func argumentRow(_ field: ReviewField) -> some View {
        let valueStyle: VisibleTextStyle = field.isMonospace ? .subheadlineMonospace : .subheadline
        if field.isMultiline || stacked {
            VStack(alignment: .leading, spacing: 6) {
                VisibleTextView(field.name, style: .subheadline, color: theme.muted)
                ExpandableVisibleTextView(
                    field: field,
                    style: valueStyle,
                    initiallyExpanded: initialExpandLongArgs
                )
            }
            .padding(.top, 2)
        } else {
            HStack(alignment: .top, spacing: 12) {
                VisibleTextView(field.name, style: .subheadline, color: theme.muted)
                    .frame(width: 96, alignment: .leading)
                ExpandableVisibleTextView(
                    field: field,
                    style: valueStyle,
                    initiallyExpanded: initialExpandLongArgs
                )
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    private func detailsSection(presentation: ApprovalReviewPresentation) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Rectangle()
                .fill(theme.hairline)
                .frame(height: 1)

            Button {
                showDetails.toggle()
            } label: {
                HStack(spacing: 8) {
                    Text("Details")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(theme.muted)
                    Spacer()
                    Image(systemName: showDetails ? "chevron.up" : "chevron.down")
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(theme.subtle)
                        .accessibilityHidden(true)
                }
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(showDetails ? "Hide details" : "Show details"))

            if showDetails {
                VStack(alignment: .leading, spacing: 10) {
                    if let rawTool = presentation.rawToolName,
                       !presentation.targetFields.contains(where: { $0.name == "toolName" }) {
                        detailEntry(name: "toolName", value: rawTool, isMonospace: true)
                    }
                    if let argsBytes = presentation.argsBytes {
                        detailEntry(name: "argsBytes", value: TimeText.byteCount(argsBytes), isMonospace: true)
                    }
                    if presentation.targetFields.isEmpty {
                        Text("No policy target recorded.")
                            .font(.footnote)
                            .foregroundStyle(theme.muted)
                    } else {
                        ForEach(presentation.targetFields) { field in
                            argumentRow(field)
                        }
                    }
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(theme.soft)
                )
            }
        }
    }

    private func detailEntry(name: String, value: String, isMonospace: Bool) -> some View {
        let field = ReviewField(name: name, value: value, isMultiline: false, isMonospace: isMonospace)
        return argumentRow(field)
    }

    private func noticeBlock(symbol: String, text: String) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: symbol)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(theme.muted)
                .accessibilityHidden(true)
            Text(text)
                .font(.subheadline)
                .foregroundStyle(theme.muted)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(theme.soft)
        )
        .accessibilityElement(children: .combine)
    }

    // MARK: - Sticky bottom bar

    private func bottomBar(presentation: ApprovalReviewPresentation) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Rectangle()
                .fill(theme.hairline)
                .frame(height: 1)

            bottomBarContent(presentation: presentation)
                .padding(.horizontal, 20)
                .padding(.top, 2)
                .padding(.bottom, 12)
        }
        .background(theme.paper)
    }

    private func bottomBarContent(presentation: ApprovalReviewPresentation) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            if let authError = model.authError {
                Text(authError)
                    .font(.footnote)
                    .foregroundStyle(theme.red)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if model.showsApproveButton {
                if !model.authAvailability.isAvailable {
                    Text("Set a passcode on this iPhone to approve calls")
                        .font(.footnote)
                        .foregroundStyle(theme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                approveAndDenyButtons
            } else if model.showsApproveOnComputerNotice {
                if let reason = presentation.refusalReason,
                   !reasonAlreadyShownInBody(presentation: presentation) {
                    Text(reason)
                        .font(.footnote)
                        .foregroundStyle(theme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                denyAndComputerNotice
            } else if model.showsDenyButton {
                denyButton
            }
        }
    }

    @ViewBuilder
    private var approveAndDenyButtons: some View {
        if stacked {
            VStack(spacing: 10) {
                approveButton
                if model.showsDenyButton {
                    denyButton
                }
            }
        } else {
            HStack(spacing: 12) {
                if model.showsDenyButton {
                    denyButton
                }
                approveButton
            }
        }
    }

    @ViewBuilder
    private var denyAndComputerNotice: some View {
        if stacked {
            VStack(alignment: .leading, spacing: 10) {
                if model.showsDenyButton {
                    denyButton
                }
                computerNotice
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        } else {
            HStack(spacing: 12) {
                if model.showsDenyButton {
                    denyButton
                }
                computerNotice
                    .frame(maxWidth: .infinity, alignment: .center)
            }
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

    private var approveButton: some View {
        let enabled = model.canApprove(isOffline: isOffline)
        return Button {
            Task { await model.approve(isOffline: isOffline) }
        } label: {
            HStack(spacing: 8) {
                if model.submittingAction == .approve {
                    ProgressView()
                        .controlSize(.small)
                        .tint(theme.onAccent)
                    Text("Approving…")
                } else {
                    Image(systemName: approveSymbol)
                        .font(.body.weight(.medium))
                        .accessibilityHidden(true)
                    Text("Approve")
                }
            }
            .font(.body.weight(.semibold))
            .foregroundStyle(enabled ? theme.onAccent : theme.subtle)
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, minHeight: 48)
            .background(Capsule(style: .continuous).fill(enabled ? theme.accent : theme.soft))
            .overlay(
                Capsule(style: .continuous)
                    .stroke(enabled ? Color.clear : theme.hairline, lineWidth: 1)
            )
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .accessibilityLabel(Text(approveAccessibilityLabel))
    }

    private func reasonAlreadyShownInBody(presentation: ApprovalReviewPresentation) -> Bool {
        switch presentation.arguments {
        case .tooLarge:
            return presentation.phoneApprove.code == "call_too_large"
        case .unreadable:
            return presentation.phoneApprove.code == "call_not_readable"
        case .unavailable:
            return presentation.phoneApprove.code == "approval_check_unavailable"
        case .loaded, .closedCall:
            return false
        }
    }

    private var approveSymbol: String {
        switch model.authAvailability.biometry {
        case .faceID: return "faceid"
        case .touchID: return "touchid"
        case .opticID: return "opticid"
        case .passcodeOnly, .none: return "lock"
        }
    }

    private var approveAccessibilityLabel: String {
        if model.submittingAction == .approve { return String(localized: "Approving…") }
        if !model.authAvailability.isAvailable {
            return String(localized: "Approve, disabled because no passcode is set")
        }
        return String(localized: "Approve")
    }

    private var computerNotice: some View {
        HStack(spacing: 6) {
            Image(systemName: "laptopcomputer")
                .font(.footnote.weight(.medium))
                .accessibilityHidden(true)
            Text("Approve this on a computer")
                .font(.footnote)
                .multilineTextAlignment(stacked ? .leading : .center)
                .fixedSize(horizontal: false, vertical: true)
        }
        .foregroundStyle(theme.muted)
        .padding(.horizontal, 6)
        .padding(.vertical, 8)
        .accessibilityElement(children: .combine)
    }
}
