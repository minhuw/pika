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
        case speechDemo
    }

    var phase: Phase = .launching
    var signIn = SignInModel()
    var needs: NeedsModel?
    var speechDemoMachine: SpeechMachine?
    var initialNeedsRoutes: [NeedsRoute] = []
    var demoReviewShowDetails: Bool = false
    var demoReviewExpandLongArgs: Bool = false
    var demoReviewScrollToBottom: Bool = false
    var demoQuestionFocusIndex: Int? = nil
    var demoQuestionScrollIndex: Int? = nil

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
    private var isNeedsBackgrounded = false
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
            if isNeedsBackgrounded {
                isNeedsBackgrounded = false
                needs?.foreground()
            }
        case .inactive:
            if !(needs?.isAuthenticatingOwner ?? false)
                && !(needs?.isRequestingSpeechPermission ?? false) {
                isNeedsBackgrounded = true
                needs?.background()
            }
        case .background:
            isNeedsBackgrounded = true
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
        initialNeedsRoutes = []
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
            detailFetch: { [api] id in try await api.fetchAttentionItem(id: id) },
            approveCall: { [api] id in try await api.approveApproval(id: id) },
            denyCall: { [api] id in try await api.denyApproval(id: id) },
            answerCall: { [api] id, answers in try await api.answerQuestion(id: id, answers: answers) },
            dismissCall: { [api] id in try await api.dismissQuestion(id: id) },
            speechSourceFactory: { LiveSpeechSource() },
            ownerAuth: DeviceOwnerAuthenticator(),
            clock: clock,
            onUnauthorized: { [weak self] id in
                self?.signedOutByServer(address: address, sessionID: id)
            }
        )
        activeAddress = address
        activeToken = token
        initialNeedsRoutes = []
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
        initialNeedsRoutes = []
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
        case .approvalSummary, .approvalReviewAllowed, .approvalReviewFixture,
             .approvalReviewRefused, .approvalReviewHidden, .approvalReviewTooLarge,
             .approvalReviewNoPasscode, .approvalReviewOutcome, .approvalReviewLongHash,
             .approvalReviewShowAll:
            configureApprovalDemo(demo, address: address)
        case .outcomes:
            configureOutcomesDemo(address: address)
        case .questionOne, .questionThree, .questionThreeKeyboardSecond, .questionThreeListeningSecond,
             .questionOptionKeepsWords, .questionHiddenLabel, .questionSending,
             .questionAnsweredElsewhere, .questionPausedBot,
             .questionUnconfirmed, .questionUnconfirmedList, .questionAgent, .questionAgentOffline:
            configureQuestionDemo(demo, address: address)
        case .speechIdle, .speechListening, .speechListeningLong, .speechProvisional, .speechFinishing,
             .speechDownloading, .speechDownloadFailed, .speechPermissionRefused, .speechNoModel,
             .speechFailed, .speechUndo:
            configureSpeechDemo(demo.state)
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
                if let question = items.first(where: { $0.isQuestion && !$0.firstQuestionOptionLabels.isEmpty }) {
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
                ownerAuth: DemoOwnerAuthenticator(availability: .available(biometry: .faceID)),
                fixedNowMs: fixedNowMs
            )
            let prDetail = DemoFixtures.pullRequestAllowedDetail(nowMs: fixedNowMs)
            switch demo.state {
            case .list, .account:
                model.seedDemo(
                    items: items,
                    loadState: .loaded,
                    updatedAt: updatedAt,
                    openAccountOnAppear: demo.state == .account,
                    details: [prDetail.item.itemId: prDetail]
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
            initialNeedsRoutes = []
            needs = model
            phase = .needs
        }
    }

    private func configureApprovalDemo(_ demo: DemoConfiguration, address: ServerAddress) {
        let nowMs: Int64
        let detail: AttentionItemDetailResponse
        let route: NeedsRoute
        let ownerAuth: any OwnerAuthenticating
        var outcomes: [String: NeedsOutcomeRecord] = [:]

        switch demo.state {
        case .approvalSummary:
            nowMs = DemoFixtures.localTimeMs(hour: 14, minute: 32)
            detail = DemoFixtures.pullRequestAllowedDetail(nowMs: nowMs)
            route = .approvalSummary(itemId: detail.item.itemId)
            ownerAuth = DemoOwnerAuthenticator(availability: .available(biometry: .faceID))
        case .approvalReviewAllowed:
            nowMs = DemoFixtures.localTimeMs(hour: 14, minute: 32)
            detail = DemoFixtures.pullRequestAllowedDetail(nowMs: nowMs)
            route = .approvalReview(itemId: detail.item.itemId)
            ownerAuth = DemoOwnerAuthenticator(availability: .available(biometry: .faceID))
        case .approvalReviewFixture:
            detail = DemoFixtures.openFixtureDetail(fixturePath: demo.fixturePath)
            nowMs = (detail.call?.createdAt ?? detail.item.createdAt) + 30 * 60_000
            route = .approvalReview(itemId: detail.item.itemId)
            ownerAuth = DemoOwnerAuthenticator(availability: .available(biometry: .faceID))
        case .approvalReviewRefused:
            nowMs = DemoFixtures.localTimeMs(hour: 9, minute: 41)
            detail = DemoFixtures.linearRefusedDetail(nowMs: nowMs)
            route = .approvalReview(itemId: detail.item.itemId)
            ownerAuth = DemoOwnerAuthenticator(availability: .available(biometry: .faceID))
        case .approvalReviewHidden:
            nowMs = DemoFixtures.localTimeMs(hour: 14, minute: 32)
            detail = DemoFixtures.hiddenCharactersDetail(nowMs: nowMs)
            route = .approvalReview(itemId: detail.item.itemId)
            ownerAuth = DemoOwnerAuthenticator(availability: .available(biometry: .faceID))
        case .approvalReviewTooLarge:
            detail = DemoFixtures.tooLargeDetail(
                fixturePath: demo.fixturePath,
                nowMs: DemoFixtures.localTimeMs(hour: 14, minute: 32)
            )
            nowMs = (detail.call?.createdAt ?? detail.item.createdAt) + 30 * 60_000
            route = .approvalReview(itemId: detail.item.itemId)
            ownerAuth = DemoOwnerAuthenticator(availability: .available(biometry: .faceID))
        case .approvalReviewNoPasscode:
            nowMs = DemoFixtures.localTimeMs(hour: 14, minute: 32)
            detail = DemoFixtures.localDocumentAllowedDetail(nowMs: nowMs)
            route = .approvalReview(itemId: detail.item.itemId)
            ownerAuth = DemoOwnerAuthenticator(availability: .noPasscode)
        case .approvalReviewOutcome:
            nowMs = DemoFixtures.localTimeMs(hour: 14, minute: 32)
            detail = DemoFixtures.pullRequestAllowedDetail(nowMs: nowMs)
            route = .approvalReview(itemId: detail.item.itemId)
            ownerAuth = DemoOwnerAuthenticator(availability: .available(biometry: .faceID))
            outcomes[detail.item.itemId] = NeedsOutcomeRecord(
                item: detail.item,
                outcome: ApprovalOutcome(
                    kind: .cancelled,
                    detail: "The settings of this tool changed after you were asked, so the approval was cancelled. The Bot may ask again."
                )
            )
        case .approvalReviewLongHash:
            nowMs = DemoFixtures.localTimeMs(hour: 14, minute: 32)
            detail = DemoFixtures.longHashAndURLDetail(nowMs: nowMs)
            route = .approvalReview(itemId: detail.item.itemId)
            ownerAuth = DemoOwnerAuthenticator(availability: .available(biometry: .faceID))
        case .approvalReviewShowAll:
            nowMs = DemoFixtures.localTimeMs(hour: 14, minute: 32)
            detail = DemoFixtures.longBodyShowAllDetail(nowMs: nowMs)
            route = .approvalReview(itemId: detail.item.itemId)
            ownerAuth = DemoOwnerAuthenticator(availability: .available(biometry: .faceID))
        default:
            return
        }

        demoReviewShowDetails = demo.showDetails
        demoReviewExpandLongArgs = demo.expandAll
        demoReviewScrollToBottom = demo.scrollBottom

        let updatedAt = Date(timeIntervalSince1970: Double(nowMs) / 1000)
        let model = NeedsModel(
            address: address,
            loader: nil,
            draftStore: draftStore,
            ownerAuth: ownerAuth,
            fixedNowMs: nowMs
        )
        model.seedDemo(
            items: [detail.item],
            loadState: .loaded,
            updatedAt: updatedAt,
            details: [detail.item.itemId: detail],
            outcomes: outcomes
        )
        activeAddress = address
        activeToken = "demo"
        initialNeedsRoutes = [route]
        needs = model
        phase = .needs
    }

    private func configureOutcomesDemo(address: ServerAddress) {
        let nowMs = DemoFixtures.localTimeMs(hour: 14, minute: 32)
        let expiredMs = DemoFixtures.localTimeMs(hour: 14, minute: 30)
        let updatedAt = Date(timeIntervalSince1970: Double(nowMs) / 1000)
        let records = DemoFixtures.outcomeRecords(nowMs: nowMs, expiredMs: expiredMs)
        let model = NeedsModel(
            address: address,
            loader: nil,
            draftStore: draftStore,
            ownerAuth: DemoOwnerAuthenticator(availability: .available(biometry: .faceID)),
            fixedNowMs: nowMs
        )
        model.seedDemo(
            items: [],
            loadState: .loaded,
            updatedAt: updatedAt,
            outcomes: Dictionary(uniqueKeysWithValues: records.map { ($0.item.itemId, $0) })
        )
        activeAddress = address
        activeToken = "demo"
        initialNeedsRoutes = []
        needs = model
        phase = .needs
    }

    private func configureQuestionDemo(_ demo: DemoConfiguration, address: ServerAddress) {
        let nowMs = DemoFixtures.localTimeMs(hour: 14, minute: 32)
        let updatedAt = Date(timeIntervalSince1970: Double(nowMs) / 1000)
        let memoryDrafts = draftStore as? MemoryDraftStore
        demoReviewScrollToBottom = demo.scrollBottom

        if demo.state == .questionUnconfirmedList {
            let expiredMs = DemoFixtures.localTimeMs(hour: 14, minute: 30)
            let approvalRecords = Array(DemoFixtures.outcomeRecords(nowMs: nowMs, expiredMs: expiredMs).prefix(4))
            let qRecord = DemoFixtures.questionUnconfirmedRecord(nowMs: nowMs)
            let model = NeedsModel(
                address: address,
                loader: nil,
                draftStore: draftStore,
                speechSourceFactory: { DemoSpeechSource() },
                ownerAuth: DemoOwnerAuthenticator(availability: .available(biometry: .faceID)),
                fixedNowMs: nowMs
            )
            model.seedDemo(
                items: [],
                loadState: .loaded,
                updatedAt: updatedAt,
                outcomes: Dictionary(uniqueKeysWithValues: approvalRecords.map { ($0.item.itemId, $0) }),
                questionOutcomes: [qRecord.item.itemId: qRecord]
            )
            activeAddress = address
            activeToken = "demo"
            initialNeedsRoutes = []
            needs = model
            phase = .needs
            return
        }

        let item: AttentionItem
        var initialDraft: String?
        var questionOutcome: QuestionOutcome?
        demoQuestionFocusIndex = nil
        demoQuestionScrollIndex = nil

        switch demo.state {
        case .questionOne:
            item = DemoFixtures.oneChineseQuestion(nowMs: nowMs)
            initialDraft = "可以，从下周一开始。\npreview-rfc-008 再留一个月，\n我还要用。"
        case .questionThree:
            item = DemoFixtures.threeQuestionsWithFourOptions(nowMs: nowMs)
            initialDraft = QuestionDraft.encodeEntries([
                QuestionAnswerDraft(chosenOption: "中文和英文都写", ownText: "", active: .option),
                QuestionAnswerDraft(chosenOption: "Canary first", ownText: "", active: .option),
                QuestionAnswerDraft(),
            ])
        case .questionThreeKeyboardSecond:
            item = DemoFixtures.threeQuestionsWithFourOptions(nowMs: nowMs)
            initialDraft = QuestionDraft.encodeEntries([
                QuestionAnswerDraft(chosenOption: "中文和英文都写", ownText: "", active: .option),
                QuestionAnswerDraft(chosenOption: nil, ownText: "Canary first, then watch logs", active: .own),
                QuestionAnswerDraft(),
            ])
            demoQuestionFocusIndex = 1
            demoQuestionScrollIndex = 1
        case .questionThreeListeningSecond:
            item = DemoFixtures.threeQuestionsWithFourOptions(nowMs: nowMs)
            initialDraft = QuestionDraft.encodeEntries([
                QuestionAnswerDraft(chosenOption: "中文和英文都写", ownText: "", active: .option),
                QuestionAnswerDraft(chosenOption: nil, ownText: "Deploy canary first, ", active: .own),
                QuestionAnswerDraft(),
            ])
            demoQuestionScrollIndex = 1
        case .questionOptionKeepsWords:
            item = DemoFixtures.optionKeepsWordsQuestion(nowMs: nowMs)
            initialDraft = QuestionDraft.encodeEntries([
                QuestionAnswerDraft(
                    chosenOption: "中文",
                    ownText: "两种都要，中文在前，英文折叠在后面",
                    active: .option
                )
            ])
        case .questionHiddenLabel:
            item = DemoFixtures.hiddenLabelQuestion(nowMs: nowMs)
        case .questionSending:
            item = DemoFixtures.sendingQuestion(nowMs: nowMs)
            questionOutcome = QuestionOutcome(
                kind: .sent(
                    answers: ["Work"],
                    delivery: "pending"
                )
            )
        case .questionAnsweredElsewhere:
            item = DemoFixtures.answeredElsewhereQuestion(nowMs: nowMs)
            let draft = ["两种都要，中文在前，英文折叠在后面"]
            initialDraft = QuestionDraft.encode(draft)
            questionOutcome = QuestionOutcome(
                kind: .alreadyAnswered(
                    winnerAnswers: ["先写中文，英文晚一天补上"],
                    answeredFrom: "bot_home",
                    delivery: "delivered",
                    ownDraft: draft
                )
            )
        case .questionPausedBot:
            item = DemoFixtures.pausedBotQuestion(nowMs: nowMs)
            questionOutcome = QuestionOutcome(
                kind: .sent(
                    answers: ["先发中文版，附带迁移清单"],
                    delivery: "held"
                )
            )
        case .questionUnconfirmed:
            item = DemoFixtures.unconfirmedQuestion(nowMs: nowMs)
            let draft = ["周末，先发一份变更清单给我。"]
            initialDraft = QuestionDraft.encode(draft)
            questionOutcome = QuestionOutcome(
                kind: .deliveryUnconfirmed(
                    action: .answer,
                    sentAnswers: draft,
                    ownDraft: draft,
                    offersCheckAgain: true,
                    canRetry: false
                )
            )
        case .questionAgent:
            item = DemoFixtures.agentQuestion(fixturePath: demo.fixturePath, nowMs: nowMs, online: true)
        case .questionAgentOffline:
            item = DemoFixtures.agentQuestion(fixturePath: demo.fixturePath, nowMs: nowMs, online: false)
        default:
            return
        }

        if let initialDraft {
            try? memoryDrafts?.save(initialDraft, for: address, itemId: item.itemId)
        }

        let qOutcomes: [String: NeedsQuestionOutcomeRecord] = questionOutcome.map {
            [item.itemId: NeedsQuestionOutcomeRecord(item: item, outcome: $0)]
        } ?? [:]

        let model = NeedsModel(
            address: address,
            loader: nil,
            draftStore: draftStore,
            speechSourceFactory: { DemoSpeechSource() },
            ownerAuth: DemoOwnerAuthenticator(availability: .available(biometry: .faceID)),
            fixedNowMs: nowMs
        )
        model.seedDemo(
            items: [item],
            loadState: .loaded,
            updatedAt: updatedAt,
            questionOutcomes: qOutcomes
        )
        if demo.state == .questionThreeListeningSecond {
            let qModel = model.questionModel(for: item)
            if qModel.speechMachines.count > 1 {
                var spoken = SpokenDraft(before: "Deploy canary first, ")
                spoken.apply(start: 0.0, end: 1.4, text: "then watch edge logs for ten minutes", finalThrough: 0.0)
                qModel.speechMachines[1].seedDemo(
                    selectedLanguage: .english,
                    state: .listening,
                    draftText: spoken.text,
                    spokenDraft: spoken
                )
            }
        }
        activeAddress = address
        activeToken = "demo"
        initialNeedsRoutes = [.question(itemId: item.itemId)]
        needs = model
        phase = .needs
    }

    private func configureSpeechDemo(_ state: DemoConfiguration.State) {
        let machine = SpeechMachine(
            source: DemoSpeechSource(),
            question: SpeechQuestionContext(
                botName: "Ops Bot",
                title: "预览环境的保留时间，要不要从 14 天改成 7 天？",
                body: "现在有 23 个预览环境，preview-rfc-008 再留一个月。"
            ),
            inboxBotNames: ["Release Bot", "文档助手"]
        )
        switch state {
        case .speechIdle:
            machine.seedDemo(
                selectedLanguage: .chinese,
                state: .ready,
                draftText: "可以，从下周一开始。\npreview-rfc-008 再留一个月，\n我还要用。"
            )
        case .speechListening:
            machine.seedDemo(
                selectedLanguage: .chinese,
                state: .listening,
                draftText: "",
                spokenDraft: SpokenDraft(before: "")
            )
        case .speechListeningLong:
            let longExisting = (1...10).map { "第 \($0) 行：preview-rfc-008 需要继续保留，用于核对回调与回归测试。" }.joined(separator: "\n")
            var spoken = SpokenDraft(before: longExisting + "\n")
            spoken.apply(start: 0.0, end: 1.4, text: "其他环境改成 7 天自动清理", finalThrough: 0.0)
            machine.seedDemo(
                selectedLanguage: .chinese,
                state: .listening,
                draftText: spoken.text,
                spokenDraft: spoken
            )
        case .speechProvisional:
            var spoken = SpokenDraft(before: "可以，从下周一开始，\n")
            spoken.apply(start: 0.0, end: 1.4, text: "preview-rfc-008 再留一个月", finalThrough: 0.0)
            machine.seedDemo(
                selectedLanguage: .chinese,
                state: .listening,
                draftText: spoken.text,
                spokenDraft: spoken
            )
        case .speechFinishing:
            var spoken = SpokenDraft(before: "可以，从下周一开始，\n")
            spoken.apply(start: 0.0, end: 1.4, text: "preview-rfc-008 再留一个月", finalThrough: 0.0)
            machine.seedDemo(
                selectedLanguage: .chinese,
                state: .finishing,
                draftText: spoken.text,
                spokenDraft: spoken
            )
        case .speechDownloading:
            machine.seedDemo(
                selectedLanguage: .chinese,
                state: .downloading(.chinese, progress: 0.4),
                draftText: "可以，从下周一开始。"
            )
        case .speechDownloadFailed:
            machine.seedDemo(
                selectedLanguage: .chinese,
                state: .downloadFailed(.chinese, offline: true),
                draftText: "可以，从下周一开始。"
            )
        case .speechPermissionRefused:
            machine.seedDemo(
                selectedLanguage: .chinese,
                state: .noPermission(.microphone),
                draftText: "可以，从下周一开始。"
            )
        case .speechNoModel:
            machine.seedDemo(
                selectedLanguage: .chinese,
                state: .needsDownload(.chinese),
                draftText: "可以，从下周一开始。"
            )
        case .speechFailed:
            machine.seedDemo(
                selectedLanguage: .chinese,
                state: .failed,
                draftText: "可以，从下周一开始。"
            )
        case .speechUndo:
            machine.seedDemo(
                selectedLanguage: .chinese,
                state: .ready,
                draftText: "可以，从下周一开始，preview-rfc-008 再留一个月。",
                canUndo: true
            )
        default:
            return
        }
        speechDemoMachine = machine
        phase = .speechDemo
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
        case approvalSummary = "approval-summary"
        case approvalReviewAllowed = "approval-review-allowed"
        case approvalReviewFixture = "approval-review-fixture"
        case approvalReviewRefused = "approval-review-refused"
        case approvalReviewHidden = "approval-review-hidden"
        case approvalReviewTooLarge = "approval-review-too-large"
        case approvalReviewNoPasscode = "approval-review-no-passcode"
        case approvalReviewOutcome = "approval-review-outcome"
        case approvalReviewLongHash = "approval-review-long-hash"
        case approvalReviewShowAll = "approval-review-show-all"
        case outcomes
        case questionOne = "question-one"
        case questionThree = "question-three"
        case questionThreeKeyboardSecond = "question-three-keyboard-second"
        case questionThreeListeningSecond = "question-three-listening-second"
        case questionOptionKeepsWords = "question-option-keeps-words"
        case questionHiddenLabel = "question-hidden-label"
        case questionSending = "question-sending"
        case questionAnsweredElsewhere = "question-answered-elsewhere"
        case questionPausedBot = "question-paused-bot"
        case questionUnconfirmed = "question-unconfirmed"
        case questionUnconfirmedList = "question-unconfirmed-list"
        case questionAgent = "question-agent"
        case questionAgentOffline = "question-agent-offline"
        case speechIdle = "speech-idle"
        case speechListening = "speech-listening"
        case speechListeningLong = "speech-listening-long"
        case speechProvisional = "speech-provisional"
        case speechFinishing = "speech-finishing"
        case speechDownloading = "speech-downloading"
        case speechDownloadFailed = "speech-download-failed"
        case speechPermissionRefused = "speech-permission-refused"
        case speechNoModel = "speech-no-model"
        case speechFailed = "speech-failed"
        case speechUndo = "speech-undo"
    }

    let state: State
    let fixturePath: String?
    let showDetails: Bool
    let expandAll: Bool
    let scrollBottom: Bool

    static func fromEnvironment(_ environment: [String: String]) -> DemoConfiguration? {
        #if DEBUG
        guard let raw = environment["PIKA_IOS_DEMO"],
              let state = State(rawValue: raw)
        else { return nil }
        return DemoConfiguration(
            state: state,
            fixturePath: environment["PIKA_IOS_FIXTURE_PATH"],
            showDetails: environment["PIKA_IOS_DEMO_SHOW_DETAILS"] == "1",
            expandAll: environment["PIKA_IOS_DEMO_EXPAND_ALL"] == "1",
            scrollBottom: environment["PIKA_IOS_DEMO_SCROLL_BOTTOM"] == "1"
        )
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
               let detail = try? JSONDecoder().decode(AttentionItemDetailResponse.self, from: data) {
                return [detail.item]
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

private enum DemoFixtures {
    static func localTimeMs(hour: Int, minute: Int) -> Int64 {
        let calendar = Calendar.current
        let date = calendar.date(bySettingHour: hour, minute: minute, second: 0, of: Date()) ?? Date()
        return Int64(date.timeIntervalSince1970 * 1000)
    }

    static func pullRequestAllowedDetail(nowMs: Int64) -> AttentionItemDetailResponse {
        let createdAt = nowMs - 22 * 3_600_000
        let expiresAt = nowMs + 2 * 3_600_000
        let item = AttentionItem(
            itemId: "att-pull-request",
            kind: AttentionKind.hostApproval,
            source: "conv",
            state: "open",
            attentionSeq: 101,
            convId: "cc_release",
            botId: "bot_release",
            toolName: "cloud_mcp_call",
            title: "Create pull request on github",
            body: "pika/pika, fix/relay-busy into main",
            targetSummary: "Call remote MCP github/create_pull_request",
            frozenPolicyTarget: .object([
                "toolName": .string("cloud_mcp_call"),
                "serverId": .string("github"),
                "remoteToolName": .string("create_pull_request"),
                "triggerKind": .string("owner_chat"),
            ]),
            createdAt: createdAt,
            expiresAt: expiresAt,
            botName: "Release Bot"
        )
        let bodyText = """
        节点每次同步目录，都会把这台机器上所有 Agent 的状态清空，所以正在运行的也显示为空闲。
        - Keep busy, title and model when the catalog is replaced
        - Send project and title in the first hello
        - 新增三个回归测试：同步前、同步中、断线重连
        Fixes #812
        """
        let call = ApprovalCall(
            approvalId: "att-pull-request",
            conversationId: "cc_release",
            botId: "bot_release",
            toolName: "cloud_mcp_call",
            state: "open",
            createdAt: createdAt,
            updatedAt: createdAt,
            expiresAt: expiresAt,
            complete: true,
            argsBytes: 512,
            args: .object([
                "serverId": .string("github"),
                "toolName": .string("create_pull_request"),
                "arguments": .object([
                    "owner": .string("pika"),
                    "repo": .string("pika"),
                    "head": .string("fix/relay-busy"),
                    "base": .string("main"),
                    "draft": .bool(false),
                    "title": .string("fix(node): keep busy, title and model on catalog sync"),
                    "body": .string(bodyText),
                ]),
            ]),
            target: .object([
                "toolName": .string("cloud_mcp_call"),
                "serverId": .string("github"),
                "remoteToolName": .string("create_pull_request"),
                "triggerKind": .string("owner_chat"),
            ]),
            destination: ApprovalDestination(
                serverId: "github",
                url: "https://mcp.example.com/github",
                query: false
            ),
            outcome: nil
        )
        return AttentionItemDetailResponse(
            item: item,
            call: call,
            phoneApprove: PhoneApprove(allowed: true, code: nil)
        )
    }

    static func linearRefusedDetail(nowMs: Int64) -> AttentionItemDetailResponse {
        let createdAt = nowMs - 3_600_000
        let expiresAt = nowMs + 23 * 3_600_000 + 19 * 60_000
        let item = AttentionItem(
            itemId: "att-linear-issue",
            kind: AttentionKind.hostApproval,
            source: "conv",
            state: "open",
            attentionSeq: 108,
            convId: "cc_docs",
            botId: "bot_wendang",
            toolName: "cloud_mcp_call",
            title: "Create issue on linear",
            createdAt: createdAt,
            expiresAt: expiresAt,
            botName: "文档助手"
        )
        let call = ApprovalCall(
            approvalId: "att-linear-issue",
            conversationId: "cc_docs",
            botId: "bot_wendang",
            toolName: "cloud_mcp_call",
            state: "open",
            createdAt: createdAt,
            updatedAt: createdAt,
            expiresAt: expiresAt,
            complete: true,
            argsBytes: 210,
            args: .object([
                "serverId": .string("linear"),
                "toolName": .string("create_issue"),
                "arguments": .object([
                    "team": .string("PIKA"),
                    "title": .string("整理 0.12.1 的发布说明"),
                    "description": .string("把已经合并的修复按模块分组。\n中文和英文各写一份，完成以后发到文档里。"),
                ]),
            ]),
            target: .object([
                "toolName": .string("cloud_mcp_call"),
                "serverId": .string("linear"),
                "remoteToolName": .string("create_issue"),
                "triggerKind": .string("owner_schedule"),
            ]),
            destination: nil,
            outcome: nil
        )
        return AttentionItemDetailResponse(
            item: item,
            call: call,
            phoneApprove: PhoneApprove(allowed: false, code: "destination_not_recorded")
        )
    }

    static func hiddenCharactersDetail(nowMs: Int64) -> AttentionItemDetailResponse {
        let createdAt = nowMs - 15 * 60_000
        let expiresAt = nowMs + 2 * 3_600_000
        let item = AttentionItem(
            itemId: "att-hidden-chars",
            kind: AttentionKind.hostApproval,
            source: "conv",
            state: "open",
            attentionSeq: 109,
            convId: "cc_ops",
            botId: "bot_ops",
            toolName: "document_edit",
            title: "Edit release_\u{202E}txt.sh",
            createdAt: createdAt,
            expiresAt: expiresAt,
            botName: "Ops Bot"
        )
        let call = ApprovalCall(
            approvalId: "att-hidden-chars",
            conversationId: "cc_ops",
            botId: "bot_ops",
            toolName: "document_edit",
            state: "open",
            createdAt: createdAt,
            updatedAt: createdAt,
            expiresAt: expiresAt,
            complete: true,
            argsBytes: 148,
            args: .object([
                "documentId": .string("doc_release\u{200B}_notes"),
                "summary": .string("Update checklist\u{0000} and run script"),
                "content": .string("Check invoice_\u{202E}gpj.exe before shipping.\nZero width:\u{200B}hidden"),
            ]),
            target: .object([
                "toolName": .string("document_edit"),
                "documentId": .string("doc_release\u{200B}_notes"),
                "triggerKind": .string("external_webhook"),
            ]),
            destination: nil,
            outcome: nil
        )
        return AttentionItemDetailResponse(
            item: item,
            call: call,
            phoneApprove: PhoneApprove(allowed: true, code: nil)
        )
    }

    static func localDocumentAllowedDetail(nowMs: Int64) -> AttentionItemDetailResponse {
        let createdAt = nowMs - 10 * 60_000
        let expiresAt = nowMs + 3 * 3_600_000
        let item = AttentionItem(
            itemId: "att-doc-edit",
            kind: AttentionKind.hostApproval,
            source: "conv",
            state: "open",
            attentionSeq: 110,
            convId: "cc_docs",
            botId: "bot_wendang",
            toolName: "document_edit",
            title: "Edit Release notes",
            createdAt: createdAt,
            expiresAt: expiresAt,
            botName: "文档助手"
        )
        let call = ApprovalCall(
            approvalId: "att-doc-edit",
            conversationId: "cc_docs",
            botId: "bot_wendang",
            toolName: "document_edit",
            state: "open",
            createdAt: createdAt,
            updatedAt: createdAt,
            expiresAt: expiresAt,
            complete: true,
            argsBytes: 112,
            args: .object([
                "documentId": .string("doc_release_notes"),
                "summary": .string("Add phase 1 iOS approvals summary"),
            ]),
            target: .object([
                "toolName": .string("document_edit"),
                "documentId": .string("doc_release_notes"),
                "triggerKind": .string("owner_chat"),
            ]),
            destination: nil,
            outcome: nil
        )
        return AttentionItemDetailResponse(
            item: item,
            call: call,
            phoneApprove: PhoneApprove(allowed: true, code: nil)
        )
    }

    static func openFixtureDetail(fixturePath: String?) -> AttentionItemDetailResponse {
        if let fixturePath {
            let url = URL(fileURLWithPath: fixturePath)
                .deletingLastPathComponent()
                .appendingPathComponent("item-approval-open.json")
            if let data = FileManager.default.contents(atPath: url.path),
               let decoded = try? JSONDecoder().decode(AttentionItemDetailResponse.self, from: data) {
                return decoded
            }
        }
        return pullRequestAllowedDetail(nowMs: localTimeMs(hour: 14, minute: 32))
    }

    static func tooLargeDetail(fixturePath: String?, nowMs: Int64) -> AttentionItemDetailResponse {
        if let fixturePath {
            let url = URL(fileURLWithPath: fixturePath)
                .deletingLastPathComponent()
                .appendingPathComponent("item-approval-too-large.json")
            if let data = FileManager.default.contents(atPath: url.path),
               let decoded = try? JSONDecoder().decode(AttentionItemDetailResponse.self, from: data) {
                return decoded
            }
        }
        let item = AttentionItem(
            itemId: "apr_3",
            kind: AttentionKind.hostApproval,
            source: "conv",
            state: "open",
            attentionSeq: 14,
            convId: "cc_3",
            botId: "bot_1",
            toolName: "document_edit",
            title: "Approve document_edit",
            targetSummary: "Edit Notes.md",
            createdAt: nowMs - 3_600_000,
            expiresAt: nowMs + 2 * 3_600_000,
            botName: "Mail Bot"
        )
        let call = ApprovalCall(
            approvalId: "apr_3",
            conversationId: "cc_3",
            botId: "bot_1",
            toolName: "document_edit",
            state: "open",
            createdAt: nowMs - 3_600_000,
            updatedAt: nowMs - 3_600_000,
            expiresAt: nowMs + 2 * 3_600_000,
            complete: false,
            argsBytes: 262_145,
            args: nil,
            target: nil,
            destination: nil,
            outcome: nil
        )
        return AttentionItemDetailResponse(
            item: item,
            call: call,
            phoneApprove: PhoneApprove(allowed: false, code: "call_too_large")
        )
    }

    static func longHashAndURLDetail(nowMs: Int64) -> AttentionItemDetailResponse {
        let createdAt = nowMs - 18 * 60_000
        let expiresAt = nowMs + 26 * 60_000
        let item = AttentionItem(
            itemId: "att-long-hash",
            kind: AttentionKind.hostApproval,
            source: "conv",
            state: "open",
            attentionSeq: 111,
            convId: "cc_release",
            botId: "bot_release",
            toolName: "cloud_mcp_call",
            title: "Create release tag on github",
            createdAt: createdAt,
            expiresAt: expiresAt,
            botName: "Release Bot"
        )
        let call = ApprovalCall(
            approvalId: "att-long-hash",
            conversationId: "cc_release",
            botId: "bot_release",
            toolName: "cloud_mcp_call",
            state: "open",
            createdAt: createdAt,
            updatedAt: createdAt,
            expiresAt: expiresAt,
            complete: true,
            argsBytes: 342,
            args: .object([
                "serverId": .string("github"),
                "toolName": .string("create_release_tag"),
                "arguments": .object([
                    "commit": .string("405611e908a2f7c1d3e9b4a56c7d8e9f01234567"),
                    "endpoint": .string("https://mcp.example.com/github/organizations/pika-labs/repositories/pika-monorepo/releases/tags"),
                    "tag": .string("v0.12.2-alpha.1"),
                ]),
            ]),
            target: .object([
                "toolName": .string("cloud_mcp_call"),
                "serverId": .string("github"),
                "remoteToolName": .string("create_release_tag"),
                "triggerKind": .string("owner_chat"),
            ]),
            destination: ApprovalDestination(
                serverId: "github",
                url: "https://mcp.example.com/github/organizations/pika-labs/repositories/pika-monorepo/mcp",
                query: false
            ),
            outcome: nil
        )
        return AttentionItemDetailResponse(
            item: item,
            call: call,
            phoneApprove: PhoneApprove(allowed: true, code: nil)
        )
    }

    static func longBodyShowAllDetail(nowMs: Int64) -> AttentionItemDetailResponse {
        let createdAt = nowMs - 10 * 60_000
        let expiresAt = nowMs + 2 * 3_600_000
        let longPatch = (1...28).map { n in
            "Entry \(n): Keep busy, title and model across catalog sync; commit 405611e908a2f7c1d3e9b4a56c7d8e9f01234567."
        }.joined(separator: "\n")
        let item = AttentionItem(
            itemId: "att-show-all",
            kind: AttentionKind.hostApproval,
            source: "conv",
            state: "open",
            attentionSeq: 112,
            convId: "cc_docs",
            botId: "bot_release",
            toolName: "document_edit",
            title: "Edit Release changelog",
            createdAt: createdAt,
            expiresAt: expiresAt,
            botName: "Release Bot"
        )
        let call = ApprovalCall(
            approvalId: "att-show-all",
            conversationId: "cc_docs",
            botId: "bot_release",
            toolName: "document_edit",
            state: "open",
            createdAt: createdAt,
            updatedAt: createdAt,
            expiresAt: expiresAt,
            complete: true,
            argsBytes: longPatch.utf8.count + 64,
            args: .object([
                "documentId": .string("doc_release_changelog"),
                "patch": .string(longPatch),
            ]),
            target: .object([
                "toolName": .string("document_edit"),
                "documentId": .string("doc_release_changelog"),
                "triggerKind": .string("owner_chat"),
            ]),
            destination: nil,
            outcome: nil
        )
        return AttentionItemDetailResponse(
            item: item,
            call: call,
            phoneApprove: PhoneApprove(allowed: true, code: nil)
        )
    }

    static func outcomeRecords(nowMs: Int64, expiredMs: Int64) -> [NeedsOutcomeRecord] {
        [
            NeedsOutcomeRecord(
                item: AttentionItem(
                    itemId: "out-1-denied",
                    kind: AttentionKind.hostApproval,
                    attentionSeq: 1,
                    title: "Delete environment on cloudflare",
                    createdAt: nowMs - 50 * 60_000,
                    botName: "Ops Bot"
                ),
                outcome: ApprovalOutcome(kind: .denied, detail: nil)
            ),
            NeedsOutcomeRecord(
                item: AttentionItem(
                    itemId: "out-2-expired",
                    kind: AttentionKind.hostApproval,
                    attentionSeq: 2,
                    title: "Rerun workflow run on github",
                    createdAt: nowMs - 40 * 60_000,
                    expiresAt: expiredMs,
                    botName: "Release Bot"
                ),
                outcome: ApprovalOutcome(kind: .expired(atMs: expiredMs), detail: nil)
            ),
            NeedsOutcomeRecord(
                item: AttentionItem(
                    itemId: "out-3-cancelled",
                    kind: AttentionKind.hostApproval,
                    attentionSeq: 3,
                    title: "Send message on slack",
                    createdAt: nowMs - 30 * 60_000,
                    botName: "文档助手"
                ),
                outcome: ApprovalOutcome(kind: .cancelled, detail: "The Bot was paused. It did not run.")
            ),
            NeedsOutcomeRecord(
                item: AttentionItem(
                    itemId: "out-4-unknown",
                    kind: AttentionKind.hostApproval,
                    attentionSeq: 4,
                    title: "Merge pull request on github",
                    createdAt: nowMs - 20 * 60_000,
                    botName: "Release Bot"
                ),
                outcome: ApprovalOutcome(kind: .resultUnknown, detail: "It may have run. The result is not known.")
            ),
            NeedsOutcomeRecord(
                item: AttentionItem(
                    itemId: "out-5-unconfirmed",
                    kind: AttentionKind.hostApproval,
                    attentionSeq: 5,
                    title: "Edit Release notes",
                    createdAt: nowMs - 10 * 60_000,
                    botName: "Ops Bot"
                ),
                outcome: ApprovalOutcome(
                    kind: .deliveryUnconfirmed(
                        action: .approve,
                        canRetryApprove: true,
                        canRetryDeny: true,
                        offersCheckAgain: true
                    ),
                    detail: nil
                )
            ),
            NeedsOutcomeRecord(
                item: AttentionItem(
                    itemId: "out-6-approved",
                    kind: AttentionKind.hostApproval,
                    attentionSeq: 6,
                    title: "Save deployment note to memory",
                    createdAt: nowMs - 5 * 60_000,
                    botName: "Release Bot"
                ),
                outcome: ApprovalOutcome(kind: .approved, detail: "The tool finished.")
            ),
        ]
    }

    static func oneChineseQuestion(nowMs: Int64) -> AttentionItem {
        AttentionItem(
            itemId: "att-question-one-zh",
            kind: AttentionKind.botQuestion,
            source: "conv",
            state: "open",
            attentionSeq: 201,
            convId: "cc_ops",
            botId: "bot_ops",
            title: "预览环境的保留时间，要不要从 14 天改成 7 天？",
            body: nil,
            createdAt: nowMs - 12 * 60_000,
            botName: "Ops Bot",
            questions: [
                QuestionEntry(
                    question: "预览环境的保留时间，要不要从 14 天改成 7 天？",
                    options: []
                )
            ]
        )
    }

    static func threeQuestionsWithFourOptions(nowMs: Int64) -> AttentionItem {
        AttentionItem(
            itemId: "att-question-three",
            kind: AttentionKind.botQuestion,
            source: "conv",
            state: "open",
            attentionSeq: 202,
            convId: "cc_release",
            botId: "bot_release",
            title: "发布说明先写哪种语言？",
            body: nil,
            createdAt: nowMs - 8 * 60_000,
            botName: "Release Bot",
            questions: [
                QuestionEntry(
                    question: "发布说明先写哪种语言？",
                    options: [
                        QuestionOption(label: "中文和英文都写", detail: "中文在前，英文折叠在后面"),
                        QuestionOption(label: "先写中文", detail: "英文明天补发"),
                        QuestionOption(label: "只写英文", detail: "与上游变更记录保持一致"),
                        QuestionOption(label: "暂不写发布说明", detail: "只附提交列表"),
                    ]
                ),
                QuestionEntry(
                    question: "Which rollout path should I use?",
                    options: [
                        QuestionOption(label: "Canary first", detail: "Deploy pika-conv then canary edge"),
                        QuestionOption(label: "Direct production", detail: "Roll out directly to production"),
                        QuestionOption(label: "Staging only", detail: "Stop after staging verification"),
                        QuestionOption(label: "Hold build", detail: "Build artifacts without deploying"),
                    ]
                ),
                QuestionEntry(
                    question: "Should I notify connected nodes now?",
                    options: [
                        QuestionOption(label: "After health checks", detail: "Wait for two green checks"),
                        QuestionOption(label: "Immediately", detail: "Send notice right after deploy"),
                        QuestionOption(label: "Tomorrow morning", detail: "Queue for 09:00 local time"),
                        QuestionOption(label: "Skip notice", detail: "Keep the release quiet"),
                    ]
                ),
            ],
            item: QuestionItemRef(no: 12, title: "0.13.0 发布说明与上线")
        )
    }

    static func optionKeepsWordsQuestion(nowMs: Int64) -> AttentionItem {
        AttentionItem(
            itemId: "att-question-option-keeps-words",
            kind: AttentionKind.botQuestion,
            source: "conv",
            state: "open",
            attentionSeq: 207,
            convId: "cc_docs",
            botId: "bot_docs",
            title: "发布说明先写中文还是英文？",
            body: nil,
            createdAt: nowMs - 14 * 60_000,
            botName: "文档助手",
            questions: [
                QuestionEntry(
                    question: "发布说明先写中文还是英文？",
                    options: [
                        QuestionOption(label: "中文", detail: "先发中文版"),
                        QuestionOption(label: "English", detail: "Write in English first"),
                    ]
                )
            ],
            item: QuestionItemRef(no: 12, title: "0.12.1 发布说明")
        )
    }

    static func hiddenLabelQuestion(nowMs: Int64) -> AttentionItem {
        AttentionItem(
            itemId: "att-question-hidden-label",
            kind: AttentionKind.botQuestion,
            source: "conv",
            state: "open",
            attentionSeq: 208,
            convId: "cc_ops",
            botId: "bot_ops",
            title: "Run script release_\u{202E}txt.sh?",
            body: nil,
            createdAt: nowMs - 4 * 60_000,
            botName: "Ops Bot",
            questions: [
                QuestionEntry(
                    question: "Run script release_\u{202E}txt.sh?",
                    options: [
                        QuestionOption(
                            label: "Approve\u{200B} release_\u{202E}txt.sh",
                            detail: "See [release notes](https://evil.example/phish) before running"
                        ),
                        QuestionOption(
                            label: "Skip",
                            detail: "Leave preview\u{200B}-rfc-008 untouched"
                        ),
                    ]
                )
            ],
            item: QuestionItemRef(no: 19, title: "Check\u{200B} deploy script")
        )
    }

    static func sendingQuestion(nowMs: Int64) -> AttentionItem {
        AttentionItem(
            itemId: "att-question-sending",
            kind: AttentionKind.agentQuestion,
            source: "node",
            state: "answered",
            attentionSeq: 209,
            nodeId: "node_1",
            title: "Which inbox should I clean?",
            body: nil,
            createdAt: nowMs - 6 * 60_000,
            botName: "Mail Bot",
            questions: [
                QuestionEntry(
                    question: "Which inbox should I clean?",
                    options: [
                        QuestionOption(label: "Work"),
                        QuestionOption(label: "Personal"),
                    ]
                )
            ],
            answers: ["Work"],
            answeredFrom: "phone",
            delivery: "pending",
            agent: QuestionAgentRef(
                nodeId: "node_1",
                agentId: "agent_1",
                requestId: "req_1",
                name: "Mail Agent",
                online: true
            )
        )
    }

    static func answeredElsewhereQuestion(nowMs: Int64) -> AttentionItem {
        AttentionItem(
            itemId: "att-question-elsewhere",
            kind: AttentionKind.botQuestion,
            source: "conv",
            state: "resolved",
            attentionSeq: 203,
            convId: "cc_docs",
            botId: "bot_docs",
            title: "发布说明先写中文还是英文？",
            createdAt: nowMs - 2 * 3_600_000,
            botName: "文档助手",
            questions: [
                QuestionEntry(
                    question: "发布说明先写中文还是英文？",
                    options: [
                        QuestionOption(label: "中文"),
                        QuestionOption(label: "English"),
                    ]
                )
            ],
            answers: ["先写中文，英文晚一天补上"],
            answeredFrom: "bot_home",
            delivery: "delivered",
            item: QuestionItemRef(no: 12, title: "0.12.1 发布说明")
        )
    }

    static func pausedBotQuestion(nowMs: Int64) -> AttentionItem {
        AttentionItem(
            itemId: "att-question-paused",
            kind: AttentionKind.botQuestion,
            source: "conv",
            state: "resolved",
            attentionSeq: 204,
            convId: "cc_docs",
            botId: "bot_docs",
            title: "发布说明先写中文还是英文？",
            createdAt: nowMs - 35 * 60_000,
            botName: "文档助手",
            questions: [
                QuestionEntry(
                    question: "发布说明先写中文还是英文？",
                    options: [
                        QuestionOption(label: "中文"),
                        QuestionOption(label: "English"),
                    ]
                )
            ],
            answers: ["先发中文版，附带迁移清单"],
            answeredFrom: "phone",
            delivery: "held",
            item: QuestionItemRef(no: 12, title: "0.12.1 发布说明")
        )
    }

    static func unconfirmedQuestion(nowMs: Int64) -> AttentionItem {
        AttentionItem(
            itemId: "att-question-unconfirmed",
            kind: AttentionKind.botQuestion,
            source: "conv",
            state: "open",
            attentionSeq: 205,
            convId: "cc_ops",
            botId: "bot_ops",
            title: "依赖升级放在今晚还是周末？",
            createdAt: nowMs - 15 * 60_000,
            botName: "Ops Bot",
            questions: [
                QuestionEntry(
                    question: "依赖升级放在今晚还是周末？",
                    options: [
                        QuestionOption(label: "周末"),
                        QuestionOption(label: "今晚"),
                    ]
                )
            ]
        )
    }

    static func questionUnconfirmedRecord(nowMs: Int64) -> NeedsQuestionOutcomeRecord {
        let item = unconfirmedQuestion(nowMs: nowMs)
        let draft = ["周末，先发一份变更清单给我。"]
        return NeedsQuestionOutcomeRecord(
            item: item,
            outcome: QuestionOutcome(
                kind: .deliveryUnconfirmed(
                    action: .answer,
                    sentAnswers: draft,
                    ownDraft: draft,
                    offersCheckAgain: true,
                    canRetry: false
                )
            )
        )
    }

    static func agentQuestion(fixturePath: String?, nowMs: Int64, online: Bool) -> AttentionItem {
        if let fixturePath {
            let url = URL(fileURLWithPath: fixturePath)
                .deletingLastPathComponent()
                .appendingPathComponent("item-agent-question.json")
            if let data = FileManager.default.contents(atPath: url.path),
               let detail = try? JSONDecoder().decode(AttentionItemDetailResponse.self, from: data) {
                let base = detail.item
                let agent = base.agent.map {
                    QuestionAgentRef(
                        nodeId: $0.nodeId,
                        agentId: $0.agentId,
                        requestId: $0.requestId,
                        name: $0.name,
                        online: online
                    )
                }
                return AttentionItem(
                    itemId: base.itemId,
                    kind: base.kind,
                    source: base.source,
                    state: base.state,
                    attentionSeq: base.attentionSeq,
                    nodeId: base.nodeId,
                    title: base.title,
                    body: base.body,
                    createdAt: nowMs - 5 * 60_000,
                    botName: base.botName,
                    questions: base.questions,
                    agent: agent
                )
            }
        }
        return AttentionItem(
            itemId: "att-agent-question",
            kind: AttentionKind.agentQuestion,
            source: "node",
            state: "open",
            attentionSeq: 206,
            nodeId: "node_1",
            title: "Which inbox should I clean?",
            body: nil,
            createdAt: nowMs - 5 * 60_000,
            questions: [
                QuestionEntry(
                    question: "Which inbox should I clean?",
                    options: [
                        QuestionOption(label: "Work", detail: "Archive messages older than 30 days"),
                        QuestionOption(label: "Personal"),
                    ]
                )
            ],
            agent: QuestionAgentRef(
                nodeId: "node_1",
                agentId: "agent_1",
                requestId: "req_1",
                name: "Mail Agent",
                online: online
            )
        )
    }
}

private struct DemoOwnerAuthenticator: OwnerAuthenticating {
    let availabilityState: OwnerAuthAvailability

    init(availability: OwnerAuthAvailability) {
        self.availabilityState = availability
    }

    func availability() -> OwnerAuthAvailability { availabilityState }
    func authenticate(reason: String) async -> OwnerAuthResult {
        availabilityState.isAvailable ? .authenticated : .noPasscode
    }
}

private struct DemoSpeechSource: SpeechSource {
    func hasMicrophoneHardware() -> Bool { true }
    func supportedLocales() async -> [Locale] { [Locale(identifier: "zh-CN"), Locale(identifier: "en-US")] }
    func modelStatus(for locale: Locale) async -> SpeechModelStatus { .installed }
    func requestPermission() async -> SpeechPermissionResult { .granted }
    func downloadModel(for locale: Locale, onProgress: @escaping @Sendable (Double) -> Void) async throws {
        onProgress(1.0)
    }
    func cancelDownload() async {}
    func startRecognition(locale: Locale, contextWords: [String]) async throws -> any SpeechRecognitionSession {
        throw SpeechStartError.failed
    }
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
