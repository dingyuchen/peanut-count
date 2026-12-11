import AuthenticationServices
import ExpoModulesCore

// Platform passkeys through ASAuthorization. Takes the WebAuthn options JSON that
// @simplewebauthn/server generates and returns the credential in the JSON form its
// verify functions accept, so JavaScript passes both through unchanged. The relying
// party must list this app in its apple-app-site-association `webcredentials`, and the
// app needs the matching `webcredentials:` associated domain (app.config.js).
public final class PasskeyModule: Module {
    private var pending: PasskeyRequest?

    public func definition() -> ModuleDefinition {
        Name("Passkey")

        AsyncFunction("register") { (options: String, promise: Promise) in
            self.start(promise) { try PasskeyRequest.registration(options) }
        }.runOnQueue(.main)

        AsyncFunction("authenticate") { (options: String, promise: Promise) in
            self.start(promise) { try PasskeyRequest.assertion(options) }
        }.runOnQueue(.main)
    }

    private func start(_ promise: Promise, _ build: () throws -> ASAuthorizationRequest) {
        if pending != nil {
            promise.reject("ERR_PASSKEY_BUSY", "A passkey request is already in progress.")
            return
        }
        do {
            let request = PasskeyRequest(request: try build()) { [weak self] result in
                self?.pending = nil
                switch result {
                case .success(let json): promise.resolve(json)
                case .failure(let error): promise.reject(error)
                }
            }
            pending = request
            request.perform()
        } catch let error as Exception {
            promise.reject(error)
        } catch {
            promise.reject("ERR_PASSKEY", error.localizedDescription)
        }
    }
}

final class PasskeyException: GenericException<String> {
    override var reason: String { param }
}

final class PasskeyCanceledException: Exception {
    override var code: String { "ERR_PASSKEY_CANCELED" }
    override var reason: String { "The passkey request was cancelled." }
}

final class PasskeyRequest: NSObject, ASAuthorizationControllerDelegate, ASAuthorizationControllerPresentationContextProviding {
    private let request: ASAuthorizationRequest
    private let done: (Result<String, Exception>) -> Void
    private var controller: ASAuthorizationController?

    init(request: ASAuthorizationRequest, done: @escaping (Result<String, Exception>) -> Void) {
        self.request = request
        self.done = done
    }

    func perform() {
        let controller = ASAuthorizationController(authorizationRequests: [request])
        controller.delegate = self
        controller.presentationContextProvider = self
        self.controller = controller
        controller.performRequests()
    }

    static func registration(_ json: String) throws -> ASAuthorizationRequest {
        let options = try object(json)
        guard let rp = options["rp"] as? [String: Any], let rpId = rp["id"] as? String,
              let user = options["user"] as? [String: Any], let name = user["name"] as? String,
              let userId = (user["id"] as? String).flatMap(base64url), let challenge = (options["challenge"] as? String).flatMap(base64url)
        else { throw PasskeyException("The server sent incomplete passkey options.") }
        let provider = ASAuthorizationPlatformPublicKeyCredentialProvider(relyingPartyIdentifier: rpId)
        let request = provider.createCredentialRegistrationRequest(challenge: challenge, name: name, userID: userId)
        if let selection = options["authenticatorSelection"] as? [String: Any], let preference = selection["userVerification"] as? String {
            request.userVerificationPreference = ASAuthorizationPublicKeyCredentialUserVerificationPreference(rawValue: preference)
        }
        if #available(iOS 17.4, *), let excluded = options["excludeCredentials"] as? [[String: Any]] {
            request.excludedCredentials = excluded.compactMap { ($0["id"] as? String).flatMap(base64url) }
                .map { ASAuthorizationPlatformPublicKeyCredentialDescriptor(credentialID: $0) }
        }
        return request
    }

    static func assertion(_ json: String) throws -> ASAuthorizationRequest {
        let options = try object(json)
        guard let rpId = options["rpId"] as? String, let challenge = (options["challenge"] as? String).flatMap(base64url)
        else { throw PasskeyException("The server sent incomplete passkey options.") }
        let provider = ASAuthorizationPlatformPublicKeyCredentialProvider(relyingPartyIdentifier: rpId)
        let request = provider.createCredentialAssertionRequest(challenge: challenge)
        if let preference = options["userVerification"] as? String {
            request.userVerificationPreference = ASAuthorizationPublicKeyCredentialUserVerificationPreference(rawValue: preference)
        }
        if let allowed = options["allowCredentials"] as? [[String: Any]] {
            request.allowedCredentials = allowed.compactMap { ($0["id"] as? String).flatMap(base64url) }
                .map { ASAuthorizationPlatformPublicKeyCredentialDescriptor(credentialID: $0) }
        }
        return request
    }

    func authorizationController(controller: ASAuthorizationController, didCompleteWithAuthorization authorization: ASAuthorization) {
        var credential: [String: Any]
        switch authorization.credential {
        case let registration as ASAuthorizationPlatformPublicKeyCredentialRegistration:
            guard let attestation = registration.rawAttestationObject else {
                return finish(.failure(PasskeyException("The passkey was created without an attestation.")))
            }
            credential = Self.base(registration.credentialID)
            credential["response"] = [
                "clientDataJSON": Self.encode(registration.rawClientDataJSON),
                "attestationObject": Self.encode(attestation),
                "transports": ["internal", "hybrid"],
            ]
        case let assertion as ASAuthorizationPlatformPublicKeyCredentialAssertion:
            credential = Self.base(assertion.credentialID)
            credential["response"] = [
                "clientDataJSON": Self.encode(assertion.rawClientDataJSON),
                "authenticatorData": Self.encode(assertion.rawAuthenticatorData),
                "signature": Self.encode(assertion.signature),
                "userHandle": Self.encode(assertion.userID),
            ]
        default:
            return finish(.failure(PasskeyException("The passkey request returned an unexpected credential.")))
        }
        do {
            let data = try JSONSerialization.data(withJSONObject: credential)
            finish(.success(String(decoding: data, as: UTF8.self)))
        } catch {
            finish(.failure(PasskeyException(error.localizedDescription)))
        }
    }

    func authorizationController(controller: ASAuthorizationController, didCompleteWithError error: Error) {
        if let error = error as? ASAuthorizationError, error.code == .canceled {
            return finish(.failure(PasskeyCanceledException()))
        }
        finish(.failure(PasskeyException(error.localizedDescription)))
    }

    func presentationAnchor(for controller: ASAuthorizationController) -> ASPresentationAnchor {
        let windows = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap { $0.windows }
        return windows.first { $0.isKeyWindow } ?? windows.first ?? ASPresentationAnchor()
    }

    private func finish(_ result: Result<String, Exception>) {
        controller = nil
        done(result)
    }

    private static func base(_ id: Data) -> [String: Any] {
        let encoded = encode(id)
        return ["id": encoded, "rawId": encoded, "type": "public-key", "clientExtensionResults": [String: Any](),
                "authenticatorAttachment": "platform"]
    }

    private static func object(_ json: String) throws -> [String: Any] {
        guard let value = try? JSONSerialization.jsonObject(with: Data(json.utf8)), let object = value as? [String: Any]
        else { throw PasskeyException("The passkey options are not valid JSON.") }
        return object
    }

    static func encode(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    static func base64url(_ text: String) -> Data? {
        var base64 = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        base64 += String(repeating: "=", count: (4 - base64.count % 4) % 4)
        return Data(base64Encoded: base64)
    }
}
