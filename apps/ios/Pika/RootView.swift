import SwiftUI

struct RootView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.scenePhase) private var scenePhase
    private let theme = PikaTheme.current

    var body: some View {
        ZStack {
            theme.paper.ignoresSafeArea()
            switch app.phase {
            case .launching:
                EmptyView()
            case .signIn:
                SignInView(model: app.signIn)
            case .needs:
                if let needs = app.needs {
                    NeedsView(model: needs, initialRoutes: app.initialNeedsRoutes)
                }
            case .speechDemo:
                #if DEBUG
                if let machine = app.speechDemoMachine {
                    SpeechDemoView(machine: machine)
                }
                #endif
            }
            if showsPrivacyCover {
                PrivacyCoverView()
            }
        }
        .onChange(of: scenePhase) { _, phase in
            app.scenePhaseChanged(phase)
        }
    }

    private var showsPrivacyCover: Bool {
        PrivacyCoverPolicy.shouldCover(
            isActive: scenePhase == .active,
            isBackground: scenePhase == .background,
            isAuthenticatingOwner: app.needs?.isAuthenticatingOwner ?? false
        )
    }
}

/// Hides the list and any call content while the app is in the app switcher.
struct PrivacyCoverView: View {
    private let theme = PikaTheme.current

    var body: some View {
        theme.paper
            .ignoresSafeArea()
            .accessibilityHidden(true)
    }
}
