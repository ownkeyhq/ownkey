import CryptoKit
import Foundation

public struct OfflineLicense: Decodable, Sendable {
    public let v: Int
    public let productId: String
    public let planId: String
    public let instanceId: String
    public let features: [String]
    public let paidUntil: Date?
    public let trial: Bool
    public let fingerprintHash: String
    public let iat: Int64
    public let exp: Int64
}

private func decodeBase64URL(_ value: String) -> Data? {
    guard !value.isEmpty, value.rangeOfCharacter(from: CharacterSet(charactersIn: "+/=")) == nil else {
        return nil
    }
    let encoded = value.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    let padded = encoded + String(repeating: "=", count: (4 - encoded.utf8.count % 4) % 4)
    guard let data = Data(base64Encoded: padded), data.base64EncodedString() == padded else { return nil }
    return data
}

/// `publicKey` is the app's pinned, unpadded base64url encoding of the raw Ed25519 public key.
public func verifyOfflineLicense(
    _ license: String, publicKey: String, productId: String, instanceId: String,
    fingerprint: String, now: Date = Date()
) throws -> OfflineLicense {
    let parts = license.split(separator: ".", omittingEmptySubsequences: false)
    guard parts.count == 2, !productId.isEmpty, !instanceId.isEmpty, !fingerprint.isEmpty,
          let raw = decodeBase64URL(publicKey),
          let key = try? Curve25519.Signing.PublicKey(rawRepresentation: raw),
          let signature = decodeBase64URL(String(parts[1])),
          key.isValidSignature(signature, for: Data(parts[0].utf8)),
          let payload = decodeBase64URL(String(parts[0])),
          let claims = try? deviceDecoder().decode(OfflineLicense.self, from: payload),
          claims.v == 1, claims.productId.utf8.elementsEqual(productId.utf8),
          claims.instanceId.utf8.elementsEqual(instanceId.utf8), !claims.planId.isEmpty,
          !claims.features.contains(""), !claims.trial || claims.paidUntil != nil,
          Double(claims.iat) <= now.timeIntervalSince1970, now.timeIntervalSince1970 < Double(claims.exp),
          Double(claims.exp) - Double(claims.iat) <= 30 * 86_400
    else { throw DeviceError.invalidOfflineLicense }
    if let end = claims.paidUntil, Double(claims.exp) > end.timeIntervalSince1970 {
        throw DeviceError.invalidOfflineLicense
    }
    let hash = SHA256.hash(data: Data("\(instanceId):\(fingerprint)".utf8))
    guard claims.fingerprintHash == hash.map({ String(format: "%02x", $0) }).joined() else {
        throw DeviceError.invalidOfflineLicense
    }
    return claims
}
