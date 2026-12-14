import CryptoKit
import Foundation

public struct DeviceKeypair: Sendable, Equatable {
    public let publicKeyBase64: String
    public let privateKeyData: Data

    public init(publicKeyBase64: String, privateKeyData: Data) {
        self.publicKeyBase64 = publicKeyBase64
        self.privateKeyData = privateKeyData
    }
}

public struct ParsedPairingURI: Sendable, Equatable {
    public let host: String?
    public let ip: String?
    public let port: Int
    public let code: String

    public init(host: String?, ip: String?, port: Int, code: String) {
        self.host = host
        self.ip = ip
        self.port = port
        self.code = code
    }
}

public enum DeviceCryptoError: LocalizedError, Equatable {
    case invalidPrivateKey
    case invalidPairingURI(String)

    public var errorDescription: String? {
        switch self {
        case .invalidPrivateKey:
            return "Invalid Ed25519 private key."
        case .invalidPairingURI(let message):
            return message
        }
    }
}

public enum DeviceCrypto {
    public static func generateKeypair() -> DeviceKeypair {
        let privateKey = Curve25519.Signing.PrivateKey()
        return DeviceKeypair(
            publicKeyBase64: privateKey.publicKey.rawRepresentation.base64EncodedString(),
            privateKeyData: privateKey.rawRepresentation
        )
    }

    public static func keypair(fromPrivateKeyData data: Data) throws -> DeviceKeypair {
        guard data.count == 32 else { throw DeviceCryptoError.invalidPrivateKey }
        let key = try Curve25519.Signing.PrivateKey(rawRepresentation: data)
        return DeviceKeypair(
            publicKeyBase64: key.publicKey.rawRepresentation.base64EncodedString(),
            privateKeyData: key.rawRepresentation
        )
    }

    public static func normalizePairingCode(_ code: String) -> String {
        let scalarView = code.uppercased().unicodeScalars.filter { scalar in
            (scalar.value >= 48 && scalar.value <= 57) || (scalar.value >= 65 && scalar.value <= 90)
        }
        return String(String.UnicodeScalarView(scalarView))
    }

    public static func signAuthChallenge(privateKey: Data, serverId: String, nonce: String) throws -> String {
        try sign(privateKey: privateKey, payload: "comet-auth-v1\n\(serverId)\n\(nonce)")
    }

    public static func signPairChallenge(privateKey: Data, serverId: String, nonce: String, code: String) throws -> String {
        try sign(privateKey: privateKey, payload: "comet-pair-v1\n\(serverId)\n\(nonce)\n\(normalizePairingCode(code))")
    }

    public static func deriveConfirmCode(serverId: String, nonce: String, pairingCode: String, publicKeyBase64: String) -> String {
        let input = "comet-confirm-v1\n\(serverId)\n\(nonce)\n\(normalizePairingCode(pairingCode))\n\(publicKeyBase64)"
        let digest = SHA256.hash(data: Data(input.utf8))
        var bytes = digest.makeIterator()
        let b0 = UInt32(bytes.next() ?? 0)
        let b1 = UInt32(bytes.next() ?? 0)
        let b2 = UInt32(bytes.next() ?? 0)
        let b3 = UInt32(bytes.next() ?? 0)
        let value = ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) % 1_000_000
        let digits = String(format: "%06u", value)
        let idx = digits.index(digits.startIndex, offsetBy: 3)
        return "\(digits[..<idx]) \(digits[idx...])"
    }

    public static func parsePairingURI(_ raw: String) throws -> ParsedPairingURI {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let components = URLComponents(string: trimmed) else {
            throw DeviceCryptoError.invalidPairingURI("Invalid pairing URI.")
        }
        guard components.scheme?.lowercased() == "comet", components.host?.lowercased() == "pair" else {
            throw DeviceCryptoError.invalidPairingURI("Not a Comet pairing URI.")
        }
        let params = Dictionary(
            (components.queryItems ?? []).map { ($0.name, $0.value ?? "") },
            uniquingKeysWith: { _, latest in latest }
        )
        let port = Int(params["port"] ?? "") ?? 0
        let code = params["code"]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let host = params["host"]?.trimmingCharacters(in: .whitespacesAndNewlines)
        let ip = params["ip"]?.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanHost = (host?.isEmpty == false) ? host : nil
        let cleanIP = (ip?.isEmpty == false) ? ip : nil
        guard port > 0 && port <= 65535, !code.isEmpty, cleanHost != nil || cleanIP != nil else {
            throw DeviceCryptoError.invalidPairingURI("Pairing URI is missing required connection fields.")
        }
        return ParsedPairingURI(host: cleanHost, ip: cleanIP, port: port, code: code)
    }

    private static func sign(privateKey: Data, payload: String) throws -> String {
        guard privateKey.count == 32 else { throw DeviceCryptoError.invalidPrivateKey }
        let key = try Curve25519.Signing.PrivateKey(rawRepresentation: privateKey)
        let signature = try key.signature(for: Data(payload.utf8))
        return signature.base64EncodedString()
    }
}
