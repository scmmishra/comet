import CryptoKit
import XCTest
@testable import CometKit

final class DeviceCryptoTests: XCTestCase {
    // Cross-verified directly against Node/Bun protocol/src/remote.ts
    func testEd25519CrossCompatibilityWithNodeCore() throws {
        let privData = Data((1...32).map { UInt8($0) })
        let keypair = try DeviceCrypto.keypair(fromPrivateKeyData: privData)
        XCTAssertEqual(keypair.publicKeyBase64, "ebVWLo/mVPlAeLES6KmLp5AfhTrmlb7X4OORC60ElmQ=")

        let pubKey = try Curve25519.Signing.PublicKey(rawRepresentation: Data(base64Encoded: keypair.publicKeyBase64)!)
        let serverId = "srv-test-123"
        let nonce = "dGVzdC1ub25jZS0xMjM="
        let code = "ab23-cd45"

        // 1. Swift signatures validate cleanly under standard Ed25519
        let authSig = try DeviceCrypto.signAuthChallenge(privateKey: privData, serverId: serverId, nonce: nonce)
        XCTAssertTrue(pubKey.isValidSignature(Data(base64Encoded: authSig)!, for: Data("comet-auth-v1\n\(serverId)\n\(nonce)".utf8)))

        let pairSig = try DeviceCrypto.signPairChallenge(privateKey: privData, serverId: serverId, nonce: nonce, code: code)
        XCTAssertTrue(pubKey.isValidSignature(Data(base64Encoded: pairSig)!, for: Data("comet-pair-v1\n\(serverId)\n\(nonce)\nAB23CD45".utf8)))

        // 2. Deterministic Node/Bun signatures validate identically under CryptoKit
        let nodeAuthSig = Data(base64Encoded: "P92/a8r+OLCR3p0g242GXOOADse/YzaQT9WxzGLp8ptY5iOFyU7MF3NM/Rx06a3atO1Jzoz8RVbHkwXf/EmoDA==")!
        let nodePairSig = Data(base64Encoded: "R4WRHgIEC5QzsVf16HrZTeDX36AQCMDaGyJ0+AV7YUgo/eEakQi7yB27P7/38NP1bA0k5GA5VSdQJ84blpa/AA==")!
        XCTAssertTrue(pubKey.isValidSignature(nodeAuthSig, for: Data("comet-auth-v1\n\(serverId)\n\(nonce)".utf8)))
        XCTAssertTrue(pubKey.isValidSignature(nodePairSig, for: Data("comet-pair-v1\n\(serverId)\n\(nonce)\nAB23CD45".utf8)))

        // 3. Confirmation code matches Node deriveConfirmCode()
        let confirm = DeviceCrypto.deriveConfirmCode(
            serverId: serverId,
            nonce: nonce,
            pairingCode: code,
            publicKeyBase64: keypair.publicKeyBase64
        )
        XCTAssertEqual(confirm, "291 424")
    }

    func testNormalizePairingCode() {
        XCTAssertEqual(DeviceCrypto.normalizePairingCode(" ab23-cd45 "), "AB23CD45")
        XCTAssertEqual(DeviceCrypto.normalizePairingCode("x9_y!8z"), "X9Y8Z")
    }

    func testParsePairingURIValidAndInvalid() throws {
        let parsed = try DeviceCrypto.parsePairingURI("comet://pair?host=mac.tail.ts.net&ip=100.64.0.1&port=7420&code=AB23-CD45")
        XCTAssertEqual(parsed, ParsedPairingURI(host: "mac.tail.ts.net", ip: "100.64.0.1", port: 7420, code: "AB23-CD45"))

        XCTAssertThrowsError(try DeviceCrypto.parsePairingURI("https://example.com?port=7420&code=AB23"))
        XCTAssertThrowsError(try DeviceCrypto.parsePairingURI("comet://pair?host=mac&port=99999&code=AB23"))
        XCTAssertThrowsError(try DeviceCrypto.parsePairingURI("comet://pair?port=7420&code=AB23"))
    }
}
