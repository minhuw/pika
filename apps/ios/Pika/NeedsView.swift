import SwiftUI

enum NeedsRoute: Hashable {
    case approvalSummary(itemId: String)
    case approvalReview(itemId: String)
    case question(itemId: String)
}

struct NeedsView: View {
    let model: NeedsModel

    @Environment(AppModel.self) private var app
    @State private var showAccount = false
    @State private var path: [NeedsRoute]
    @ScaledMetric(relativeTo: .body) private var sheetHeight: CGFloat = 150
    private let theme = PikaTheme.current

    init(model: NeedsModel, initialRoutes: [NeedsRoute] = []) {
        self.model = model
        self._path = State(initialValue: initialRoutes)
    }

    var body: some View {
        NavigationStack(path: $path) {
            ZStack(alignment: .top) {
                theme.paper.ignoresSafeArea()
                if model.isFullScreenState {
                    centeredContent
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .ignoresSafeArea()
                    header
                } else {
                    VStack(spacing: 0) {
                        header
                        if let banner = model.banner {
                            bannerView(banner)
                        }
                        if let draftError = model.draftError {
                            draftErrorView(draftError)
                        }
                        listView
                    }
                }
            }
            .toolbar(.hidden, for: .navigationBar)
            .navigationDestination(for: NeedsRoute.self) { route in
                destinationView(for: route)
            }
        }
        .task {
            if model.openAccountOnAppear {
                showAccount = true
            }
            model.foreground()
        }
        .onDisappear {
            model.background()
        }
        .sheet(isPresented: $showAccount) {
            AccountSheetView(address: model.address.baseString) {
                Task { await app.signOut() }
            }
            .presentationDetents([.height(sheetHeight)])
            .presentationDragIndicator(.visible)
            .presentationCornerRadius(20)
            .presentationBackground(theme.sheet)
        }
    }

    @ViewBuilder
    private func destinationView(for route: NeedsRoute) -> some View {
        switch route {
        case .approvalSummary(let itemId):
            if let approval = model.approvalModel(forID: itemId) {
                ApprovalSummaryView(
                    model: approval,
                    isOffline: model.isOffline,
                    onBack: { popRoute() },
                    onReview: { path.append(.approvalReview(itemId: itemId)) }
                )
            } else {
                missingApprovalView
            }
        case .approvalReview(let itemId):
            if let approval = model.approvalModel(forID: itemId) {
                ApprovalReviewView(
                    model: approval,
                    isOffline: model.isOffline,
                    onBack: { popRoute() },
                    initialShowDetails: app.demoReviewShowDetails,
                    initialExpandLongArgs: app.demoReviewExpandLongArgs,
                    scrollToBottomOnAppear: app.demoReviewScrollToBottom
                )
            } else {
                missingApprovalView
            }
        case .question(let itemId):
            if let question = model.questionModel(forID: itemId) {
                QuestionView(
                    model: question,
                    nowMs: model.nowMs,
                    isOffline: model.isOffline,
                    onBack: { popRoute() },
                    onRemoveOutcome: {
                        model.removeQuestionOutcome(itemId: itemId)
                        popRoute()
                    },
                    scrollToBottomOnAppear: app.demoReviewScrollToBottom,
                    initialFocusedQuestionIndex: app.demoQuestionFocusIndex,
                    initialScrollToQuestionIndex: app.demoQuestionScrollIndex
                )
            } else {
                missingApprovalView
            }
        }
    }

