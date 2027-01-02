import Foundation
@testable import PikaKit

struct StandInResponse: Sendable {
    let status: Int
    let headers: [String: String]
    let body: Data

    static func json(_ status: Int, _ object: Any) -> StandInResponse {
        let data = try! JSONSerialization.data(withJSONObject: object)
        return StandInResponse(
            status: status,
            headers: ["Content-Type": "application/json", "Cache-Control": "no-store"],
            body: data
        )
    }
}

struct StandInRecordedRequest: Sendable {
    let method: String
    let url: URL
    let headers: [String: String]
    let body: Data

    var query: [String: String] {
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        return Dictionary(items.map { ($0.name, $0.value ?? "") }, uniquingKeysWith: { first, _ in first })
    }

    var jsonBody: [String: Any] {
        (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] ?? [:]
    }

    var formBody: [String: String] {
        let text = String(data: body, encoding: .utf8) ?? ""
        var result: [String: String] = [:]
        for pair in text.split(separator: "&") {
            let parts = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            let key = String(parts.first ?? "").removingPercentEncoding ?? ""
            let value = String(parts.dropFirst().first ?? "").removingPercentEncoding ?? ""
            result[key] = value
        }
        return result
    }
}

/// A small local stand-in that speaks the section B contract: authorize GET/POST, token exchange,
/// attention list with a phone bearer, and self revoke. Used only by the Mac tests.
final class StandInServer: @unchecked Sendable {
    let host: String
    let basePath: String
    let base: ServerAddress
    let session: URLSession

    private let lock = NSLock()
    private var requests: [StandInRecordedRequest] = []
    private var pendingChallenge: String?
    private var pendingRedirect: String?
    private var pendingState: String?
    private var pendingClientName: String?
    private var pendingCSRF: String?
    private var issuedCode: String?
    private var issuedCodeUsed = false
    private var currentToken: String?
    private var revoked = false
    private var attentionData: Data
    private var attentionStatus = 200
    private var tokenRedirectTo: String?
    private var tokenStatusOverride: Int?
    private var tokenErrorCode: String?
    private var revokeStatus = 200
    private var authorizeDenied = false
    private var tokenOverride: String?
    private var itemHandler: ((String, StandInRecordedRequest) -> StandInResponse)?
    private var resolveHandler: ((String, StandInRecordedRequest) -> StandInResponse)?

