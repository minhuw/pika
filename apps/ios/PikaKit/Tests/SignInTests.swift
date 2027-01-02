import XCTest
@testable import PikaKit

@MainActor
final class SignInTests: XCTestCase {
    private func makeStandIn(basePath: String = "/u/alice") throws -> StandInServer {
        StandInServer(
            host: "pika-\(UUID().uuidString.lowercased()).test",
            basePath: basePath,
            fixture: try StandInFixtures.data("attention-list.json")
        )
    }

    private func callback(_ query: String) throws -> URL {
        try XCTUnwrap(URL(string: "dev.pika.ios:/callback?\(query)"))
    }

    func testServerAddressAcceptsHTTPSWithOptionalBasePath() throws {
        let plain = try ServerAddress.parse("  https://Pika.Example.com/ ")
        XCTAssertEqual(plain.baseString, "https://pika.example.com")
        XCTAssertEqual(plain.host, "pika.example.com")
        XCTAssertEqual(plain.basePath, "")
        XCTAssertEqual(plain.appending(path: "api/v1/attention").absoluteString, "https://pika.example.com/api/v1/attention")

        let scoped = try ServerAddress.parse("https://pika.example.com/u/alice/")
        XCTAssertEqual(scoped.baseString, "https://pika.example.com/u/alice")
        XCTAssertEqual(scoped.basePath, "/u/alice")
        XCTAssertEqual(
            scoped.appending(path: "auth/clients/token").absoluteString,
            "https://pika.example.com/u/alice/auth/clients/token"
        )
        let pkce = PKCEPair(verifier: String(repeating: "a", count: 43), challenge: String(repeating: "b", count: 43), state: "s")
        let authorize = scoped.authorizeURL(pkce: pkce)
        let components = try XCTUnwrap(URLComponents(url: authorize, resolvingAgainstBaseURL: false))
        XCTAssertEqual(components.path, "/u/alice/auth/client/authorize")
        let query = Dictionary((components.queryItems ?? []).map { ($0.name, $0.value ?? "") }, uniquingKeysWith: { a, _ in a })
        XCTAssertEqual(query["response_type"], "code")
        XCTAssertEqual(query["code_challenge_method"], "S256")
        XCTAssertEqual(query["code_challenge"], String(repeating: "b", count: 43))
        XCTAssertEqual(query["redirect_uri"], "dev.pika.ios:/callback")
        XCTAssertEqual(query["client_name"], "Pika for iPhone")
        XCTAssertEqual(query["state"], "s")
    }

    func testHTTPAddressIsRefused() {
        XCTAssertThrowsError(try ServerAddress.parse("http://pika.example.com")) { error in
            XCTAssertEqual(error as? ServerAddressError, .notHTTPS)
        }
        XCTAssertThrowsError(try ServerAddress.parse("http://127.0.0.1:8787")) { error in
            XCTAssertEqual(error as? ServerAddressError, .notHTTPS)
        }
        XCTAssertThrowsError(try ServerAddress.parse("   ")) { error in
            XCTAssertEqual(error as? ServerAddressError, .empty)
        }
        for bad in [
            "https://",
            "https://user:pass@pika.example.com",
            "https://pika.example.com?x=1",
            "https://pika.example.com#frag",
            "https://pika.example.com/u/../alice",
            "pika.example.com",
        ] {
            XCTAssertThrowsError(try ServerAddress.parse(bad), bad)
        }
    }