    private var missingApprovalView: some View {
        VStack(spacing: 0) {
            HStack {
                CircleBackButton(action: { popRoute() })
                Spacer()
            }
            .padding(.horizontal, 16)
            .padding(.top, 4)
            .padding(.bottom, 8)
            Spacer()
            Text("This item is gone")
                .font(.body)
                .foregroundStyle(theme.muted)
            Spacer()
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(theme.paper.ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
    }

    private func popRoute() {
        if !path.isEmpty {
            path.removeLast()
        }
    }

    private var header: some View {
        HStack(alignment: .center) {
            Text("Needs you")
                .font(.largeTitle.bold())
                .foregroundStyle(theme.ink)
                .accessibilityAddTraits(.isHeader)
            Spacer(minLength: 12)
            Button {
                showAccount = true
            } label: {
                Image(systemName: "person")
                    .font(.title3)
                    .dynamicTypeSize(.large ... .xxxLarge)
                    .foregroundStyle(theme.ink)
                    .frame(width: 44, height: 44)
                    .background(Circle().fill(theme.accountFill))
                    .overlay(Circle().stroke(theme.accountBorder, lineWidth: 1))
                    .shadow(color: .black.opacity(0.05), radius: 6, x: 0, y: 2)
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text("Account"))
        }
        .padding(.leading, 20)
        .padding(.trailing, 17)
        .padding(.top, 0)
        .padding(.bottom, 4)
    }

    @ViewBuilder
    private var centeredContent: some View {
        switch model.loadState {
        case .firstLoading:
            ProgressView()
                .tint(theme.muted)
        case .firstFailed:
            VStack(spacing: 14) {
                Image(systemName: "exclamationmark.triangle")
                    .font(.title.weight(.medium))
                    .foregroundStyle(theme.redGlyph)
                    .accessibilityHidden(true)
                Text("Could not load the list")
                    .font(.body)
                    .foregroundStyle(theme.red)
                    .multilineTextAlignment(.center)
                Button {
                    Task { await model.refresh() }
                } label: {
                    Text("Try again")
                        .font(.body)
                        .foregroundStyle(theme.ink)
                        .padding(.horizontal, 20)
                        .padding(.vertical, 10)
                        .frame(minHeight: 44)
                        .background(Capsule().fill(theme.softFill))
                        .overlay(Capsule().stroke(theme.softBorder, lineWidth: 1))
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 24)
        case .loaded:
            EmptyView()
        }
    }

    private func bannerView(_ banner: NeedsBanner) -> some View {
        let text: String
        let symbol: String
        switch banner {
        case .offline(let date):
            text = String(localized: "Offline. Updated at \(TimeText.updatedAt(date))")
            symbol = "wifi.slash"
        case .refreshFailed(let date):
            text = String(localized: "Could not refresh. Updated at \(TimeText.updatedAt(date))")
            symbol = "exclamationmark.circle"
        }
        return HStack(spacing: 8) {
            Image(systemName: symbol)
                .font(.footnote.weight(.medium))
                .accessibilityHidden(true)
            Text(text)
                .font(.subheadline)
                .fixedSize(horizontal: false, vertical: true)
        }
        .foregroundStyle(theme.muted)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 20)
        .padding(.top, 4)
        .padding(.bottom, 8)
        .accessibilityElement(children: .combine)
    }

    private func draftErrorView(_ text: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "exclamationmark.triangle")
                .font(.footnote.weight(.medium))
                .accessibilityHidden(true)
            Text(text)
                .font(.subheadline)
                .fixedSize(horizontal: false, vertical: true)
        }
        .foregroundStyle(theme.red)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 20)
        .padding(.top, 4)
        .padding(.bottom, 8)
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder
    private var listView: some View {
        let entries = model.displayEntries
        if entries.isEmpty {
            GeometryReader { proxy in
                ScrollView {
                    Text("Nothing needs you")
                        .font(.body)
                        .foregroundStyle(theme.muted)
                        .frame(maxWidth: .infinity, minHeight: proxy.size.height, alignment: .center)
                }
                .refreshable {
                    await model.pullToRefresh()
                }
            }
        } else {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(entries.enumerated()), id: \.element.id) { index, entry in
                        switch entry {
                        case .open(let item):
                            if index > 0, case .open = entries[index - 1] {
                                Rectangle()
                                    .fill(theme.line)
                                    .frame(height: 1)
                                    .padding(.leading, 58)
                                    .padding(.trailing, 20)
                            }
                            NeedsRowView(
                                item: item,
                                nowMs: model.nowMs,
                                draft: model.drafts[item.itemId],
                                disabled: model.isOffline,
                                onChoose: { option in
                                    model.choose(option: option, for: item)
                                    path.append(.question(itemId: item.itemId))
                                },
                                onOpen: openAction(for: item)
                            )
                        case .outcome(let record):
                            NeedsOutcomeCardView(
                                record: record,
                                isChecking: model.checkingOutcomeIDs.contains(record.item.itemId),
                                isOffline: model.isOffline,
                                onCheckAgain: {
                                    Task { await model.checkAgain(itemId: record.item.itemId) }
                                },
                                onOpen: record.item.kind == AttentionKind.hostApproval && !record.outcome.isTerminal
                                    ? { path.append(.approvalReview(itemId: record.item.itemId)) }
                                    : nil
                            )
                        case .questionOutcome(let record):
                            NeedsQuestionOutcomeCardView(
                                record: record,
                                isChecking: model.checkingOutcomeIDs.contains(record.item.itemId),
                                isOffline: model.isOffline,
                                onCheckAgain: {
                                    Task { await model.checkAgain(itemId: record.item.itemId) }
                                },
                                onOpen: (!record.outcome.isTerminal || record.outcome.ownDraft != nil)
                                    ? { path.append(.question(itemId: record.item.itemId)) }
                                    : nil,
                                onRemove: record.outcome.keepsCardUntilRemoved
                                    ? { model.removeQuestionOutcome(itemId: record.item.itemId) }
                                    : nil
                            )
                        }
                    }
                }
                .padding(.top, firstEntryIsCard(entries) ? 6 : 0)
                .padding(.bottom, 24)
            }
            .refreshable {
                await model.pullToRefresh()
            }
        }
    }

    private func openAction(for item: AttentionItem) -> (() -> Void)? {
        if item.kind == AttentionKind.hostApproval {
            return { path.append(.approvalSummary(itemId: item.itemId)) }
        }
        if item.isQuestion {
            return { path.append(.question(itemId: item.itemId)) }
        }
        return nil
    }

    private func firstEntryIsCard(_ entries: [NeedsDisplayEntry]) -> Bool {
        guard let first = entries.first else { return false }
        switch first {
        case .outcome, .questionOutcome: return true
        case .open: return false
        }
    }
}