    init(host: String, basePath: String = "", fixture: Data) {
        self.host = host
        self.basePath = basePath
        self.base = try! ServerAddress.parse("https://\(host)\(basePath)")
        self.attentionData = fixture
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StandInURLProtocol.self]
        self.session = URLSession(configuration: configuration)
        StandInRegistry.register(self)
    }

    deinit {
        StandInRegistry.unregister(host: host, server: self)
    }

    func recordedRequests() -> [StandInRecordedRequest] {
        lock.lock()
        defer { lock.unlock() }
        return requests
    }

    func setAttentionStatus(_ status: Int) {
        lock.lock()
        self.attentionStatus = status
        lock.unlock()
    }

    func setAttentionData(_ data: Data) {
        lock.lock()
        self.attentionData = data
        lock.unlock()
    }

    func setTokenRedirect(to url: String?) {
        lock.lock()
        self.tokenRedirectTo = url
        lock.unlock()
    }

    func setTokenFailure(status: Int, code: String?) {
        lock.lock()
        self.tokenStatusOverride = status
        self.tokenErrorCode = code
        lock.unlock()
    }

    func setRevokeStatus(_ status: Int) {
        lock.lock()
        self.revokeStatus = status
        lock.unlock()
    }

    func setTokenOverride(_ token: String?) {
        lock.lock()
        self.tokenOverride = token
        lock.unlock()
    }

    func setItemHandler(_ handler: ((String, StandInRecordedRequest) -> StandInResponse)?) {
        lock.lock()
        self.itemHandler = handler
        lock.unlock()
    }

    func setResolveHandler(_ handler: ((String, StandInRecordedRequest) -> StandInResponse)?) {
        lock.lock()
        self.resolveHandler = handler
        lock.unlock()
    }

    /// A session that goes through the stand-in and refuses cross-host redirects like the app.
    func guardedSession() -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StandInURLProtocol.self]
        let guardDelegate = SameHostRedirectGuard(host: base.host, port: base.port)
        return URLSession(configuration: configuration, delegate: guardDelegate, delegateQueue: nil)
    }

    func currentTokenValue() -> String? {
        lock.lock()
        defer { lock.unlock() }
        return currentToken
    }

    func handle(_ request: URLRequest) -> StandInResponse {
        let url = request.url!
        let method = request.method
        let body = StandInURLProtocol.bodyData(from: request)
        let headers = request.allHTTPHeaderFields ?? [:]
        let recorded = StandInRecordedRequest(method: method, url: url, headers: headers, body: body)
        lock.lock()
        requests.append(recorded)
        lock.unlock()

        let encodedPath = URLComponents(url: url, resolvingAgainstBaseURL: false)?.percentEncodedPath ?? url.path
        guard encodedPath.hasPrefix(basePath) else {
            return StandInResponse.json(404, ["error": "not_found"])
        }
        let relative = String(encodedPath.dropFirst(basePath.count))
        switch (method, relative) {
        case ("GET", "/auth/client/authorize"):
            return handleAuthorizeGet(url: url)
        case ("POST", "/auth/client/authorize"):
            return handleAuthorizePost(body: body)
        case ("POST", "/auth/clients/token"):
            return handleTokenExchange(body: body)
        case ("GET", "/api/v1/attention"):
            return handleAttention(request: recorded)
        case ("DELETE", "/api/v1/auth/clients/self"):
            return handleRevoke(headers: headers)
        default:
            if relative.hasPrefix("/api/v1/attention/") {
                let tail = String(relative.dropFirst("/api/v1/attention/".count))
                if method == "GET", !tail.isEmpty, !tail.contains("/") {
                    let decoded = tail.removingPercentEncoding ?? tail
                    return handleItemDetail(id: decoded, request: recorded)
                }
                if method == "POST", tail.hasSuffix("/resolve") {
                    let rawId = String(tail.dropLast("/resolve".count))
                    if !rawId.isEmpty, !rawId.contains("/") {
                        let decoded = rawId.removingPercentEncoding ?? rawId
                        return handleItemResolve(id: decoded, request: recorded)
                    }
                }
            }
            return StandInResponse.json(404, ["error": "not_found"])
        }
    }

    private func handleItemDetail(id: String, request: StandInRecordedRequest) -> StandInResponse {
        lock.lock()
        let auth = request.headers["Authorization"] ?? request.headers["authorization"] ?? ""
        let token = currentToken
        let isRevoked = revoked
        let handler = itemHandler
        lock.unlock()
        guard let token, !isRevoked, auth == "Bearer \(token)" else {
            return StandInResponse.json(401, ["error": "unauthorized"])
        }
        guard let handler else {
            return StandInResponse.json(404, ["error": "not_found"])
        }
        return handler(id, request)
    }

    private func handleItemResolve(id: String, request: StandInRecordedRequest) -> StandInResponse {
        lock.lock()
        let auth = request.headers["Authorization"] ?? request.headers["authorization"] ?? ""
        let token = currentToken
        let isRevoked = revoked
        let handler = resolveHandler
        lock.unlock()
        guard let token, !isRevoked, auth == "Bearer \(token)" else {
            return StandInResponse.json(401, ["error": "unauthorized"])
        }
        guard let handler else {
            return StandInResponse.json(404, ["error": "not_found"])
        }
        return handler(id, request)
    }

    private func handleAuthorizeGet(url: URL) -> StandInResponse {
        let components = URLComponents(url: url, resolvingAgainstBaseURL: false)
        let query = Dictionary(
            (components?.queryItems ?? []).map { ($0.name, $0.value ?? "") },
            uniquingKeysWith: { first, _ in first }
        )
        guard let redirect = query["redirect_uri"], redirect == SignInFlow.redirectURI else {
            return StandInResponse.json(400, ["error": "invalid_redirect_uri"])
        }
        guard let challenge = query["code_challenge"], challenge.count == 43,
              query["code_challenge_method"] == "S256"
        else {
            return StandInResponse.json(400, ["error": "invalid_request"])
        }
        guard let state = query["state"], !state.isEmpty else {
            return StandInResponse.json(400, ["error": "invalid_request"])
        }
        let clientName = query["client_name"].flatMap { $0.isEmpty ? nil : $0 } ?? "CLI Client"
        let csrf = "csrf_test_token"
        lock.lock()
        pendingChallenge = challenge
        pendingRedirect = redirect
        pendingState = state
        pendingClientName = clientName
        pendingCSRF = csrf
        lock.unlock()

        let action = basePath + "/auth/client/authorize"
        let html = """
        <!doctype html><html><head><meta charset="utf-8"><title>Authorize Client</title></head>
        <body><h1>Allow Pika for iPhone?</h1>
        <form method="POST" action="\(action)">
        <input type="hidden" name="csrf_token" value="\(csrf)">
        <input type="hidden" name="response_type" value="code">
        <input type="hidden" name="redirect_uri" value="\(redirect)">
        <input type="hidden" name="code_challenge" value="\(challenge)">
        <input type="hidden" name="code_challenge_method" value="S256">
        <input type="hidden" name="client_name" value="\(escapeHTML(clientName))">
        <input type="hidden" name="state" value="\(escapeHTML(state))">
        <button type="submit" name="approve" value="1">Allow</button>
        <button type="submit" name="approve" value="0">Deny</button>
        </form></body></html>
        """
        return StandInResponse(
            status: 200,
            headers: ["Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store"],
            body: Data(html.utf8)
        )
    }

    private func handleAuthorizePost(body: Data) -> StandInResponse {
        let text = String(data: body, encoding: .utf8) ?? ""
        var fields: [String: String] = [:]
        for pair in text.split(separator: "&") {
            let parts = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            let key = String(parts.first ?? "").removingPercentEncoding ?? ""
            let value = String(parts.dropFirst().first ?? "").removingPercentEncoding ?? ""
            fields[key] = value
        }
        lock.lock()
        let csrf = pendingCSRF
        let redirect = pendingRedirect
        let state = pendingState
        let clientName = pendingClientName
        let approved = fields["approve"] == "1"
        if approved {
            let code = "code_standin_1"
            issuedCode = code
            issuedCodeUsed = false
            authorizeDenied = false
            lock.unlock()
            var callback = "\(SignInFlow.redirectURI)?code=\(code)"
            if let state { callback += "&state=\(state)" }
            return StandInResponse(status: 302, headers: ["Location": callback], body: Data())
        }
        authorizeDenied = true
        lock.unlock()
        var callback = "\(SignInFlow.redirectURI)?error=access_denied"
        if let state { callback += "&state=\(state)" }
        _ = csrf
        _ = redirect
        _ = clientName
        return StandInResponse(status: 302, headers: ["Location": callback], body: Data())
    }

    private func handleTokenExchange(body: Data) -> StandInResponse {
        let json = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] ?? [:]
        lock.lock()
        let redirectTo = tokenRedirectTo
        let statusOverride = tokenStatusOverride
        let errorCode = tokenErrorCode
        lock.unlock()
        if let redirectTo {
            return StandInResponse(status: 302, headers: ["Location": redirectTo], body: Data())
        }
        if let statusOverride {
            return StandInResponse.json(statusOverride, ["error": errorCode ?? "invalid_grant"])
        }
        guard let code = json["code"] as? String,
              let redirect = json["redirect_uri"] as? String,
              let verifier = json["code_verifier"] as? String
        else {
            return StandInResponse.json(400, ["error": "invalid_request"])
        }
        lock.lock()
        defer { lock.unlock() }
        guard let expectedCode = issuedCode, !issuedCodeUsed, code == expectedCode,
              let expectedRedirect = pendingRedirect, redirect == expectedRedirect,
              let challenge = pendingChallenge,
              verifier.count >= 43, verifier.count <= 128,
              PKCE.challenge(for: verifier) == challenge
        else {
            return StandInResponse.json(400, ["error": "invalid_grant"])
        }
        issuedCodeUsed = true
        let token = tokenOverride ?? ("pkp_" + PKCE.base64URL(PKCE.randomBytes(32)))
        currentToken = token
        revoked = false
        let name = pendingClientName ?? SignInFlow.clientName
        return StandInResponse.json(200, ["id": "tok_standin", "name": name, "token": token])
    }

    private func handleAttention(request: StandInRecordedRequest) -> StandInResponse {
        lock.lock()
        defer { lock.unlock() }
        let auth = request.headers["Authorization"] ?? request.headers["authorization"] ?? ""
        guard let token = currentToken, !revoked, auth == "Bearer \(token)" else {
            return StandInResponse.json(401, ["error": "unauthorized"])
        }
        if attentionStatus != 200 {
            return StandInResponse.json(attentionStatus, ["error": "standin_error"])
        }
        return StandInResponse(
            status: 200,
            headers: ["Content-Type": "application/json", "Cache-Control": "no-store"],
            body: attentionData
        )
    }

    private func handleRevoke(headers: [String: String]) -> StandInResponse {
        lock.lock()
        defer { lock.unlock() }
        let auth = headers["Authorization"] ?? headers["authorization"] ?? ""
        guard let token = currentToken, !revoked, auth == "Bearer \(token)" else {
            return StandInResponse.json(401, ["error": "unauthorized"])
        }
        if revokeStatus != 200 {
            return StandInResponse.json(revokeStatus, ["error": "internal_error"])
        }
        revoked = true
        return StandInResponse.json(200, ["ok": true])
    }

    private func escapeHTML(_ text: String) -> String {
        text
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "\"", with: "&quot;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
    }
}

