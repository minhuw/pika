import CryptoKit
import Foundation
import Security

public struct PKCEPair: Equatable, Sendable {
    public let verifier: String
    public let challenge: String
    public let state: String

    public init(verifier: String, challenge: String, state: String) {
        self.verifier = verifier
        self.challenge = challenge
        self.state = state
    }
}

public enum PKCE {
    /// 32 random bytes as base64url for the verifier, and 32 random bytes as `state` (section G).
    public static func generate() -> PKCEPair {
        let verifier = base64URL(randomBytes(32))
        let state = base64URL(randomBytes(32))
        return PKCEPair(verifier: verifier, challenge: challenge(for: verifier), state: state)
    }

    public static func challenge(for verifier: String) -> String {
        base64URL(Data(SHA256.hash(data: Data(verifier.utf8))))
    }

    public static func base64URL(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    static func randomBytes(_ count: Int) -> Data {
        var bytes = [UInt8](repeating: 0, count: count)
        let status = SecRandomCopyBytes(kSecRandomDefault, count, &bytes)
        precondition(status == errSecSuccess, "SecRandomCopyBytes failed")
        return Data(bytes)
    }
}

public enum SignInError: Error, Equatable, Sendable {
    case stateMismatch
    case callbackRejected
    case denied
    case authorizationFailed(String)
    case tokenExchangeFailed(status: Int, code: String?)
    case redirectRefused
    case invalidToken
    case invalidResponse
    case offline
    case transport(Int)
    case cancelled
}

/// The part of the phone token the app checks: `pkp_` plus 43 base64url characters (section B).
public enum PhoneToken {
    public static let prefix = "pkp_"

    public static func isValid(_ raw: String) -> Bool {
        guard raw.hasPrefix(prefix) else { return false }
        let body = raw.dropFirst(prefix.count)
        guard body.count == 43 else { return false }
        return body.allSatisfy { character in
            character.isASCII && (character.isLetter || character.isNumber || character == "-" || character == "_")
        }
    }
}

/// Starts the browser sign-in and returns the custom-scheme callback URL.
public protocol WebAuthenticating: Sendable {
    @MainActor func authenticate(url: URL, callbackScheme: String) async throws -> URL
}

/// The full section B phone sign-in: PKCE, authorize URL, consent in the browser, callback
/// verification (state, error, host), and the token exchange on the same base address.
public struct SignInFlow: Sendable {
    public static let redirectURI = "dev.pika.ios:/callback"
    public static let callbackScheme = "dev.pika.ios"
    public static let clientName = "Pika for iPhone"

    public let base: ServerAddress
    private let session: URLSession

    public init(base: ServerAddress, session: URLSession? = nil) {
        self.base = base
        self.session = session ?? PikaHTTP.makeSession(base: base)
    }

    @MainActor
    public func run(authenticator: any WebAuthenticating) async throws -> String {
        let pkce = PKCE.generate()
        let authorizeURL = base.authorizeURL(pkce: pkce)
        let callbackURL: URL
        do {
            callbackURL = try await authenticator.authenticate(
                url: authorizeURL,
                callbackScheme: Self.callbackScheme
            )
        } catch let error as SignInError {
            throw error
        } catch let error as URLError where error.code == .cancelled {
            throw SignInError.cancelled
        } catch {
            throw SignInError.cancelled
        }
        let code = try Self.parseCallback(callbackURL, expectedState: pkce.state)
        return try await exchange(code: code, verifier: pkce.verifier)
    }

    /// Checks the callback URL before any exchange: exact scheme, no host, `/callback`, and state.
    public static func parseCallback(_ callbackURL: URL, expectedState: String) throws -> String {
        guard let components = URLComponents(url: callbackURL, resolvingAgainstBaseURL: false) else {
            throw SignInError.callbackRejected
        }
        guard components.scheme?.lowercased() == callbackScheme else {
            throw SignInError.callbackRejected
        }
        guard components.host == nil || components.host == "", components.port == nil else {
            throw SignInError.callbackRejected
        }
        guard components.path == "/callback" else {
            throw SignInError.callbackRejected
        }
        let query = Dictionary(
            components.queryItems?.map { ($0.name, $0.value ?? "") } ?? [],
            uniquingKeysWith: { first, _ in first }
        )
        guard let state = query["state"], constantTimeEquals(state, expectedState) else {
            throw SignInError.stateMismatch
        }
        if let error = query["error"], !error.isEmpty {
            if error == "access_denied" {
                throw SignInError.denied
            }
            throw SignInError.authorizationFailed(error)
        }
        guard let code = query["code"], !code.isEmpty else {
            throw SignInError.authorizationFailed("missing_code")
        }
        return code
    }

    public func exchange(code: String, verifier: String) async throws -> String {
        var request = URLRequest(url: base.appending(path: "auth/clients/token"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.cachePolicy = .reloadIgnoringLocalCacheData
        let body: [String: String] = [
            "code": code,
            "redirect_uri": Self.redirectURI,
            "code_verifier": verifier,
        ]
        request.httpBody = try JSONSerialization.data(withJSONObject: body, options: [.sortedKeys])

        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch let error as URLError {
            if PikaHTTP.isOffline(error) { throw SignInError.offline }
            if error.code == .cancelled { throw SignInError.cancelled }
            throw SignInError.transport(error.code.rawValue)
        } catch {
            throw SignInError.transport(-1)
        }
        guard let http = response as? HTTPURLResponse else { throw SignInError.invalidResponse }
        if http.url?.host?.lowercased() != base.host {
            throw SignInError.redirectRefused
        }
        if (300..<400).contains(http.statusCode) {
            throw SignInError.redirectRefused
        }
        guard (200..<300).contains(http.statusCode) else {
            throw SignInError.tokenExchangeFailed(
                status: http.statusCode,
                code: PikaHTTP.errorCode(from: data)
            )
        }
        struct TokenReply: Decodable {
            let token: String
        }
        guard let reply = try? JSONDecoder().decode(TokenReply.self, from: data),
              PhoneToken.isValid(reply.token)
        else {
            throw SignInError.invalidToken
        }
        return reply.token
    }

    static func constantTimeEquals(_ lhs: String, _ rhs: String) -> Bool {
        let a = Array(lhs.utf8)
        let b = Array(rhs.utf8)
        guard a.count == b.count else { return false }
        var difference: UInt8 = 0
        for index in 0..<a.count {
            difference |= a[index] ^ b[index]
        }
        return difference == 0
    }
}
