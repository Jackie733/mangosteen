import Foundation
#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif

/// Pure CryptoKit / swift-crypto Noise Protocol Framework (Revision 34) implementation
/// matching `src/core/noise_e2ee.ts` byte-for-byte:
/// - `Noise_XX_25519_AESGCM_SHA256` (initial pairing + 6-digit SAS verification)
/// - `Noise_IK_25519_AESGCM_SHA256` (1-RTT mutually authenticated reconnect)
public enum NoiseCryptoConstants {
    public static let protocolXX = "Noise_XX_25519_AESGCM_SHA256"
    public static let protocolIK = "Noise_IK_25519_AESGCM_SHA256"
    public static let prologue = Data("mangosteen-mobile-e2ee/v1".utf8)
    public static let sasInfo = Data("mangosteen-sas-v1".utf8)
    public static let dhLen = 32
    public static let hashLen = 32
    public static let tagLen = 16
    public static let maxMessageBytes = 65_535
    public static let maxPlaintextBytes = maxMessageBytes - tagLen
}

public enum NoiseError: Error, LocalizedError, Sendable {
    case invalidKeyLength
    case invalidInput(String)
    case invalidTurn(String)
    case weakSharedSecret
    case nonceOverflow
    case authenticationFailed
    case messageTooLarge
    case truncatedMessage(String)

    public var errorDescription: String? {
        switch self {
        case .invalidKeyLength: return "X25519 密钥长度必须为 32 字节"
        case .invalidInput(let msg): return msg
        case .invalidTurn(let msg): return msg
        case .weakSharedSecret: return "检测到无效的弱 X25519 共享密钥"
        case .nonceOverflow: return "Noise 传输 Nonce 溢出，请重新建立连接"
        case .authenticationFailed: return "Noise 密文认证失败（密钥不匹配或数据被篡改）"
        case .messageTooLarge: return "Noise 单帧消息超过 65535 字节上限"
        case .truncatedMessage(let msg): return msg
        }
    }
}

public enum NoisePattern: String, Sendable {
    case xx = "XX"
    case ik = "IK"
}

public enum NoiseRole: String, Sendable {
    case initiator
    case responder
}

public struct X25519KeyPair: Sendable, Equatable {
    public let privateKey: Data
    public let publicKey: Data

    public init(privateKey: Data, publicKey: Data) throws {
        guard privateKey.count == NoiseCryptoConstants.dhLen,
              publicKey.count == NoiseCryptoConstants.dhLen else {
            throw NoiseError.invalidKeyLength
        }
        self.privateKey = privateKey
        self.publicKey = publicKey
    }

    public static func generate() -> X25519KeyPair {
        let priv = Curve25519.KeyAgreement.PrivateKey()
        return try! X25519KeyPair(
            privateKey: priv.rawRepresentation,
            publicKey: priv.publicKey.rawRepresentation
        )
    }

    public static func fromPrivateKey(_ rawPrivate: Data) throws -> X25519KeyPair {
        guard rawPrivate.count == NoiseCryptoConstants.dhLen else {
            throw NoiseError.invalidKeyLength
        }
        let priv = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: rawPrivate)
        return try X25519KeyPair(
            privateKey: priv.rawRepresentation,
            publicKey: priv.publicKey.rawRepresentation
        )
    }
}

public enum Base64URL {
    public static func encode(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    public static func decode(_ string: String) throws -> Data {
        var base64 = string.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        let rem = base64.count % 4
        if rem > 0 {
            base64.append(String(repeating: "=", count: 4 - rem))
        }
        guard let data = Data(base64Encoded: base64) else {
            throw NoiseError.invalidInput("无效的 Base64URL 编码")
        }
        return data
    }
}

public func sha256Data(_ data: Data) -> Data {
    Data(SHA256.hash(data: data))
}

public func hmacSha256Data(key: Data, data: Data) -> Data {
    let mac = HMAC<SHA256>.authenticationCode(for: data, using: SymmetricKey(data: key))
    return Data(mac)
}

/// Noise Rev 34 Section 4.3 HKDF-2 using HMAC-SHA256.
public func noiseHkdf2(chainingKey: Data, inputKeyMaterial: Data) -> (Data, Data) {
    let tempKey = hmacSha256Data(key: chainingKey, data: inputKeyMaterial)
    let out1 = hmacSha256Data(key: tempKey, data: Data([0x01]))
    var secondInput = out1
    secondInput.append(0x02)
    let out2 = hmacSha256Data(key: tempKey, data: secondInput)
    return (out1, out2)
}

public func x25519Dh(privateKey: Data, publicKey: Data) throws -> Data {
    guard privateKey.count == NoiseCryptoConstants.dhLen,
          publicKey.count == NoiseCryptoConstants.dhLen else {
        throw NoiseError.invalidKeyLength
    }
    let priv = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: privateKey)
    let pub = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: publicKey)
    let secret = try priv.sharedSecretFromKeyAgreement(with: pub)
    let raw = secret.withUnsafeBytes { Data($0) }
    if raw.allSatisfy({ $0 == 0 }) {
        throw NoiseError.weakSharedSecret
    }
    return raw
}