private enum StandInRegistry {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var servers: [String: StandInServer] = [:]

    static func register(_ server: StandInServer) {
        lock.lock()
        servers[server.host] = server
        lock.unlock()
    }

    static func unregister(host: String, server: StandInServer) {
        lock.lock()
        if servers[host] === server {
            servers.removeValue(forKey: host)
        }
        lock.unlock()
    }

    static func server(for host: String) -> StandInServer? {
        lock.lock()
        defer { lock.unlock() }
        return servers[host.lowercased()]
    }
}

final class StandInURLProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let url = request.url, let host = url.host?.lowercased() else {
            client?.urlProtocol(self, didFailWithError: URLError(.badURL))
            return
        }
        guard let server = StandInRegistry.server(for: host) else {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotFindHost))
            return
        }
        let result = server.handle(request)
        let response = HTTPURLResponse(
            url: url,
            statusCode: result.status,
            httpVersion: "HTTP/1.1",
            headerFields: result.headers
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        if !result.body.isEmpty {
            client?.urlProtocol(self, didLoad: result.body)
        }
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}

    static func bodyData(from request: URLRequest) -> Data {
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { return Data() }
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let read = stream.read(&buffer, maxLength: buffer.count)
            if read <= 0 { break }
            data.append(buffer, count: read)
        }
        return data
    }
}

