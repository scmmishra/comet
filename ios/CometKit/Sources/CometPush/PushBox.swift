import CryptoKit
import Foundation

// The text of a notification, as `seal` in the core's `push.ts` encrypts it.
public enum PushBox {
    private struct Text: Decodable {
        let title: String
        let body: String
    }

    public static func open(_ box: String, key: Data, tabId: String) -> (title: String, body: String)? {
        guard let combined = Data(base64Encoded: box),
              let sealed = try? AES.GCM.SealedBox(combined: combined),
              let plain = try? AES.GCM.open(sealed, using: SymmetricKey(data: key), authenticating: Data(tabId.utf8)),
              let text = try? JSONDecoder().decode(Text.self, from: plain)
        else { return nil }
        return (text.title, text.body)
    }
}
