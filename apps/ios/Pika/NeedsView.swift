import SwiftUI

struct NeedsView: View {
    let model: NeedsModel
    @Environment(AppModel.self) private var app
    @State private var showAccount = false
    @ScaledMetric(relativeTo: .body) private var sheetHeight: CGFloat = 150
    private let theme = PikaTheme.current

    var body: some View {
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
        if model.items.isEmpty {
            GeometryReader { proxy in
                ScrollView {
                    Text("Nothing needs you")
                        .font(.body)
                        .foregroundStyle(theme.muted)
                        .frame(maxWidth: .infinity, minHeight: proxy.size.height, alignment: .center)
                }
                .refreshable {
                    await model.refresh()
                }
            }
        } else {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(model.items.enumerated()), id: \.element.itemId) { index, item in
                        if index > 0 {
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
                            disabled: model.isOffline
                        ) { option in
                            model.choose(option: option, for: item)
                        }
                    }
                }
                .padding(.bottom, 24)
            }
            .refreshable {
                await model.refresh()
            }
        }
    }
}
