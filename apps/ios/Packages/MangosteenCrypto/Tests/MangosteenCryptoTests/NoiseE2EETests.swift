import Foundation
import XCTest
@testable import MangosteenCrypto

private struct NoiseVectorsFixture: Decodable {
    struct Keys: Decodable {
        let initiatorStaticPrivateHex: String
        let initiatorStaticPublicHex: String
        let responderStaticPrivateHex: String
        let responderStaticPublicHex: String
        let responderFingerprint: String
        let initiatorEphemeralPrivateHex: String
        let responderEphemeralPrivateHex: String
    }

    struct XX: Decodable {
        let payload1Hex: String
        let msg1Hex: String
        let payload2Hex: String
        let msg2Hex: String
        let payload3Hex: String
        let msg3Hex: String
        let handshakeHashHex: String
        let sasCode: String
        let sasFormatted: String
        let transportInitToRespPlainHex: String
        let transportInitToRespCipherHex: String
        let transportRespToInitPlainHex: String
        let transportRespToInitCipherHex: String
    }

    struct IK: Decodable {
        let payload1Hex: String
        let msg1Hex: String
        let payload2Hex: String
        let msg2Hex: String
        let handshakeHashHex: String
        let sasCode: String
        let transportInitToRespPlainHex: String
        let transportInitToRespCipherHex: String
        let transportRespToInitPlainHex: String
        let transportRespToInitCipherHex: String
    }

    let prologueHex: String
    let keys: Keys
    let xx: XX
    let ik: IK
}

private func dataFromHex(_ hex: String) -> Data {
    var out = Data(capacity: hex.count / 2)
    var idx = hex.startIndex
    while idx < hex.endIndex {
        let next = hex.index(idx, offsetBy: 2)
        out.append(UInt8(hex[idx..<next], radix: 16)!)
        idx = next
    }
    return out
}

private func hexFromData(_ data: Data) -> String {
    data.map { String(format: "%02x", $0) }.joined()
}