extension URLRequest {
    var method: String {
        httpMethod ?? "GET"
    }
}

/// A stand-in browser for `ASWebAuthenticationSession`: fetches the consent page, submits the
/// form with Allow or Deny, and returns the custom-scheme callback URL.
final class StandInBrowser: WebAuthenticating, @unchecked Sendable {
    private let session: URLSession
    private let approve: Bool
    private let overrideCallback: ((URL) -> URL)?

    init(server: StandInServer, approve: Bool = true, overrideCallback: ((URL) -> URL)? = nil) {
        self.approve = approve
        self.overrideCallback = overrideCallback
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StandInURLProtocol.self]
        self.session = URLSession(configuration: configuration, delegate: NoRedirectDelegate(), delegateQueue: nil)
    }

    @MainActor
    func authenticate(url: URL, callbackScheme: String) async throws -> URL {
        let (htmlData, response) = try await session.data(from: url)
        guard let http = response as? HTTPURLResponse, http.statusCode == 200,
              let html = String(data: htmlData, encoding: .utf8)
        else {
            throw SignInError.authorizationFailed("authorize_get_failed")
        }
        let action = try Self.firstMatch(in: html, pattern: "action=\"([^\"]+)\"")
        let actionURL = try XCTUnwrapURL(URL(string: action, relativeTo: url)?.absoluteURL)
        let inputs = Self.allMatches(
            in: html,
            pattern: "<input type=\"hidden\" name=\"([^\"]+)\" value=\"([^\"]*)\">"
        )
        var fields = inputs.map { (name: $0[0], value: $0[1]) }
        fields.append((name: "approve", value: approve ? "1" : "0"))
        let encoded = fields
            .map { "\(formEncode($0.name))=\(formEncode($0.value))" }
            .joined(separator: "&")
        var request = URLRequest(url: actionURL)
        request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        request.httpBody = Data(encoded.utf8)
        let (_, postResponse) = try await session.data(for: request)
        guard let postHTTP = postResponse as? HTTPURLResponse,
              (300..<400).contains(postHTTP.statusCode),
              let location = postHTTP.value(forHTTPHeaderField: "Location"),
              let callback = URL(string: location)
        else {
            throw SignInError.authorizationFailed("authorize_post_failed")
        }
        return overrideCallback?(callback) ?? callback
    }

    private func formEncode(_ value: String) -> String {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }

    private static func firstMatch(in text: String, pattern: String) throws -> String {
        let groups = allMatches(in: text, pattern: pattern)
        guard let first = groups.first?.first else {
            throw SignInError.authorizationFailed("html_parse_failed")
        }
        return first
    }

    private static func allMatches(in text: String, pattern: String) -> [[String]] {
        let regex = try! NSRegularExpression(pattern: pattern)
        let ns = text as NSString
        return regex.matches(in: text, range: NSRange(location: 0, length: ns.length)).map { match in
            (1..<match.numberOfRanges).map { index in
                ns.substring(with: match.range(at: index))
            }
        }
    }
}

