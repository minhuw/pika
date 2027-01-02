import Foundation

public enum ServerAddressError: Error, Equatable, Sendable {
    case empty
    case notHTTPS
    case invalid
}

/// The one base address a session uses: `https://` only, with an optional path such as `/u/<uid>`.
/// Authorize, exchange, token, requests and drafts all carry this canonical string.
public struct ServerAddress: Hashable, Sendable, CustomStringConvertible {
    public let baseString: String
    public let host: String
    public let port: Int?
    public let basePath: String
    public let url: URL

    public var description: String { baseString }

    public static func parse(_ raw: String) throws -> ServerAddress {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw ServerAddressError.empty }
        guard var components = URLComponents(string: trimmed) else {
            throw ServerAddressError.invalid
        }
        let scheme = components.scheme?.lowercased() ?? ""
        guard scheme == "https" else { throw ServerAddressError.notHTTPS }
        guard let rawHost = components.host, !rawHost.isEmpty else {
            throw ServerAddressError.invalid
        }
        guard components.user == nil, components.password == nil else {
            throw ServerAddressError.invalid
        }
        guard components.query == nil, components.fragment == nil else {
            throw ServerAddressError.invalid
        }
        var path = components.path
        while path.hasSuffix("/") {
            path.removeLast()
        }
        if path.contains("//") || path.split(separator: "/").contains(where: { $0 == "." || $0 == ".." }) {
            throw ServerAddressError.invalid
        }
        components.scheme = "https"
        components.host = rawHost.lowercased()
        if components.port == 443 {
            components.port = nil
        }
        components.path = path
        guard let url = components.url else { throw ServerAddressError.invalid }
        let host = rawHost.lowercased()
        var canonical = "https://\(host)"
        if let port = components.port {
            canonical += ":\(port)"
        }
        canonical += path
        return ServerAddress(
            baseString: canonical,
            host: host,
            port: components.port,
            basePath: path,
            url: URL(string: canonical) ?? url
        )
    }

    /// Joins a relative API path onto the base address, keeping the base path.
    public func appending(path relative: String) -> URL {
        let clean = relative.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let joined = basePath + "/" + clean
        var components = URLComponents()
        components.scheme = "https"
        components.host = host
        components.port = port
        components.path = joined.hasPrefix("/") ? joined : "/" + joined
        return components.url!
    }

    /// Joins path segments onto the base address, percent-encoding each segment as one path part.
    public func appending(pathSegments segments: [String]) -> URL {
        let baseSegments = basePath
            .split(separator: "/", omittingEmptySubsequences: true)
            .map { Self.encodePathSegment(String($0)) }
        let extraSegments = segments.map(Self.encodePathSegment)
        var components = URLComponents()
        components.scheme = "https"
        components.host = host
        components.port = port
        components.percentEncodedPath = "/" + (baseSegments + extraSegments).joined(separator: "/")
        return components.url!
    }

    private static let pathSegmentAllowed: CharacterSet = {
        var set = CharacterSet.alphanumerics
        set.insert(charactersIn: "-._~")
        return set
    }()

    private static func encodePathSegment(_ segment: String) -> String {
        segment.addingPercentEncoding(withAllowedCharacters: pathSegmentAllowed) ?? segment
    }

    /// The authorize URL of section B, with the phone redirect and PKCE parameters.
    public func authorizeURL(pkce: PKCEPair, clientName: String = SignInFlow.clientName) -> URL {
        var components = URLComponents(url: appending(path: "auth/client/authorize"), resolvingAgainstBaseURL: false)!
        components.queryItems = [
            URLQueryItem(name: "response_type", value: "code"),
            URLQueryItem(name: "code_challenge", value: pkce.challenge),
            URLQueryItem(name: "code_challenge_method", value: "S256"),
            URLQueryItem(name: "redirect_uri", value: SignInFlow.redirectURI),
            URLQueryItem(name: "state", value: pkce.state),
            URLQueryItem(name: "client_name", value: clientName),
        ]
        return components.url!
    }
}
