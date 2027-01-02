import SwiftUI

#if DEBUG
/// Debug-only visual showcase for A5 (`SpeakButton` + `SpeechAnswerField` + `SpeechStatusStrip`)
/// across idle, listening, provisional words, downloading, permission refused, no model, failed,
/// and undo states before A3 lands.
struct SpeechDemoView: View {
    @State var draft: String
    let machine: SpeechMachine
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    private let theme = PikaTheme.current

    private var stacked: Bool {
        dynamicTypeSize >= .xxxLarge
    }

    init(machine: SpeechMachine) {
        self.machine = machine
        self._draft = State(initialValue: machine.draftText)
    }

    var body: some View {
        VStack(spacing: 0) {
            topBar
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text("预览环境的保留时间，要不要从 14 天改成 7 天？")
                        .font(.title2.bold())
                        .foregroundStyle(theme.ink)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityAddTraits(.isHeader)

                    Text("现在有 23 个预览环境，其中 16 个超过一周没有人访问。改成 7 天以后，过期的环境会在每晚清理时自动删除。")
                        .font(.body)
                        .foregroundStyle(theme.ink)
                        .fixedSize(horizontal: false, vertical: true)

                    Text("数据库快照再保留 30 天，需要时可以恢复。正在评审的三个 PR 不受影响，合并以后才开始计算时间。")
                        .font(.body)
                        .foregroundStyle(theme.ink)
                        .fixedSize(horizontal: false, vertical: true)

                    if dynamicTypeSize.isAccessibilitySize {
                        composerBlock
                            .padding(.top, 12)
                    }
                }
                .padding(.horizontal, 20)
                .padding(.top, 8)
                .padding(.bottom, 20)
            }
            .defaultScrollAnchor(dynamicTypeSize.isAccessibilitySize ? .bottom : .top)

            if !dynamicTypeSize.isAccessibilitySize {
                composerBlock
                    .padding(.horizontal, 20)
                    .padding(.top, 8)
                    .padding(.bottom, 16)
            }
        }
        .background(theme.paper.ignoresSafeArea())
    }

    private var topBar: some View {
        HStack(alignment: .center, spacing: 10) {
            CircleBackButton(action: {})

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

            VStack(alignment: .leading, spacing: 1) {
                Text("Ops Bot")
                    .font(.headline)
                    .foregroundStyle(theme.ink)
                Text("Waiting for you · 12 min")
                    .font(.footnote)
                    .foregroundStyle(theme.amberText)
            }
            Spacer(minLength: 8)
        }
        .padding(.horizontal, 16)
        .padding(.top, 4)
        .padding(.bottom, 8)
    }

    private var composerBlock: some View {
        VStack(alignment: .leading, spacing: 12) {
            SpeechAnswerField(draft: $draft, machine: machine)
        }
    }
}
#endif