/// Derives a deterministic 6-digit SAS code ("582913") from the 32-byte Noise handshake hash.
public func deriveSasCode(handshakeHash: Data) throws -> String {
    guard handshakeHash.count == NoiseCryptoConstants.hashLen else {
        throw NoiseError.invalidInput("handshakeHash 必须为 32 字节")
    }
    let mac = hmacSha256Data(key: handshakeHash, data: NoiseCryptoConstants.sasInfo)
    let rawU32 = (UInt32(mac[0]) << 24)
        | (UInt32(mac[1]) << 16)
        | (UInt32(mac[2]) << 8)
        | UInt32(mac[3])
    return String(format: "%06u", rawU32 % 1_000_000)
}

/// Formats a 6-digit SAS code as "582 913".
public func formatSasCode(_ code: String) -> String {
    let digits = code.filter(\.isNumber)
    guard digits.count == 6 else { return code }
    let idx = digits.index(digits.startIndex, offsetBy: 3)
    return "\(digits[..<idx]) \(digits[idx...])"
}

/// Formats a 16-hex-character public key fingerprint ("3D8A · 6F09 · 92A1 · E5B2").
public func formatPublicKeyFingerprint(_ publicKey: Data) -> String {
    let digest = sha256Data(publicKey)
    let hex = digest.prefix(8).map { String(format: "%02X", $0) }.joined()
    let groups = stride(from: 0, to: 16, by: 4).map { offset -> String in
        let start = hex.index(hex.startIndex, offsetBy: offset)
        let end = hex.index(start, offsetBy: 4)
        return String(hex[start..<end])
    }
    return groups.joined(separator: " · ")
}

/// Computes the opaque 32-hex Blind Relay mailbox ID matching `computeRelayMailboxId` in TypeScript.
public func computeRelayMailboxId(runtimeId: String, runtimePublicKeyB64: String) -> String {
    let input = Data("mangosteen-mailbox-v1:\(runtimeId):\(runtimePublicKeyB64)".utf8)
    return sha256Data(input).prefix(16).map { String(format: "%02x", $0) }.joined()
}

private func encodeAesGcmNonce(_ n: UInt64) throws -> AES.GCM.Nonce {
    var bytes = Data(count: 12)
    var big = n.bigEndian
    withUnsafeBytes(of: &big) { src in
        bytes.replaceSubrange(4..<12, with: src)
    }
    return try AES.GCM.Nonce(data: bytes)
}

public final class NoiseCipherState: @unchecked Sendable {
    private var key: SymmetricKey?
    private var nonce: UInt64 = 0

    public init(key: Data? = nil) throws {
        if let key {
            try initializeKey(key)
        }
    }

    public func initializeKey(_ keyData: Data?) throws {
        guard let keyData else {
            self.key = nil
            self.nonce = 0
            return
        }
        guard keyData.count == 32 else {
            throw NoiseError.invalidKeyLength
        }
        self.key = SymmetricKey(data: keyData)
        self.nonce = 0
    }

    public var hasKey: Bool { key != nil }

    public func encryptWithAd(_ ad: Data, plaintext: Data) throws -> Data {
        guard let key else { return plaintext }
        guard nonce < UInt64.max else { throw NoiseError.nonceOverflow }
        let gcmNonce = try encodeAesGcmNonce(nonce)
        let sealed = try AES.GCM.seal(plaintext, using: key, nonce: gcmNonce, authenticating: ad)
        nonce += 1
        var out = Data(capacity: sealed.ciphertext.count + sealed.tag.count)
        out.append(sealed.ciphertext)
        out.append(sealed.tag)
        return out
    }

