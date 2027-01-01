import AuthenticationServices
import Foundation

/// Builds the browser session used for sign-in. It must be ephemeral: logging out of Pika in
/// Safari must not let the app sign in without asking for the password.
@MainActor
public enum WebAuthSessionPolicy {
    public static func makeSession(
        url: URL,
        callbackScheme: String,
        completion: @escaping ASWebAuthenticationSession.CompletionHandler
    ) -> ASWebAuthenticationSession {
        let session = ASWebAuthenticationSession(
            url: url,
            callback: .customScheme(callbackScheme),
            completionHandler: completion
        )
        session.prefersEphemeralWebBrowserSession = true
        return session
    }
}
