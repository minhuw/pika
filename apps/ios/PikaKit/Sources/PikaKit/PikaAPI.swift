import Foundation

public enum PikaAPIError: Error, Equatable, Sendable {
    case unauthorized
    case offline
    case redirected
    case invalidResponse
    case http(status: Int, code: String?)
    case transport(Int)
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
        struct Envelope: Decodable {
            let error: String?
        }
        return (try? JSONDecoder().decode(Envelope.self, from: data))?.error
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
        throw PikaAPIError.http(status: http.statusCode, code: PikaHTTP.errorCode(from: data))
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