    public func decryptWithAd(_ ad: Data, ciphertext: Data) throws -> Data {
        guard let key else { return ciphertext }
        guard nonce < UInt64.max else { throw NoiseError.nonceOverflow }
        guard ciphertext.count >= NoiseCryptoConstants.tagLen else {
            throw NoiseError.authenticationFailed
        }
        let splitIdx = ciphertext.count - NoiseCryptoConstants.tagLen
        let body = ciphertext.prefix(splitIdx)
        let tag = ciphertext.suffix(NoiseCryptoConstants.tagLen)
        let gcmNonce = try encodeAesGcmNonce(nonce)
        do {
            let box = try AES.GCM.SealedBox(nonce: gcmNonce, ciphertext: body, tag: tag)
            let pt = try AES.GCM.open(box, using: key, authenticating: ad)
            nonce += 1
            return pt
        } catch {
            throw NoiseError.authenticationFailed
        }
    }
}

private final class NoiseSymmetricState {
    private let cipher: NoiseCipherState
    private var ck: Data
    private var h: Data

    init(protocolName: String) {
        let nameBytes = Data(protocolName.utf8)
        if nameBytes.count <= NoiseCryptoConstants.hashLen {
            var padded = Data(count: NoiseCryptoConstants.hashLen)
            padded.replaceSubrange(0..<nameBytes.count, with: nameBytes)
            self.h = padded
        } else {
            self.h = sha256Data(nameBytes)
        }
        self.ck = self.h
        self.cipher = try! NoiseCipherState(key: nil)
    }

    func mixKey(_ ikm: Data) throws {
        let (nextCk, tempK) = noiseHkdf2(chainingKey: ck, inputKeyMaterial: ikm)
        ck = nextCk
        try cipher.initializeKey(tempK)
    }

    func mixHash(_ data: Data) {
        var combined = Data(capacity: h.count + data.count)
        combined.append(h)
        combined.append(data)
        h = sha256Data(combined)
    }

    func encryptAndHash(_ plaintext: Data) throws -> Data {
        let ct = try cipher.encryptWithAd(h, plaintext: plaintext)
        mixHash(ct)
        return ct
    }

    func decryptAndHash(_ ciphertext: Data) throws -> Data {
        let pt = try cipher.decryptWithAd(h, ciphertext: ciphertext)
        mixHash(ciphertext)
        return pt
    }

    var hasKey: Bool { cipher.hasKey }
    var handshakeHash: Data { h }

    func split() throws -> (NoiseCipherState, NoiseCipherState) {
        let (k1, k2) = noiseHkdf2(chainingKey: ck, inputKeyMaterial: Data())
        return (try NoiseCipherState(key: k1), try NoiseCipherState(key: k2))
    }
}

/// Post-handshake bidirectional Noise transport cipher pair.
public final class NoiseTransport: @unchecked Sendable {
    public let handshakeHash: Data
    public let remoteStaticPublicKey: Data
    private let sendCipher: NoiseCipherState
    private let recvCipher: NoiseCipherState

    init(
        sendCipher: NoiseCipherState,
        recvCipher: NoiseCipherState,
        handshakeHash: Data,
        remoteStaticPublicKey: Data
    ) {
        self.sendCipher = sendCipher
        self.recvCipher = recvCipher
        self.handshakeHash = handshakeHash
        self.remoteStaticPublicKey = remoteStaticPublicKey
    }

    public func encrypt(_ plaintext: Data) throws -> Data {
        guard plaintext.count <= NoiseCryptoConstants.maxPlaintextBytes else {
            throw NoiseError.messageTooLarge
        }
        return try sendCipher.encryptWithAd(Data(), plaintext: plaintext)
    }

    public func decrypt(_ ciphertext: Data) throws -> Data {
        guard ciphertext.count <= NoiseCryptoConstants.maxMessageBytes else {
            throw NoiseError.messageTooLarge
        }
        return try recvCipher.decryptWithAd(Data(), ciphertext: ciphertext)
    }

    public func sasCode() throws -> String {
        try deriveSasCode(handshakeHash: handshakeHash)
    }
}

private enum HandshakeToken {
    case e, s, ee, es, se, ss
}

