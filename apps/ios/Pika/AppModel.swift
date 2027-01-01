import AuthenticationServices
import Foundation
import SwiftUI
import UIKit

@MainActor
@Observable
final class SignInModel {
    var addressText: String = ""
    var isSigningIn: Bool = false
    var message: String?
    var messageIsError: Bool = false
}

@MainActor
@Observable
final class AppModel {
    enum Phase: Equatable {
        case launching
        case signIn
        case needs
    }

    var phase: Phase = .launching
    var signIn = SignInModel()
    var needs: NeedsModel?

    private let tokenStore: TokenStore
    private let draftStore: any DraftStoring
    private let defaults: UserDefaults
    private let authenticator: any WebAuthenticating
    private let sessionFactory: @Sendable (ServerAddress) -> URLSession
    private let clock: @Sendable () -> Date
    private let sessions = SessionTracker()
    private let activeAddressKey = "pika.ios.activeAddress"
    private var activeAddress: ServerAddress?
    private var activeToken: String?
    private let demo: DemoConfiguration?

    init() {
        let demo = DemoConfiguration.fromEnvironment(ProcessInfo.processInfo.environment)
        self.demo = demo
        self.tokenStore = TokenStore()
        self.defaults = .standard
        self.clock = { Date() }
        self.sessionFactory = { PikaHTTP.makeSession(base: $0) }
        self.authenticator = ASWebAuthenticator()
        if demo == nil {
            self.draftStore = FileDraftStore()
        } else if demo?.state == .failedDraft {
            self.draftStore = DemoFailingDraftStore()
        } else {
            self.draftStore = MemoryDraftStore()
        }
        if let demo {
            configureDemo(demo)
        } else {
            restoreSession()
        }
    }

    func scenePhaseChanged(_ phase: ScenePhase) {
        switch phase {
        case .active:
            needs?.foreground()
        case .inactive, .background:
            needs?.background()
        @unknown default:
            break
        }
    }

    func signIn() async {
        guard !signIn.isSigningIn else { return }
        let address: ServerAddress
        do {
            address = try ServerAddress.parse(signIn.addressText)
        } catch let error as ServerAddressError {
            signIn.message = Self.message(for: error)
            signIn.messageIsError = true
            return
        } catch {
            signIn.message = String(localized: "Enter a valid server address")
            signIn.messageIsError = true
            return
        }
        signIn.isSigningIn = true
        signIn.message = nil
        defer { signIn.isSigningIn = false }

        let flow = SignInFlow(base: address, session: sessionFactory(address))
        do {
            let token = try await flow.run(authenticator: authenticator)
            let storage = await SignInStorage.save(
                token: token,
                for: address,
                tokenStore: tokenStore,
                session: sessionFactory(address)
            )
            guard storage.saved else {
                let base = String(localized: "Could not save the sign-in on this iPhone")
                signIn.message = storage.removedFromServer
                    ? base
                    : "\(base). \(String(localized: "Remove this phone in Settings on the web"))"
                signIn.messageIsError = true
                return
            }
            defaults.set(address.baseString, forKey: activeAddressKey)
            enterNeeds(address: address, token: token)
        } catch let error as SignInError {
            signIn.message = Self.message(for: error)
            signIn.messageIsError = true
        } catch {
            signIn.message = String(localized: "Could not reach the server")
            signIn.messageIsError = true
        }
    }

    func signOut() async {
        guard let address = activeAddress else { return }
        needs?.retire()
        sessions.clear()
        if demo != nil {
            needs = nil
            activeAddress = nil
            activeToken = nil
            signIn = SignInModel()
            signIn.addressText = address.baseString
            phase = .signIn
            return
        }
        let token = activeToken ?? ""
        let result = await SignOutFlow.run(
            address: address,
            token: token,
            tokenStore: tokenStore,
            draftStore: draftStore,
            session: sessionFactory(address)
        )
        defaults.removeObject(forKey: activeAddressKey)
        activeAddress = nil
        activeToken = nil
        needs = nil
        signIn = SignInModel()
        signIn.addressText = address.baseString
        if !result.messages.isEmpty {
            signIn.message = result.messages.joined(separator: "\n")
            signIn.messageIsError = result.hasLocalFailure
        }
        phase = .signIn
    }

    private func restoreSession() {
        switch SessionRestore.restore(
            rawAddress: defaults.string(forKey: activeAddressKey),
            tokenStore: tokenStore
        ) {
        case .none:
            phase = .signIn
        case .signedIn(let address, let token):
            enterNeeds(address: address, token: token)
        case .storageError(let address):
            signIn = SignInModel()
            signIn.addressText = address.baseString
            signIn.message = String(localized: "Could not read the saved sign-in from this iPhone")
            signIn.messageIsError = true
            phase = .signIn
        }
    }

