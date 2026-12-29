import Foundation
import MangosteenCrypto
import Security

/// Device-only Keychain wrapper storing the iPhone's static X25519 private key and paired runtime records
/// without relying on iCloud Keychain or paid App Groups.
enum KeychainStore {
    private static let service = "dev.mangosteen.ios.credentials"

    static func save(_ data: Data, account: String) throws {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(query as CFDictionary)
        var attributes = query
        attributes[kSecValueData as String] = data
        attributes[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(attributes as CFDictionary, nil)
        guard status == errSecSuccess else {
            throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
        }
    }

    static func load(account: String) -> Data? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess else { return nil }
        return result as? Data
    }

    static func delete(account: String) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(query as CFDictionary)
    }

    static func loadOrCreateClientKeyPair() throws -> X25519KeyPair {
        if let rawPriv = load(account: "client.x25519.private"),
           let pair = try? X25519KeyPair.fromPrivateKey(rawPriv) {
            return pair
        }
        let fresh = X25519KeyPair.generate()
        try save(fresh.privateKey, account: "client.x25519.private")
        return fresh
    }
}