public final class NoiseHandshake {
    public let pattern: NoisePattern
    public let role: NoiseRole
    private let symmetric: NoiseSymmetricState
    private let localStatic: X25519KeyPair
    private var localEphemeral: X25519KeyPair?
    private var remoteStatic: Data?
    private var remoteEphemeral: Data?
    private let generateEphemeral: () -> X25519KeyPair
    private var stepIndex = 0
    private var completedTransport: NoiseTransport?

    private static let patterns: [NoisePattern: [[HandshakeToken]]] = [
        .xx: [
            [.e],
            [.e, .ee, .s, .es],
            [.s, .se],
        ],
        .ik: [
            [.e, .es, .s, .ss],
            [.e, .ee, .se],
        ],
    ]

    public init(
        pattern: NoisePattern,
        role: NoiseRole,
        localStatic: X25519KeyPair,
        remoteStaticPublicKey: Data? = nil,
        prologue: Data = NoiseCryptoConstants.prologue,
        generateEphemeral: @escaping () -> X25519KeyPair = X25519KeyPair.generate
    ) throws {
        self.pattern = pattern
        self.role = role
        self.localStatic = localStatic
        self.generateEphemeral = generateEphemeral

        let protocolName = pattern == .xx ? NoiseCryptoConstants.protocolXX : NoiseCryptoConstants.protocolIK
        self.symmetric = NoiseSymmetricState(protocolName: protocolName)
        self.symmetric.mixHash(prologue)

        if pattern == .ik {
            if role == .initiator {
                guard let remoteStaticPublicKey, remoteStaticPublicKey.count == NoiseCryptoConstants.dhLen else {
                    throw NoiseError.invalidInput("Noise_IK initiator 必须提供 32 字节服务端静态公钥")
                }
                self.remoteStatic = remoteStaticPublicKey
                self.symmetric.mixHash(remoteStaticPublicKey)
            } else {
                self.symmetric.mixHash(localStatic.publicKey)
            }
        }
    }

    public var isComplete: Bool { completedTransport != nil }
    public var remoteStaticPublicKey: Data? { remoteStatic }

    private func expectTurn(isWrite: Bool) throws -> [HandshakeToken] {
        let msgs = Self.patterns[pattern]!
        guard stepIndex < msgs.count else {
            throw NoiseError.invalidTurn("Noise 握手已经结束")
        }
        let initiatorSends = (stepIndex % 2) == 0
        let myWrite = (role == .initiator) ? initiatorSends : !initiatorSends
        guard isWrite == myWrite else {
            throw NoiseError.invalidTurn("Noise 握手阶段 \(stepIndex) 方向不匹配")
        }
        return msgs[stepIndex]
    }

    private func maybeFinalize() throws -> NoiseTransport? {
        let msgs = Self.patterns[pattern]!
        guard stepIndex >= msgs.count else { return nil }
        guard let rs = remoteStatic else {
            throw NoiseError.invalidTurn("握手完成时缺少对端静态公钥")
        }
        let (c1, c2) = try symmetric.split()
        let tx = NoiseTransport(
            sendCipher: role == .initiator ? c1 : c2,
            recvCipher: role == .initiator ? c2 : c1,
            handshakeHash: symmetric.handshakeHash,
            remoteStaticPublicKey: rs
        )
        completedTransport = tx
        return tx
    }

