import Foundation
import LocalAuthentication

public enum OwnerBiometry: Equatable, Sendable {
    case faceID
    case touchID
    case opticID
    case passcodeOnly
}

public enum OwnerAuthAvailability: Equatable, Sendable {
    case available(biometry: OwnerBiometry)
    case noPasscode
    case unavailable

    public var isAvailable: Bool {
        if case .available = self { return true }
        return false
    }

    public var biometry: OwnerBiometry? {
        if case .available(let biometry) = self { return biometry }
        return nil
    }
}

public enum OwnerAuthResult: Equatable, Sendable {
    case authenticated
    case cancelled
    case noPasscode
    case failed
}

/// Guards the `Approve` button with Face ID or passcode (section G).
/// `Deny`, `Answer` and `Dismiss` never call this.
public protocol OwnerAuthenticating: Sendable {
    func availability() -> OwnerAuthAvailability
    func authenticate(reason: String) async -> OwnerAuthResult
}

/// Live `LAContext` wrapper: creates a brand-new context with zero reuse time for every check and
/// every `Approve` tap. Without a device passcode, `Approve` stays off.
public struct DeviceOwnerAuthenticator: OwnerAuthenticating {
    public init() {}

    public func availability() -> OwnerAuthAvailability {
        let context = makeContext()
        var error: NSError?
        if context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) {
            return .available(biometry: Self.biometry(from: context.biometryType))
        }
        if let laError = error as? LAError, laError.code == .passcodeNotSet {
            return .noPasscode
        }
        if let error, error.domain == LAErrorDomain, error.code == LAError.Code.passcodeNotSet.rawValue {
            return .noPasscode
        }
        return .unavailable
    }

    public func authenticate(reason: String) async -> OwnerAuthResult {
        let context = makeContext()
        var canError: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &canError) else {
            if let error = canError,
               error.domain == LAErrorDomain,
               error.code == LAError.Code.passcodeNotSet.rawValue {
                return .noPasscode
            }
            return .failed
        }
        do {
            let ok = try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)
            return ok ? .authenticated : .failed
        } catch let error as LAError {
            switch error.code {
            case .userCancel, .appCancel, .systemCancel:
                return .cancelled
            case .passcodeNotSet:
                return .noPasscode
            default:
                return .failed
            }
        } catch {
            return .failed
        }
    }

    private func makeContext() -> LAContext {
        let context = LAContext()
        context.touchIDAuthenticationAllowableReuseDuration = 0
        return context
    }

    private static func biometry(from type: LABiometryType) -> OwnerBiometry {
        switch type {
        case .faceID: return .faceID
        case .touchID: return .touchID
        case .opticID: return .opticID
        default: return .passcodeOnly
        }
    }
}