    private func enterNeeds(address: ServerAddress, token: String) {
        let sessionID = sessions.start()
        let api = PikaAPI(base: address, token: token, session: sessionFactory(address))
        let loader = InboxLoader(fetch: { [api] request in
            try await api.fetchAttentionPage(request)
        })
        let model = NeedsModel(
            address: address,
            sessionID: sessionID,
            loader: loader,
            draftStore: draftStore,
            clock: clock,
            onUnauthorized: { [weak self] id in
                self?.signedOutByServer(address: address, sessionID: id)
            }
        )
        activeAddress = address
        activeToken = token
        needs = model
        phase = .needs
        model.foreground()
    }

    private func signedOutByServer(address: ServerAddress, sessionID: UUID) {
        guard sessions.isCurrent(sessionID), let current = needs, current.sessionID == sessionID else { return }
        current.retire()
        sessions.handleUnauthorized(sessionID: sessionID, address: address, tokenStore: tokenStore)
        defaults.removeObject(forKey: activeAddressKey)
        activeAddress = nil
        activeToken = nil
        needs = nil
        signIn = SignInModel()
        signIn.addressText = address.baseString
        signIn.message = String(localized: "Signed out by the server")
        signIn.messageIsError = false
        phase = .signIn
    }

    private static func message(for error: ServerAddressError) -> String {
        switch error {
        case .empty: return String(localized: "Enter a server address")
        case .notHTTPS: return String(localized: "The server address must use https")
        case .invalid: return String(localized: "Enter a valid server address")
        }
    }

    private static func message(for error: SignInError) -> String {
        switch error {
        case .denied: return String(localized: "Access denied")
        case .cancelled: return String(localized: "Sign-in was cancelled")
        case .invalidToken: return String(localized: "The server returned an invalid token")
        case .offline, .transport:
            return String(localized: "Could not confirm sign-in. Check Connected apps in Settings on the web before trying again.")
        default: return String(localized: "Sign-in failed")
        }
    }

    private func configureDemo(_ demo: DemoConfiguration) {
        let address = try! ServerAddress.parse("https://pika.example.com")
        switch demo.state {
        case .signin:
            phase = .signIn
            signIn.addressText = address.baseString
        case .signingin:
            phase = .signIn
            signIn.addressText = address.baseString
            signIn.isSigningIn = true
        case .failedSave:
            phase = .signIn
            signIn.addressText = address.baseString
            signIn.message = String(localized: "Could not save the sign-in on this iPhone")
            signIn.messageIsError = true
        case .list, .empty, .failed, .offline, .account, .emptyOffline, .questionBody, .failedDraft:
            let items: [AttentionItem]
            switch demo.state {
            case .empty, .failed, .emptyOffline:
                items = []
            case .questionBody:
                items = DemoConfiguration.loadQuestionBodyItems(fixturePath: demo.fixturePath)
            default:
                items = DemoConfiguration.loadFixtureItems(path: demo.fixturePath)
            }
            let fixedNowMs = demoNowMs(items: items)
            let updatedAt = Date(timeIntervalSince1970: Double(fixedNowMs) / 1000)
            let bannerDate = Calendar.current.date(
                bySettingHour: 14,
                minute: 2,
                second: 0,
                of: Date()
            ) ?? updatedAt
            if demo.state == .list || demo.state == .account || demo.state == .offline {
                let memoryDrafts = draftStore as? MemoryDraftStore
                if let question = items.first(where: { $0.kind == AttentionKind.botQuestion && !$0.options.isEmpty }) {
                    try? memoryDrafts?.save(
                        "两种都要，中文在前，英文折叠在后面",
                        for: address,
                        itemId: question.itemId
                    )
                }
            }
            let model = NeedsModel(
                address: address,
                loader: nil,
                draftStore: draftStore,
                fixedNowMs: fixedNowMs
            )
            switch demo.state {
            case .list, .account:
                model.seedDemo(
                    items: items,
                    loadState: .loaded,
                    updatedAt: updatedAt,
                    openAccountOnAppear: demo.state == .account
                )
            case .empty:
                model.seedDemo(items: [], loadState: .loaded, updatedAt: updatedAt)
            case .emptyOffline:
                model.seedDemo(
                    items: [],
                    loadState: .loaded,
                    banner: .offline(updatedAt: bannerDate),
                    updatedAt: bannerDate
                )
            case .offline:
                model.seedDemo(
                    items: items,
                    loadState: .loaded,
                    banner: .offline(updatedAt: bannerDate),
                    updatedAt: updatedAt
                )
            case .failed:
                model.seedDemo(items: [], loadState: .firstFailed)
            case .questionBody:
                model.seedDemo(items: items, loadState: .loaded, updatedAt: updatedAt)
            case .failedDraft:
                model.seedDemo(items: items, loadState: .loaded, updatedAt: updatedAt)
                if let question = items.first(where: { $0.kind == AttentionKind.botQuestion }) {
                    model.choose(option: "English", for: question)
                }
            default:
                break
            }
            activeAddress = address
            activeToken = "demo"
            needs = model
            phase = .needs
        }
    }

