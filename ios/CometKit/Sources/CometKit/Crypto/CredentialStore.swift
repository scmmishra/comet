import Foundation
import Security

public struct PairedMac: Codable, Sendable, Equatable {
    public let deviceId: String
    public let deviceName: String
    public let hostname: String
    public let host: String?
    public let ip: String?
    public let port: Int
    public let serverId: String

    public init(
        deviceId: String,
        deviceName: String,
        hostname: String,
        host: String?,
        ip: String?,
        port: Int,
        serverId: String
    ) {
        self.deviceId = deviceId
        self.deviceName = deviceName
        self.hostname = hostname
        self.host = host
        self.ip = ip
        self.port = port
        self.serverId = serverId
    }

    public var displayHost: String {
        if let host, !host.isEmpty { return host }
        if let ip, !ip.isEmpty { return ip }
        return hostname
    }
}

public protocol CredentialStoring: Sendable {
    func loadOrCreateKeypair() throws -> DeviceKeypair
    func resetKeypair() throws -> DeviceKeypair
    func loadPairedMac() -> PairedMac?
    func savePairedMac(_ mac: PairedMac?)
}

public final class KeychainCredentialStore: CredentialStoring, @unchecked Sendable {
    private let service = "dev.comet.ios.devicekey"
    private let account = "ed25519-private"
    private let pairedMacDefaultsKey = "dev.comet.ios.pairedMac"
    private let defaults: UserDefaults
    private let lock = NSLock()

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    public func loadOrCreateKeypair() throws -> DeviceKeypair {
        lock.lock()
        defer { lock.unlock() }
        if let existing = readKeychainData(), let keypair = try? DeviceCrypto.keypair(fromPrivateKeyData: existing) {
            return keypair
        }
        let fresh = DeviceCrypto.generateKeypair()
        try writeKeychainData(fresh.privateKeyData)
        return fresh
    }

    public func resetKeypair() throws -> DeviceKeypair {
        lock.lock()
        defer { lock.unlock() }
        let fresh = DeviceCrypto.generateKeypair()
        try writeKeychainData(fresh.privateKeyData)
        return fresh
    }

    public func loadPairedMac() -> PairedMac? {
        lock.lock()
        defer { lock.unlock() }
        guard let data = defaults.data(forKey: pairedMacDefaultsKey) else { return nil }
        return try? JSONDecoder().decode(PairedMac.self, from: data)
    }

    public func savePairedMac(_ mac: PairedMac?) {
        lock.lock()
        defer { lock.unlock() }
        if let mac, let data = try? JSONEncoder().encode(mac) {
            defaults.set(data, forKey: pairedMacDefaultsKey)
        } else {
            defaults.removeObject(forKey: pairedMacDefaultsKey)
        }
    }

    private func readKeychainData() -> Data? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess, let data = result as? Data else { return nil }
        return data
    }

    private func writeKeychainData(_ data: Data) throws {
        let base: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(base as CFDictionary)
        var attrs = base
        attrs[kSecValueData as String] = data
        attrs[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(attrs as CFDictionary, nil)
        guard status == errSecSuccess else {
            throw NSError(domain: NSOSStatusErrorDomain, code: Int(status), userInfo: [
                NSLocalizedDescriptionKey: "Failed to save device key in Keychain (\(status)).",
            ])
        }
    }
}

public final class InMemoryCredentialStore: CredentialStoring, @unchecked Sendable {
    private let lock = NSLock()
    private var keypair: DeviceKeypair?
    private var pairedMac: PairedMac?

    public init(keypair: DeviceKeypair? = nil, pairedMac: PairedMac? = nil) {
        self.keypair = keypair
        self.pairedMac = pairedMac
    }

    public func loadOrCreateKeypair() throws -> DeviceKeypair {
        lock.lock()
        defer { lock.unlock() }
        if let keypair { return keypair }
        let created = DeviceCrypto.generateKeypair()
        keypair = created
        return created
    }

    public func resetKeypair() throws -> DeviceKeypair {
        lock.lock()
        defer { lock.unlock() }
        let created = DeviceCrypto.generateKeypair()
        keypair = created
        return created
    }

    public func loadPairedMac() -> PairedMac? {
        lock.lock()
        defer { lock.unlock() }
        return pairedMac
    }

    public func savePairedMac(_ mac: PairedMac?) {
        lock.lock()
        defer { lock.unlock() }
        pairedMac = mac
    }
}
