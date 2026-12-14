import Foundation

// The fields of a pairing typed by hand. The host is a Tailscale name or an IP address.
public struct ManualPairing: Sendable, Equatable {
    public var host = ""
    public var code = ""
    public var port = String(CometProtocol.defaultPort)
    public var deviceName: String

    public init(deviceName: String) {
        self.deviceName = deviceName
    }

    public var portNumber: Int? {
        Int(port.trimmingCharacters(in: .whitespaces)).flatMap { (1...65535).contains($0) ? $0 : nil }
    }

    public var isReady: Bool { target != nil }

    var target: (host: String?, ip: String?, port: Int, code: String, deviceName: String)? {
        let host = host.trimmingCharacters(in: .whitespacesAndNewlines)
        let name = deviceName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !host.isEmpty, !DeviceCrypto.normalizePairingCode(code).isEmpty, !name.isEmpty, let portNumber else { return nil }
        let isIP = host.allSatisfy { $0.isNumber || $0 == "." || $0 == ":" }
        return (isIP ? nil : host, isIP ? host : nil, portNumber, code, name)
    }
}