    private func demoNowMs(items: [AttentionItem]) -> Int64 {
        let newest = items.map(\.createdAt).max() ?? 1_767_364_320_000
        return newest + 6 * 60_000
    }
}

struct DemoConfiguration: Sendable {
    enum State: String, Sendable {
        case list
        case empty
        case failed
        case offline
        case signin
        case signingin
        case account
        case emptyOffline = "empty-offline"
        case questionBody = "question-body"
        case failedSave = "failed-save"
        case failedDraft = "failed-draft"
    }

    let state: State
    let fixturePath: String?

    static func fromEnvironment(_ environment: [String: String]) -> DemoConfiguration? {
        #if DEBUG
        guard let raw = environment["PIKA_IOS_DEMO"],
              let state = State(rawValue: raw)
        else { return nil }
        return DemoConfiguration(state: state, fixturePath: environment["PIKA_IOS_FIXTURE_PATH"])
        #else
        return nil
        #endif
    }

    static func loadFixtureItems(path: String?) -> [AttentionItem] {
        guard let path, let data = FileManager.default.contents(atPath: path) else { return [] }
        return (try? JSONDecoder().decode(AttentionListResponse.self, from: data))?.items ?? []
    }

    static func loadQuestionBodyItems(fixturePath: String?) -> [AttentionItem] {
        if let fixturePath {
            let url = URL(fileURLWithPath: fixturePath)
                .deletingLastPathComponent()
                .appendingPathComponent("item-question.json")
            if let data = FileManager.default.contents(atPath: url.path),
               let envelope = try? JSONDecoder().decode(DemoItemEnvelope.self, from: data) {
                return [envelope.item]
            }
        }
        return [
            AttentionItem(
                itemId: "att-question-body",
                kind: AttentionKind.botQuestion,
                source: "conv",
                attentionSeq: 1,
                convId: "cc_demo",
                title: "Which inbox should I clean?",
                body: "Two inboxes match your rule.",
                createdAt: 1_767_000_000_000,
                expiresAt: 1_767_003_600_000,
                botName: "Mail Bot"
            )
        ]
    }
}

private struct DemoItemEnvelope: Decodable {
    let item: AttentionItem
}

private struct DemoDraftSaveError: Error {}

/// Demo only: reads drafts, but refuses new saves so the failure notice can be pictured.
final class DemoFailingDraftStore: DraftStoring, @unchecked Sendable {
    private let memory = MemoryDraftStore()

    func drafts(for address: ServerAddress) throws -> [String: String] {
        try memory.drafts(for: address)
    }

    func save(_ text: String, for address: ServerAddress, itemId: String) throws {
        throw DemoDraftSaveError()
    }

    func delete(for address: ServerAddress, itemId: String) throws {
        try memory.delete(for: address, itemId: itemId)
    }

    func deleteAll(for address: ServerAddress) throws {
        try memory.deleteAll(for: address)
    }
}

@MainActor
final class ASWebAuthenticator: NSObject, WebAuthenticating, ASWebAuthenticationPresentationContextProviding {
    private var session: ASWebAuthenticationSession?

    func authenticate(url: URL, callbackScheme: String) async throws -> URL {
        try await withCheckedThrowingContinuation { continuation in
            let authSession = WebAuthSessionPolicy.makeSession(
                url: url,
                callbackScheme: callbackScheme
            ) { callbackURL, error in
                if let error = error as? ASWebAuthenticationSessionError,
                   error.code == .canceledLogin {
                    continuation.resume(throwing: SignInError.cancelled)
                    return
                }
                if let callbackURL {
                    continuation.resume(returning: callbackURL)
                } else {
                    continuation.resume(throwing: SignInError.authorizationFailed("no_callback"))
                }
            }
            authSession.presentationContextProvider = self
            self.session = authSession
            if !authSession.start() {
                continuation.resume(throwing: SignInError.cancelled)
            }
        }
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        for scene in scenes {
            if let keyWindow = scene.windows.first(where: \.isKeyWindow) {
                return keyWindow
            }
        }
        let windows = scenes.flatMap(\.windows)
        if let window = windows.first {
            return window
        }
        if let scene = scenes.first {
            return UIWindow(windowScene: scene)
        }
        return UIWindow(frame: UIScreen.main.bounds)
    }
}