    func testPKCEGeneratesBase64URLVerifierAndState() {
        let pair = PKCE.generate()
        XCTAssertEqual(pair.verifier.count, 43)
        XCTAssertEqual(pair.state.count, 43)
        for value in [pair.verifier, pair.state] {
            XCTAssertTrue(value.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") })
        }
        XCTAssertEqual(pair.challenge, PKCE.challenge(for: pair.verifier))
        XCTAssertEqual(
            PKCE.challenge(for: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        )
        XCTAssertNotEqual(PKCE.generate().state, pair.state)
    }

    func testPhoneTokenFormat() {
        XCTAssertTrue(PhoneToken.isValid("pkp_" + String(repeating: "A", count: 43)))
        XCTAssertTrue(PhoneToken.isValid("pkp_" + String(repeating: "-", count: 21) + String(repeating: "_", count: 22)))
        XCTAssertFalse(PhoneToken.isValid("pko_" + String(repeating: "A", count: 43)))
        XCTAssertFalse(PhoneToken.isValid("pkp_" + String(repeating: "A", count: 42)))
        XCTAssertFalse(PhoneToken.isValid("pkp_" + String(repeating: "A", count: 44)))
        XCTAssertFalse(PhoneToken.isValid("pkp_" + String(repeating: "A", count: 42) + "="))
        XCTAssertFalse(PhoneToken.isValid("pkp_" + String(repeating: "A", count: 42) + "+"))
    }

    func testCallbackAcceptsTheExactRedirectAndState() throws {
        let valid = try callback("code=abc123&state=state_ok")
        XCTAssertEqual(try SignInFlow.parseCallback(valid, expectedState: "state_ok"), "abc123")
    }

    func testCallbackStateMismatchIsRefused() throws {
        XCTAssertThrowsError(try SignInFlow.parseCallback(try callback("code=abc&state=other"), expectedState: "state_ok")) {
            XCTAssertEqual($0 as? SignInError, .stateMismatch)
        }
        XCTAssertThrowsError(try SignInFlow.parseCallback(try callback("code=abc"), expectedState: "state_ok")) {
            XCTAssertEqual($0 as? SignInError, .stateMismatch)
        }
        XCTAssertThrowsError(try SignInFlow.parseCallback(try callback("code=abc&state="), expectedState: "state_ok")) {
            XCTAssertEqual($0 as? SignInError, .stateMismatch)
        }
    }

    func testCallbackErrorIsReported() throws {
        XCTAssertThrowsError(try SignInFlow.parseCallback(try callback("error=access_denied&state=state_ok"), expectedState: "state_ok")) {
            XCTAssertEqual($0 as? SignInError, .denied)
        }
        XCTAssertThrowsError(try SignInFlow.parseCallback(try callback("error=invalid_request&state=state_ok"), expectedState: "state_ok")) {
            XCTAssertEqual($0 as? SignInError, .authorizationFailed("invalid_request"))
        }
        XCTAssertThrowsError(try SignInFlow.parseCallback(try callback("state=state_ok"), expectedState: "state_ok")) {
            XCTAssertEqual($0 as? SignInError, .authorizationFailed("missing_code"))
        }
    }

    func testCallbackOtherHostSchemeOrPathIsRefused() throws {
        let otherHost = try XCTUnwrap(URL(string: "dev.pika.ios://evil/callback?code=abc&state=state_ok"))
        let noHostTwoSlashes = try XCTUnwrap(URL(string: "dev.pika.ios://callback?code=abc&state=state_ok"))
        let otherScheme = try XCTUnwrap(URL(string: "https://pika.test/callback?code=abc&state=state_ok"))
        let otherPath = try XCTUnwrap(URL(string: "dev.pika.ios:/other?code=abc&state=state_ok"))
        for url in [otherHost, noHostTwoSlashes, otherScheme, otherPath] {
            XCTAssertThrowsError(try SignInFlow.parseCallback(url, expectedState: "state_ok"), url.absoluteString) {
                XCTAssertEqual($0 as? SignInError, .callbackRejected)
            }
        }
    }

    func testFullSignInAgainstTheLocalStandIn() async throws {
        let standIn = try makeStandIn()
        let browser = StandInBrowser(server: standIn)
        let flow = SignInFlow(base: standIn.base, session: standIn.guardedSession())
        let token = try await flow.run(authenticator: browser)

        XCTAssertTrue(PhoneToken.isValid(token))
        XCTAssertEqual(standIn.currentTokenValue(), token)

        let requests = standIn.recordedRequests()
        let authorizeGet = try XCTUnwrap(requests.first { $0.method == "GET" && $0.url.path == "/u/alice/auth/client/authorize" })
        XCTAssertEqual(authorizeGet.query["response_type"], "code")
        XCTAssertEqual(authorizeGet.query["code_challenge_method"], "S256")
        XCTAssertEqual(authorizeGet.query["redirect_uri"], "dev.pika.ios:/callback")
        XCTAssertEqual(authorizeGet.query["client_name"], "Pika for iPhone")
        XCTAssertEqual(authorizeGet.query["state"]?.count, 43)

        let authorizePost = try XCTUnwrap(requests.first { $0.method == "POST" && $0.url.path == "/u/alice/auth/client/authorize" })
        XCTAssertEqual(authorizePost.formBody["approve"], "1")
        XCTAssertEqual(authorizePost.formBody["redirect_uri"], "dev.pika.ios:/callback")
        XCTAssertEqual(authorizePost.formBody["state"], authorizeGet.query["state"])
        XCTAssertEqual(authorizePost.formBody["code_challenge"], authorizeGet.query["code_challenge"])

        let exchange = try XCTUnwrap(requests.first { $0.method == "POST" && $0.url.path == "/u/alice/auth/clients/token" })
        XCTAssertEqual(exchange.jsonBody["redirect_uri"] as? String, "dev.pika.ios:/callback")
        XCTAssertEqual((exchange.jsonBody["code_verifier"] as? String)?.count, 43)
        XCTAssertEqual(exchange.jsonBody["code"] as? String, "code_standin_1")

        let api = PikaAPI(base: standIn.base, token: token, session: standIn.guardedSession())
        let loader = InboxLoader(fetch: { try await api.fetchAttentionPage($0) })
        let result = try await loader.load()
        let items = try XCTUnwrap(result?.items)
        XCTAssertEqual(items.count, 5)
        XCTAssertEqual(items.map(\.kind), ["host_approval", "bot_question", "bot_memory_proposal", "doc_proposal", "bot_failure"])
        XCTAssertEqual(items[1].firstQuestionOptionLabels, ["中文", "English"])

        let listRequest = try XCTUnwrap(standIn.recordedRequests().last { $0.url.path == "/u/alice/api/v1/attention" })
        XCTAssertEqual(listRequest.method, "GET")
        XCTAssertEqual(listRequest.query["state"], "open")
        XCTAssertEqual(listRequest.query["limit"], "200")
        XCTAssertNil(listRequest.query["sinceSeq"])
        XCTAssertEqual(listRequest.headers["Authorization"], "Bearer \(token)")
    }

    func testDeltaPageCarriesSinceSeq() async throws {
        let standIn = try makeStandIn()
        let token = "pkp_" + String(repeating: "B", count: 43)
        standIn.setTokenOverride(token)
        let browser = StandInBrowser(server: standIn)
        let flow = SignInFlow(base: standIn.base, session: standIn.guardedSession())
        _ = try await flow.run(authenticator: browser)

        let api = PikaAPI(base: standIn.base, token: token, session: standIn.guardedSession())
        _ = try await api.fetchAttentionPage(AttentionListRequest(sinceSeq: 42, limit: 200))
        let listRequest = try XCTUnwrap(standIn.recordedRequests().last { $0.url.path == "/u/alice/api/v1/attention" })
        XCTAssertEqual(listRequest.query["sinceSeq"], "42")
    }

    func testDeniedSignInReturnsWithoutExchanging() async throws {
        let standIn = try makeStandIn()
        let browser = StandInBrowser(server: standIn, approve: false)
        let flow = SignInFlow(base: standIn.base, session: standIn.guardedSession())
        do {
            _ = try await flow.run(authenticator: browser)
            XCTFail("expected denied")
        } catch let error as SignInError {
            XCTAssertEqual(error, .denied)
        }
        let requests = standIn.recordedRequests()
        XCTAssertTrue(requests.contains { $0.url.path == "/u/alice/auth/client/authorize" })
        XCTAssertFalse(requests.contains { $0.url.path == "/u/alice/auth/clients/token" })
    }

    func testStateMismatchRefusesBeforeExchange() async throws {
        let standIn = try makeStandIn()
        let browser = StandInBrowser(server: standIn) { callback in
            URL(string: callback.absoluteString.replacingOccurrences(of: "state=", with: "state=wrong"))!
        }
        let flow = SignInFlow(base: standIn.base, session: standIn.guardedSession())
        do {
            _ = try await flow.run(authenticator: browser)
            XCTFail("expected state mismatch")
        } catch let error as SignInError {
            XCTAssertEqual(error, .stateMismatch)
        }
        let requests = standIn.recordedRequests()
        XCTAssertFalse(requests.contains { $0.url.path == "/u/alice/auth/clients/token" })
    }

    func testOtherHostCallbackIsRefusedBeforeExchange() async throws {
        let standIn = try makeStandIn()
        let browser = StandInBrowser(server: standIn) { callback in
            URL(string: callback.absoluteString.replacingOccurrences(of: "dev.pika.ios:/callback", with: "dev.pika.ios://evil/callback"))!
        }
        let flow = SignInFlow(base: standIn.base, session: standIn.guardedSession())
        do {
            _ = try await flow.run(authenticator: browser)
            XCTFail("expected callback rejection")
        } catch let error as SignInError {
            XCTAssertEqual(error, .callbackRejected)
        }
        let requests = standIn.recordedRequests()
        XCTAssertFalse(requests.contains { $0.url.path == "/u/alice/auth/clients/token" })
    }

    func testTokenExchangeErrorIsReported() async throws {
        let standIn = try makeStandIn()
        standIn.setTokenFailure(status: 400, code: "invalid_grant")
        let browser = StandInBrowser(server: standIn)
        let flow = SignInFlow(base: standIn.base, session: standIn.guardedSession())
        do {
            _ = try await flow.run(authenticator: browser)
            XCTFail("expected exchange failure")
        } catch let error as SignInError {
            XCTAssertEqual(error, .tokenExchangeFailed(status: 400, code: "invalid_grant"))
        }
    }

    func testFullTokenFromAnOlderServerIsRejected() async throws {
        let standIn = try makeStandIn()
        standIn.setTokenOverride("pko_" + String(repeating: "A", count: 43))
        let browser = StandInBrowser(server: standIn)
        let flow = SignInFlow(base: standIn.base, session: standIn.guardedSession())
        do {
            _ = try await flow.run(authenticator: browser)
            XCTFail("expected invalid token")
        } catch let error as SignInError {
            XCTAssertEqual(error, .invalidToken)
        }
    }

    func testCrossHostRedirectOnExchangeIsRefused() async throws {
        let standIn = try makeStandIn()
        let evil = StandInServer(
            host: "evil-\(UUID().uuidString.lowercased()).test",
            fixture: try StandInFixtures.data("attention-list.json")
        )
        standIn.setTokenRedirect(to: "https://\(evil.host)/steal")
        let browser = StandInBrowser(server: standIn)
        let flow = SignInFlow(base: standIn.base, session: standIn.guardedSession())
        do {
            _ = try await flow.run(authenticator: browser)
            XCTFail("expected redirect refusal")
        } catch let error as SignInError {
            XCTAssertEqual(error, .redirectRefused)
        }
        XCTAssertTrue(evil.recordedRequests().isEmpty, "another host must never receive the exchange")
    }

    func testListErrorsAndTokenNeverAppearsInErrors() async throws {
        let standIn = try makeStandIn()
        let token = "pkp_" + String(repeating: "C", count: 43)
        standIn.setTokenOverride(token)
        let browser = StandInBrowser(server: standIn)
        let flow = SignInFlow(base: standIn.base, session: standIn.guardedSession())
        let issued = try await flow.run(authenticator: browser)
        XCTAssertEqual(issued, token)

        let api = PikaAPI(base: standIn.base, token: token, session: standIn.guardedSession())
        standIn.setAttentionStatus(500)
        do {
            _ = try await api.fetchAttentionPage(AttentionListRequest(sinceSeq: nil, limit: 200))
            XCTFail("expected http error")
        } catch let error as PikaAPIError {
            XCTAssertEqual(error, .http(status: 500, code: "standin_error"))
            XCTAssertFalse(String(describing: error).contains(token))
        }

        standIn.setAttentionStatus(401)
        do {
            _ = try await api.fetchAttentionPage(AttentionListRequest(sinceSeq: nil, limit: 200))
            XCTFail("expected unauthorized")
        } catch let error as PikaAPIError {
            XCTAssertEqual(error, .unauthorized)
            XCTAssertFalse(String(describing: error).contains(token))
        }
    }

    func testTokenSaveFailureRemovesTheServerEntryWhenConfirmed() async throws {
        let standIn = try makeStandIn()
        let token = "pkp_" + String(repeating: "F", count: 43)
        standIn.setTokenOverride(token)
        let browser = StandInBrowser(server: standIn)
        let flow = SignInFlow(base: standIn.base, session: standIn.guardedSession())
        let issued = try await flow.run(authenticator: browser)
        XCTAssertEqual(issued, token)

        let keychain = MemoryKeychain()
        keychain.setWriteFailure(KeychainError(status: -34018))
        let tokens = TokenStore(backend: keychain)
        let result = await SignInStorage.save(
            token: token,
            for: standIn.base,
            tokenStore: tokens,
            session: standIn.guardedSession()
        )
        XCTAssertEqual(result, SignInStorageResult(saved: false, removedFromServer: true))
        XCTAssertNil(try tokens.token(for: standIn.base))

        let deletes = standIn.recordedRequests().filter {
            $0.method == "DELETE" && $0.url.path == "/u/alice/api/v1/auth/clients/self"
        }
        XCTAssertEqual(deletes.count, 1)
        XCTAssertEqual(deletes.first?.headers["Authorization"], "Bearer \(token)")

        let api = PikaAPI(base: standIn.base, token: token, session: standIn.guardedSession())
        do {
            _ = try await api.fetchAttentionPage(AttentionListRequest(sinceSeq: nil, limit: 200))
            XCTFail("the new server entry must be removed")
        } catch let error as PikaAPIError {
            XCTAssertEqual(error, .unauthorized)
        }
    }

    func testTokenSaveFailureReportsUnconfirmedRemoval() async throws {
        let standIn = try makeStandIn()
        let token = "pkp_" + String(repeating: "H", count: 43)
        standIn.setTokenOverride(token)
        let browser = StandInBrowser(server: standIn)
        let flow = SignInFlow(base: standIn.base, session: standIn.guardedSession())
        _ = try await flow.run(authenticator: browser)
        standIn.setRevokeStatus(500)

        let keychain = MemoryKeychain()
        keychain.setWriteFailure(KeychainError(status: -34018))
        let tokens = TokenStore(backend: keychain)
        let result = await SignInStorage.save(
            token: token,
            for: standIn.base,
            tokenStore: tokens,
            session: standIn.guardedSession()
        )
        XCTAssertEqual(result, SignInStorageResult(saved: false, removedFromServer: false))
        XCTAssertNil(try tokens.token(for: standIn.base))

        let deletes = standIn.recordedRequests().filter {
            $0.method == "DELETE" && $0.url.path == "/u/alice/api/v1/auth/clients/self"
        }
        XCTAssertEqual(deletes.count, 1)
        XCTAssertEqual(deletes.first?.headers["Authorization"], "Bearer \(token)")

        let api = PikaAPI(base: standIn.base, token: token, session: standIn.guardedSession())
        let page = try await api.fetchAttentionPage(AttentionListRequest(sinceSeq: nil, limit: 200))
        XCTAssertEqual(page.items.count, 5, "the unconfirmed removal leaves the entry on the server")
    }

    func testSignOutRevokesAndDeletesTokenAndDrafts() async throws {
        let standIn = try makeStandIn()
        let token = "pkp_" + String(repeating: "D", count: 43)
        standIn.setTokenOverride(token)
        let browser = StandInBrowser(server: standIn)
        let flow = SignInFlow(base: standIn.base, session: standIn.guardedSession())
        _ = try await flow.run(authenticator: browser)

        let keychain = MemoryKeychain()
        let tokens = TokenStore(backend: keychain)
        try tokens.save(token: token, for: standIn.base)
        let drafts = MemoryDraftStore()
        try drafts.save("two languages", for: standIn.base, itemId: "item-1")
        XCTAssertEqual(try tokens.token(for: standIn.base), token)

        let result = await SignOutFlow.run(
            address: standIn.base,
            token: token,
            tokenStore: tokens,
            draftStore: drafts,
            session: standIn.guardedSession()
        )
        XCTAssertEqual(
            result,
            SignOutResult(remoteRevoked: true, localTokenDeleted: true, localDraftsDeleted: true)
        )
        XCTAssertTrue(result.messages.isEmpty)
        XCTAssertFalse(result.hasLocalFailure)
        XCTAssertNil(try tokens.token(for: standIn.base))
        XCTAssertEqual(try drafts.drafts(for: standIn.base), [:])

        let api = PikaAPI(base: standIn.base, token: token, session: standIn.guardedSession())
        do {
            _ = try await api.fetchAttentionPage(AttentionListRequest(sinceSeq: nil, limit: 200))
            XCTFail("the token must be revoked on the server")
        } catch let error as PikaAPIError {
            XCTAssertEqual(error, .unauthorized)
        }
    }

    func testSignOutDeletesLocallyWhenTheServerFails() async throws {
        let standIn = try makeStandIn()
        let token = "pkp_" + String(repeating: "E", count: 43)
        standIn.setTokenOverride(token)
        let browser = StandInBrowser(server: standIn)
        let flow = SignInFlow(base: standIn.base, session: standIn.guardedSession())
        _ = try await flow.run(authenticator: browser)
        standIn.setRevokeStatus(500)

        let keychain = MemoryKeychain()
        let tokens = TokenStore(backend: keychain)
        try tokens.save(token: token, for: standIn.base)
        let drafts = MemoryDraftStore()
        try drafts.save("keep? no", for: standIn.base, itemId: "item-1")

        let result = await SignOutFlow.run(
            address: standIn.base,
            token: token,
            tokenStore: tokens,
            draftStore: drafts,
            session: standIn.guardedSession()
        )
        XCTAssertEqual(
            result,
            SignOutResult(remoteRevoked: false, localTokenDeleted: true, localDraftsDeleted: true)
        )
        XCTAssertEqual(result.messages, ["Remove this phone in Settings on the web"])
        XCTAssertFalse(result.hasLocalFailure)
        XCTAssertNil(try tokens.token(for: standIn.base))
        XCTAssertEqual(try drafts.drafts(for: standIn.base), [:])
    }

    func testSignOutAttemptsBothLocalDeletesWhenTokenDeleteFails() async throws {
        let standIn = try makeStandIn()
        let token = "pkp_" + String(repeating: "G", count: 43)
        standIn.setTokenOverride(token)
        let browser = StandInBrowser(server: standIn)
        let flow = SignInFlow(base: standIn.base, session: standIn.guardedSession())
        _ = try await flow.run(authenticator: browser)

        let keychain = MemoryKeychain()
        let tokens = TokenStore(backend: keychain)
        try tokens.save(token: token, for: standIn.base)
        keychain.setDeleteFailure(KeychainError(status: -34018))
        let drafts = ScriptedDraftStore()
        try drafts.save("draft", for: standIn.base, itemId: "item-1")

        let result = await SignOutFlow.run(
            address: standIn.base,
            token: token,
            tokenStore: tokens,
            draftStore: drafts,
            session: standIn.guardedSession()
        )
        XCTAssertEqual(
            result,
            SignOutResult(remoteRevoked: true, localTokenDeleted: false, localDraftsDeleted: true)
        )
        XCTAssertEqual(result.messages, ["Could not remove the sign-in from this iPhone"])
        XCTAssertTrue(result.hasLocalFailure)
        XCTAssertEqual(keychain.deleteCount(for: standIn.base.baseString), 1)
        XCTAssertEqual(try tokens.token(for: standIn.base), token)
        XCTAssertEqual(drafts.deleteAllCount, 1, "drafts must still be deleted")
        XCTAssertEqual(drafts.storedDrafts(for: standIn.base), [:])
    }

    func testSignOutAttemptsBothLocalDeletesWhenDraftDeleteFails() async throws {
        let standIn = try makeStandIn()
        let token = "pkp_" + String(repeating: "I", count: 43)
        standIn.setTokenOverride(token)
        let browser = StandInBrowser(server: standIn)
        let flow = SignInFlow(base: standIn.base, session: standIn.guardedSession())
        _ = try await flow.run(authenticator: browser)

        let keychain = MemoryKeychain()
        let tokens = TokenStore(backend: keychain)
        try tokens.save(token: token, for: standIn.base)
        let drafts = ScriptedDraftStore()
        try drafts.save("draft", for: standIn.base, itemId: "item-1")
        drafts.failDeleteAll(TestFailure())

        let result = await SignOutFlow.run(
            address: standIn.base,
            token: token,
            tokenStore: tokens,
            draftStore: drafts,
            session: standIn.guardedSession()
        )
        XCTAssertEqual(
            result,
            SignOutResult(remoteRevoked: true, localTokenDeleted: true, localDraftsDeleted: false)
        )
        XCTAssertEqual(result.messages, ["Could not remove saved answers from this iPhone"])
        XCTAssertTrue(result.hasLocalFailure)
        XCTAssertNil(try tokens.token(for: standIn.base))
        XCTAssertEqual(keychain.deleteCount(for: standIn.base.baseString), 1)
        XCTAssertEqual(drafts.deleteAllCount, 1)
        XCTAssertEqual(drafts.storedDrafts(for: standIn.base), ["item-1": "draft"])
    }

    func testSignOutReportsEveryFailure() async throws {
        let standIn = try makeStandIn()
        let token = "pkp_" + String(repeating: "J", count: 43)
        standIn.setTokenOverride(token)
        let browser = StandInBrowser(server: standIn)
        let flow = SignInFlow(base: standIn.base, session: standIn.guardedSession())
        _ = try await flow.run(authenticator: browser)
        standIn.setRevokeStatus(500)

        let keychain = MemoryKeychain()
        let tokens = TokenStore(backend: keychain)
        try tokens.save(token: token, for: standIn.base)
        keychain.setDeleteFailure(KeychainError(status: -34018))
        let drafts = ScriptedDraftStore()
        try drafts.save("draft", for: standIn.base, itemId: "item-1")
        drafts.failDeleteAll(TestFailure())

        let result = await SignOutFlow.run(
            address: standIn.base,
            token: token,
            tokenStore: tokens,
            draftStore: drafts,
            session: standIn.guardedSession()
        )
        XCTAssertEqual(
            result,
            SignOutResult(remoteRevoked: false, localTokenDeleted: false, localDraftsDeleted: false)
        )
        XCTAssertEqual(result.messages, [
            "Remove this phone in Settings on the web",
            "Could not remove the sign-in from this iPhone",
            "Could not remove saved answers from this iPhone",
        ])
        XCTAssertTrue(result.hasLocalFailure)
        XCTAssertEqual(keychain.deleteCount(for: standIn.base.baseString), 1)
        XCTAssertEqual(drafts.deleteAllCount, 1)
    }

    func testWebAuthSessionIsEphemeral() throws {
        let url = try XCTUnwrap(URL(string: "https://pika.example.com/auth/client/authorize"))
        let session = WebAuthSessionPolicy.makeSession(
            url: url,
            callbackScheme: SignInFlow.callbackScheme
        ) { _, _ in }
        XCTAssertTrue(session.prefersEphemeralWebBrowserSession)
    }
}