    public func writeMessage(payload: Data = Data()) throws -> (message: Data, transport: NoiseTransport?) {
        let tokens = try expectTurn(isWrite: true)
        var out = Data()

        for token in tokens {
            switch token {
            case .e:
                let eph = generateEphemeral()
                localEphemeral = eph
                out.append(eph.publicKey)
                symmetric.mixHash(eph.publicKey)
            case .s:
                out.append(try symmetric.encryptAndHash(localStatic.publicKey))
            case .ee:
                guard let e = localEphemeral, let re = remoteEphemeral else {
                    throw NoiseError.invalidTurn("缺少 ee 密钥")
                }
                try symmetric.mixKey(try x25519Dh(privateKey: e.privateKey, publicKey: re))
            case .es:
                if role == .initiator {
                    guard let e = localEphemeral, let rs = remoteStatic else {
                        throw NoiseError.invalidTurn("缺少 es 密钥")
                    }
                    try symmetric.mixKey(try x25519Dh(privateKey: e.privateKey, publicKey: rs))
                } else {
                    guard let re = remoteEphemeral else {
                        throw NoiseError.invalidTurn("缺少 es 密钥")
                    }
                    try symmetric.mixKey(try x25519Dh(privateKey: localStatic.privateKey, publicKey: re))
                }
            case .se:
                if role == .initiator {
                    guard let re = remoteEphemeral else {
                        throw NoiseError.invalidTurn("缺少 se 密钥")
                    }
                    try symmetric.mixKey(try x25519Dh(privateKey: localStatic.privateKey, publicKey: re))
                } else {
                    guard let e = localEphemeral, let rs = remoteStatic else {
                        throw NoiseError.invalidTurn("缺少 se 密钥")
                    }
                    try symmetric.mixKey(try x25519Dh(privateKey: e.privateKey, publicKey: rs))
                }
            case .ss:
                guard let rs = remoteStatic else {
                    throw NoiseError.invalidTurn("缺少 ss 密钥")
                }
                try symmetric.mixKey(try x25519Dh(privateKey: localStatic.privateKey, publicKey: rs))
            }
        }

        out.append(try symmetric.encryptAndHash(payload))
        guard out.count <= NoiseCryptoConstants.maxMessageBytes else {
            throw NoiseError.messageTooLarge
        }
        stepIndex += 1
        return (out, try maybeFinalize())
    }

    public func readMessage(_ message: Data) throws -> (payload: Data, transport: NoiseTransport?) {
        let tokens = try expectTurn(isWrite: false)
        guard message.count <= NoiseCryptoConstants.maxMessageBytes else {
            throw NoiseError.messageTooLarge
        }
        var offset = message.startIndex

        for token in tokens {
            switch token {
            case .e:
                guard let next = message.index(offset, offsetBy: NoiseCryptoConstants.dhLen, limitedBy: message.endIndex) else {
                    throw NoiseError.truncatedMessage("握手消息截断（缺少 e）")
                }
                let re = Data(message[offset..<next])
                offset = next
                remoteEphemeral = re
                symmetric.mixHash(re)
            case .s:
                let len = symmetric.hasKey ? (NoiseCryptoConstants.dhLen + NoiseCryptoConstants.tagLen) : NoiseCryptoConstants.dhLen
                guard let next = message.index(offset, offsetBy: len, limitedBy: message.endIndex) else {
                    throw NoiseError.truncatedMessage("握手消息截断（缺少 s）")
                }
                let encStatic = Data(message[offset..<next])
                offset = next
                let decrypted = try symmetric.decryptAndHash(encStatic)
                guard decrypted.count == NoiseCryptoConstants.dhLen else {
                    throw NoiseError.invalidKeyLength
                }
                remoteStatic = decrypted
            case .ee:
                guard let e = localEphemeral, let re = remoteEphemeral else {
                    throw NoiseError.invalidTurn("缺少 ee 密钥")
                }
                try symmetric.mixKey(try x25519Dh(privateKey: e.privateKey, publicKey: re))
            case .es:
                if role == .initiator {
                    guard let e = localEphemeral, let rs = remoteStatic else {
                        throw NoiseError.invalidTurn("缺少 es 密钥")
                    }
                    try symmetric.mixKey(try x25519Dh(privateKey: e.privateKey, publicKey: rs))
                } else {
                    guard let re = remoteEphemeral else {
                        throw NoiseError.invalidTurn("缺少 es 密钥")
                    }
                    try symmetric.mixKey(try x25519Dh(privateKey: localStatic.privateKey, publicKey: re))
                }
            case .se:
                if role == .initiator {
                    guard let re = remoteEphemeral else {
                        throw NoiseError.invalidTurn("缺少 se 密钥")
                    }
                    try symmetric.mixKey(try x25519Dh(privateKey: localStatic.privateKey, publicKey: re))
                } else {
                    guard let e = localEphemeral, let rs = remoteStatic else {
                        throw NoiseError.invalidTurn("缺少 se 密钥")
                    }
                    try symmetric.mixKey(try x25519Dh(privateKey: e.privateKey, publicKey: rs))
                }
            case .ss:
                guard let rs = remoteStatic else {
                    throw NoiseError.invalidTurn("缺少 ss 密钥")
                }
                try symmetric.mixKey(try x25519Dh(privateKey: localStatic.privateKey, publicKey: rs))
            }
        }

        let payload = try symmetric.decryptAndHash(Data(message[offset..<message.endIndex]))
        stepIndex += 1
        return (payload, try maybeFinalize())
    }
}
