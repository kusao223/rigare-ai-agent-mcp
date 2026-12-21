// Rigare AI Agent public macOS Secure Enclave signing helper (client-side only).
// Client-side key creation is hardware backed on supported Macs, but the
// remote service CANNOT independently attest that hardware created the key.
import Foundation
import CryptoKit
import Security

let service = "com.mgf.raa.signer.v1"
let account = "device-key"

func getKeyData() throws -> Data? {
    let q: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: service,
        kSecAttrAccount as String: account,
        kSecReturnData as String: true,
        kSecMatchLimit as String: kSecMatchLimitOne
    ]
    var item: CFTypeRef?
    let status = SecItemCopyMatching(q as CFDictionary, &item)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess, let value = item as? Data else {
        throw NSError(domain: "RAA.Keychain", code: Int(status))
    }
    return value
}

func existingKey() throws -> SecureEnclave.P256.Signing.PrivateKey {
    guard let representation = try getKeyData() else {
        throw NSError(domain:"RAA", code: 20,
            userInfo:[NSLocalizedDescriptionKey:"Secure Enclave key not enrolled"])
    }
    return try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: representation)
}

func publicKey() throws -> String {
    // Base64url without padding. The server expects uncompressed SEC1 format.
    return try existingKey().publicKey.x963Representation.base64EncodedString()
        .replacingOccurrences(of:"+", with:"-")
        .replacingOccurrences(of:"/", with:"_")
        .replacingOccurrences(of:"=", with:"")
}

func makeKey() throws -> String {
    guard SecureEnclave.isAvailable else {
        throw NSError(domain:"RAA", code:21,
            userInfo:[NSLocalizedDescriptionKey:"Secure Enclave not available"])
    }
    if try getKeyData() != nil { return try publicKey() }
    var error: Unmanaged<CFError>?
    guard let access = SecAccessControlCreateWithFlags(
        kCFAllocatorDefault, kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
        .privateKeyUsage, &error) else {
        if let error = error?.takeRetainedValue() { throw error as Error }
        throw NSError(domain:"RAA",code:22)
    }
    let privateKey = try SecureEnclave.P256.Signing.PrivateKey(accessControl: access)
    // This is an encrypted handle to hardware-bound key material, not exportable
    // plaintext key bytes. Stored in a ThisDeviceOnly Keychain record.
    let q: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: service,
        kSecAttrAccount as String: account,
        kSecValueData as String: privateKey.dataRepresentation,
        kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly
    ]
    let status = SecItemAdd(q as CFDictionary, nil)
    guard status == errSecSuccess else {
        throw NSError(domain:"RAA.Keychain", code:Int(status))
    }
    return try publicKey()
}

func sign(_ message: Data) throws -> String {
    let signature = try existingKey().signature(for:message).derRepresentation
    return signature.base64EncodedString()
        .replacingOccurrences(of:"+", with:"-")
        .replacingOccurrences(of:"/", with:"_")
        .replacingOccurrences(of:"=", with:"")
}

do {
    guard CommandLine.arguments.count == 2 else { throw NSError(domain:"RAA",code:30) }
    switch CommandLine.arguments[1] {
    case "init": print(try makeKey())
    case "public": print(try publicKey())
    case "sign":
        let message = FileHandle.standardInput.readDataToEndOfFile()
        if message.count > 4096 { throw NSError(domain:"RAA",code:31) }
        print(try sign(message))
    default: throw NSError(domain:"RAA",code:32)
    }
} catch {
    fputs("Rigare AI Agent Secure Enclave operation failed (key unavailable/locked)\n", stderr)
    exit(1)
}
