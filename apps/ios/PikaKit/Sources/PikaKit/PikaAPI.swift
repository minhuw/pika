import Foundation

public enum PikaAPIError: Error, Equatable, Sendable {
    case unauthorized
    case offline
    case redirected
    case invalidResponse
    case http(
        status: Int,
        code: String?,
        state: String? = nil,
        reason: String? = nil,
        message: String? = nil,
        item: AttentionItem? = nil
    )
    case transport(Int)
}

/// Reply to `POST /api/v1/attention/:id/resolve` with `{"action": "approve"}`.
public enum ApproveResult: Equatable, Sendable {
    case settled(ApproveReply)
    case executing(ApproveReply)
}

/// Ephemeral HTTP: no cache, no cookies, and redirects to another host are refused.
public enum PikaHTTP {
    public static func makeSession(base: ServerAddress) -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.urlCache = nil
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCredentialStorage = nil
        configuration.timeoutIntervalForRequest = 20
        configuration.timeoutIntervalForResource = 60
        let guardDelegate = SameHostRedirectGuard(host: base.host, port: base.port)
        return URLSession(configuration: configuration, delegate: guardDelegate, delegateQueue: nil)
    }

    public static func isOffline(_ error: URLError) -> Bool {
        switch error.code {
        case .notConnectedToInternet, .networkConnectionLost, .dataNotAllowed, .internationalRoamingOff:
            return true
        default:
            return false
        }
    }

    public static func errorCode(from data: Data) -> String? {
        errorBody(from: data)?.error
    }

    public static func errorBody(from data: Data) -> PhoneErrorReply? {
        try? JSONDecoder().decode(PhoneErrorReply.self, from: data)
    }
}

final class SameHostRedirectGuard: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    private let host: String
    private let port: Int?

    init(host: String, port: Int?) {
        self.host = host
        self.port = port
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        guard let url = request.url,
              url.scheme?.lowercased() == "https",
              url.host?.lowercased() == host,
              (url.port == 443 ? nil : url.port) == port
        else {
            completionHandler(nil)
            return
        }
        completionHandler(request)
    }
}

public struct PikaAPI: Sendable {
    public let base: ServerAddress
    private let token: String
    private let session: URLSession

    public init(base: ServerAddress, token: String, session: URLSession? = nil) {
        self.base = base
        self.token = token
        self.session = session ?? PikaHTTP.makeSession(base: base)
    }

    public func fetchAttentionPage(_ request: AttentionListRequest) async throws -> AttentionListResponse {
        var components = URLComponents(
            url: base.appending(path: "api/v1/attention"),
            resolvingAgainstBaseURL: false
        )!
        var query = [
            URLQueryItem(name: "state", value: "open"),
            URLQueryItem(name: "limit", value: String(request.limit)),
        ]
        if let sinceSeq = request.sinceSeq {
            query.append(URLQueryItem(name: "sinceSeq", value: String(sinceSeq)))
        }
        components.queryItems = query
        var urlRequest = URLRequest(url: components.url!)
        urlRequest.httpMethod = "GET"
        urlRequest.cachePolicy = .reloadIgnoringLocalCacheData
        urlRequest.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        urlRequest.setValue("application/json", forHTTPHeaderField: "Accept")

        let (data, http) = try await send(urlRequest)
        guard (200..<300).contains(http.statusCode) else {
            if http.statusCode == 401 { throw PikaAPIError.unauthorized }
            throw PikaAPIError.http(status: http.statusCode, code: PikaHTTP.errorCode(from: data))
        }
        do {
            return try JSONDecoder().decode(AttentionListResponse.self, from: data)
        } catch {
            throw PikaAPIError.invalidResponse
        }
    }

    /// `GET /api/v1/attention/:id` (section D).
    public func fetchAttentionItem(id: String) async throws -> AttentionItemDetailResponse {
        var request = URLRequest(url: base.appending(pathSegments: ["api", "v1", "attention", id]))
        request.httpMethod = "GET"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")

        let (data, http) = try await send(request)
        guard (200..<300).contains(http.statusCode) else {
            throw Self.httpError(status: http.statusCode, data: data)
        }
        do {
            return try JSONDecoder().decode(AttentionItemDetailResponse.self, from: data)
        } catch {
            throw PikaAPIError.invalidResponse
        }
    }