final class NoiseE2EETests: XCTestCase {
    func testCrossPlatformBunVectorsMatchByteForByte() throws {
        guard let url = Bundle.module.url(forResource: "noise_vectors", withExtension: "json", subdirectory: "Fixtures") else {
            XCTFail("Missing Fixtures/noise_vectors.json")
            return
        }
        let fixture = try JSONDecoder().decode(NoiseVectorsFixture.self, from: Data(contentsOf: url))

        let initStatic = try X25519KeyPair.fromPrivateKey(dataFromHex(fixture.keys.initiatorStaticPrivateHex))
        let respStatic = try X25519KeyPair.fromPrivateKey(dataFromHex(fixture.keys.responderStaticPrivateHex))
        let initEph = try X25519KeyPair.fromPrivateKey(dataFromHex(fixture.keys.initiatorEphemeralPrivateHex))
        let respEph = try X25519KeyPair.fromPrivateKey(dataFromHex(fixture.keys.responderEphemeralPrivateHex))

        XCTAssertEqual(hexFromData(initStatic.publicKey), fixture.keys.initiatorStaticPublicHex)
        XCTAssertEqual(hexFromData(respStatic.publicKey), fixture.keys.responderStaticPublicHex)
        XCTAssertEqual(formatPublicKeyFingerprint(respStatic.publicKey), fixture.keys.responderFingerprint)

        // Noise_XX
        let prologue = dataFromHex(fixture.prologueHex)
        let xxI = try NoiseHandshake(
            pattern: .xx,
            role: .initiator,
            localStatic: initStatic,
            prologue: prologue,
            generateEphemeral: { initEph }
        )
        let xxR = try NoiseHandshake(
            pattern: .xx,
            role: .responder,
            localStatic: respStatic,
            prologue: prologue,
            generateEphemeral: { respEph }
        )

        let xxM1 = try xxI.writeMessage(payload: dataFromHex(fixture.xx.payload1Hex))
        XCTAssertEqual(hexFromData(xxM1.message), fixture.xx.msg1Hex)
        let xxR1 = try xxR.readMessage(xxM1.message)
        XCTAssertEqual(hexFromData(xxR1.payload), fixture.xx.payload1Hex)

        let xxM2 = try xxR.writeMessage(payload: dataFromHex(fixture.xx.payload2Hex))
        XCTAssertEqual(hexFromData(xxM2.message), fixture.xx.msg2Hex)
        let xxR2 = try xxI.readMessage(xxM2.message)
        XCTAssertEqual(hexFromData(xxR2.payload), fixture.xx.payload2Hex)

        let xxM3 = try xxI.writeMessage(payload: dataFromHex(fixture.xx.payload3Hex))
        XCTAssertEqual(hexFromData(xxM3.message), fixture.xx.msg3Hex)
        let xxR3 = try xxR.readMessage(xxM3.message)
        XCTAssertEqual(hexFromData(xxR3.payload), fixture.xx.payload3Hex)

        let xxClientTx = try XCTUnwrap(xxM3.transport)
        let xxServerTx = try XCTUnwrap(xxR3.transport)
        XCTAssertEqual(hexFromData(xxClientTx.handshakeHash), fixture.xx.handshakeHashHex)
        XCTAssertEqual(try xxClientTx.sasCode(), fixture.xx.sasCode)
        XCTAssertEqual(formatSasCode(try xxClientTx.sasCode()), fixture.xx.sasFormatted)

        let xxCt1 = try xxClientTx.encrypt(dataFromHex(fixture.xx.transportInitToRespPlainHex))
        XCTAssertEqual(hexFromData(xxCt1), fixture.xx.transportInitToRespCipherHex)
        XCTAssertEqual(
            hexFromData(try xxServerTx.decrypt(xxCt1)),
            fixture.xx.transportInitToRespPlainHex
        )

        let xxCt2 = try xxServerTx.encrypt(dataFromHex(fixture.xx.transportRespToInitPlainHex))
        XCTAssertEqual(hexFromData(xxCt2), fixture.xx.transportRespToInitCipherHex)
        XCTAssertEqual(
            hexFromData(try xxClientTx.decrypt(xxCt2)),
            fixture.xx.transportRespToInitPlainHex
        )

        // Noise_IK
        let ikI = try NoiseHandshake(
            pattern: .ik,
            role: .initiator,
            localStatic: initStatic,
            remoteStaticPublicKey: respStatic.publicKey,
            prologue: prologue,
            generateEphemeral: { initEph }
        )
        let ikR = try NoiseHandshake(
            pattern: .ik,
            role: .responder,
            localStatic: respStatic,
            prologue: prologue,
            generateEphemeral: { respEph }
        )

        let ikM1 = try ikI.writeMessage(payload: dataFromHex(fixture.ik.payload1Hex))
        XCTAssertEqual(hexFromData(ikM1.message), fixture.ik.msg1Hex)
        let ikR1 = try ikR.readMessage(ikM1.message)
        XCTAssertEqual(hexFromData(ikR1.payload), fixture.ik.payload1Hex)

        let ikM2 = try ikR.writeMessage(payload: dataFromHex(fixture.ik.payload2Hex))
        XCTAssertEqual(hexFromData(ikM2.message), fixture.ik.msg2Hex)
        let ikR2 = try ikI.readMessage(ikM2.message)
        XCTAssertEqual(hexFromData(ikR2.payload), fixture.ik.payload2Hex)

        let ikClientTx = try XCTUnwrap(ikR2.transport)
        let ikServerTx = try XCTUnwrap(ikM2.transport)
        XCTAssertEqual(hexFromData(ikClientTx.handshakeHash), fixture.ik.handshakeHashHex)
        XCTAssertEqual(try ikClientTx.sasCode(), fixture.ik.sasCode)

        let ikCt1 = try ikClientTx.encrypt(dataFromHex(fixture.ik.transportInitToRespPlainHex))
        XCTAssertEqual(hexFromData(ikCt1), fixture.ik.transportInitToRespCipherHex)
        XCTAssertEqual(
            hexFromData(try ikServerTx.decrypt(ikCt1)),
            fixture.ik.transportInitToRespPlainHex
        )

        let ikCt2 = try ikServerTx.encrypt(dataFromHex(fixture.ik.transportRespToInitPlainHex))
        XCTAssertEqual(hexFromData(ikCt2), fixture.ik.transportRespToInitCipherHex)
        XCTAssertEqual(
            hexFromData(try ikClientTx.decrypt(ikCt2)),
            fixture.ik.transportRespToInitPlainHex
        )
    }
}