private func XCTUnwrapURL(_ url: URL?) throws -> URL {
    guard let url else { throw SignInError.authorizationFailed("bad_action_url") }
    return url
}

final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

struct TestFailure: Error, Equatable {}

/// In-memory drafts with switchable failures, for storage-error tests.
final class ScriptedDraftStore: DraftStoring, @unchecked Sendable {
    private let lock = NSLock()
    private var storage: [String: [String: String]] = [:]
    private var readFailure: Error?
    private var saveFailure: Error?
    private var deleteFailure: Error?
    private var deleteAllFailure: Error?
    private var deleteAllCalls = 0

    init(initial: [String: [String: String]] = [:]) {
        storage = initial
    }

    func failReads(_ error: Error?) {
        lock.lock()
        readFailure = error
        lock.unlock()
    }

    func failSaves(_ error: Error?) {
        lock.lock()
        saveFailure = error
        lock.unlock()
    }

    func failDeletes(_ error: Error?) {
        lock.lock()
        deleteFailure = error
        lock.unlock()
    }

    func failDeleteAll(_ error: Error?) {
        lock.lock()
        deleteAllFailure = error
        lock.unlock()
    }

    var deleteAllCount: Int {
        lock.lock()
        defer { lock.unlock() }
        return deleteAllCalls
    }

    func drafts(for address: ServerAddress) throws -> [String: String] {
        lock.lock()
        defer { lock.unlock() }
        if let readFailure { throw readFailure }
        return storage[address.baseString] ?? [:]
    }

    func save(_ text: String, for address: ServerAddress, itemId: String) throws {
        lock.lock()
        defer { lock.unlock() }
        if let saveFailure { throw saveFailure }
        var entries = storage[address.baseString] ?? [:]
        if text.isEmpty {
            entries.removeValue(forKey: itemId)
        } else {
            entries[itemId] = text
        }
        storage[address.baseString] = entries
    }

    func delete(for address: ServerAddress, itemId: String) throws {
        lock.lock()
        defer { lock.unlock() }
        if let deleteFailure { throw deleteFailure }
        storage[address.baseString]?.removeValue(forKey: itemId)
    }

    func deleteAll(for address: ServerAddress) throws {
        lock.lock()
        defer { lock.unlock() }
        deleteAllCalls += 1
        if let deleteAllFailure { throw deleteAllFailure }
        storage.removeValue(forKey: address.baseString)
    }

    func storedDrafts(for address: ServerAddress) -> [String: String] {
        lock.lock()
        defer { lock.unlock() }
        return storage[address.baseString] ?? [:]
    }
}

enum StandInFixtures {
    static var directory: URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("docs/specs/phone", isDirectory: true)
    }

    static func data(_ name: String) throws -> Data {
        try Data(contentsOf: directory.appendingPathComponent(name))
    }
}