    /// `POST /api/v1/attention/:id/resolve` with `{"action": "deny"}`.
    public func denyApproval(id: String) async throws -> DenyReply {
        var request = URLRequest(
            url: base.appending(pathSegments: ["api", "v1", "attention", id, "resolve"])
        )
        request.httpMethod = "POST"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.httpBody = try JSONSerialization.data(
            withJSONObject: ["action": "deny"],
            options: [.sortedKeys]
        )

        let (data, http) = try await send(request)
        guard (200..<300).contains(http.statusCode) else {
            throw Self.httpError(status: http.statusCode, data: data)
        }
        do {
            return try JSONDecoder().decode(DenyReply.self, from: data)
        } catch {
            throw PikaAPIError.invalidResponse
        }
    }

    /// `POST /api/v1/attention/:id/resolve` with `{"action": "approve"}`.
    /// Allows up to 35 s so the Edge's 20 s command wait and 10 s second read can finish cleanly.
    public func approveApproval(id: String) async throws -> ApproveResult {
        var request = URLRequest(
            url: base.appending(pathSegments: ["api", "v1", "attention", id, "resolve"])
        )
        request.httpMethod = "POST"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = 35
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.httpBody = try JSONSerialization.data(
            withJSONObject: ["action": "approve"],
            options: [.sortedKeys]
        )

        let (data, http) = try await send(request)
        if http.statusCode == 200 || http.statusCode == 202 {
            let reply: ApproveReply
            do {
                reply = try JSONDecoder().decode(ApproveReply.self, from: data)
            } catch {
                throw PikaAPIError.invalidResponse
            }
            if http.statusCode == 202 || reply.state == "executing" {
                return .executing(reply)
            }
            return .settled(reply)
        }
        throw Self.httpError(status: http.statusCode, data: data)
    }

    /// `POST /api/v1/attention/:id/resolve` with `{"action": "answer", "answers": [...]}`.
    /// Sends no `from` because Edge writes `"phone"` for phone tokens (section 7).
    public func answerQuestion(id: String, answers: [String]) async throws -> AttentionResolveReply {
        struct Body: Encodable {
            let action: String
            let answers: [String]
        }
        var request = URLRequest(
            url: base.appending(pathSegments: ["api", "v1", "attention", id, "resolve"])
        )
        request.httpMethod = "POST"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        request.httpBody = try encoder.encode(Body(action: "answer", answers: answers))

        let (data, http) = try await send(request)
        guard (200..<300).contains(http.statusCode) else {
            throw Self.httpError(status: http.statusCode, data: data)
        }
        do {
            return try JSONDecoder().decode(AttentionResolveReply.self, from: data)
        } catch {
            throw PikaAPIError.invalidResponse
        }
    }

    /// `POST /api/v1/attention/:id/resolve` with `{"action": "dismiss"}`.
    public func dismissQuestion(id: String) async throws -> AttentionResolveReply {
        struct Body: Encodable {
            let action: String
        }
        var request = URLRequest(
            url: base.appending(pathSegments: ["api", "v1", "attention", id, "resolve"])
        )
        request.httpMethod = "POST"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        request.httpBody = try encoder.encode(Body(action: "dismiss"))

        let (data, http) = try await send(request)
        guard (200..<300).contains(http.statusCode) else {
            throw Self.httpError(status: http.statusCode, data: data)
        }
        do {
            return try JSONDecoder().decode(AttentionResolveReply.self, from: data)
        } catch {
            throw PikaAPIError.invalidResponse
        }
    }

    /// `DELETE /api/v1/auth/clients/self`. A `401` means the token is already gone.
    public func revokeSelf() async throws {
        var request = URLRequest(url: base.appending(path: "api/v1/auth/clients/self"))
        request.httpMethod = "DELETE"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let (data, http) = try await send(request)
        if (200..<300).contains(http.statusCode) || http.statusCode == 401 {
            return
        }
        throw Self.httpError(status: http.statusCode, data: data)
    }

    private static func httpError(status: Int, data: Data) -> PikaAPIError {
        if status == 401 { return .unauthorized }
        let body = PikaHTTP.errorBody(from: data)
        return .http(
            status: status,
            code: body?.error,
            state: body?.resolvedState,
            reason: body?.resolvedReason,
            message: body?.message,
            item: body?.resolvedItem
        )
    }

    private func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch let error as URLError {
            if PikaHTTP.isOffline(error) { throw PikaAPIError.offline }
            if error.code == .cancelled { throw CancellationError() }
            throw PikaAPIError.transport(error.code.rawValue)
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw PikaAPIError.transport(-1)
        }
        guard let http = response as? HTTPURLResponse else {
            throw PikaAPIError.invalidResponse
        }
        if http.url?.host?.lowercased() != base.host {
            throw PikaAPIError.redirected
        }
        if (300..<400).contains(http.statusCode) {
            throw PikaAPIError.redirected
        }
        return (data, http)
    }
}
