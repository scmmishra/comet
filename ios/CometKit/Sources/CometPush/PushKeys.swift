import CryptoKit
import Foundation
import Security

// The key that encrypts this device's notifications. The app makes it, and the notification service extension reads it.
public protocol PushKeyStoring: Sendable {
    func load() -> Data?
    func loadOrCreate() throws -> Data
    func delete()
}

public struct KeychainPushKeys: PushKeyStoring {
    private let group: String

    // `group` is the App Group of the app and the extension, which iOS also takes as a Keychain access group.
    public init(group: String) {
        self.group = group
    }

    private var item: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "dev.comet.ios.pushkey",
            kSecAttrAccount as String: "aes256",
            kSecAttrAccessGroup as String: group,
        ]
    }

    public func load() -> Data? {
        var query = item
        query[kSecReturnData as String] = true
        var result: AnyObject?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess else { return nil }
        return result as? Data
    }

    public func loadOrCreate() throws -> Data {
        if let key = load() { return key }
        let key = freshKey()
        var attributes = item
        attributes[kSecValueData as String] = key
        attributes[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(attributes as CFDictionary, nil)
        guard status == errSecSuccess else {
            throw NSError(domain: NSOSStatusErrorDomain, code: Int(status), userInfo: [
                NSLocalizedDescriptionKey: "Failed to save the notification key in Keychain (\(status)).",
            ])
        }
        return key
    }

    public func delete() {
        SecItemDelete(item as CFDictionary)
    }
}

public final class InMemoryPushKeys: PushKeyStoring, @unchecked Sendable {
    private let lock = NSLock()
    private var key: Data?

    public init(key: Data? = nil) {
        self.key = key
    }

    public func load() -> Data? {
        lock.withLock { key }
    }

    public func loadOrCreate() throws -> Data {
        lock.withLock {
            let current = key ?? freshKey()
            key = current
            return current
        }
    }

    public func delete() {
        lock.withLock { key = nil }
    }
}

private func freshKey() -> Data {
    SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }
}
