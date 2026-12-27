import Testing
@testable import CometKit

@MainActor
struct CometStorePairingTests {
    @Test func `only another Mac or none is a Mac left behind, not a lost connection or the demo`() {
        func mac(_ id: String) -> PairedMac { PairedMac(deviceId: "d", deviceName: "iPhone", hostname: id, host: id, ip: nil, port: 7420, serverId: id) }
        let connected = ConnectionState.connected(mac("a"))
        for state in [ConnectionState.unpaired, .revoked(macName: "a", reason: ""), .pairingPending(confirmCode: "1", hostname: "b"), .connected(mac("b"))] {
            #expect(state.hasLeftMac(of: connected), "\(state)")
        }
        for state in [ConnectionState.reconnecting(mac("a"), reason: ""), .disconnected(mac("a"), reason: ""), .connected(mac("a"))] {
            #expect(!state.hasLeftMac(of: connected), "\(state)")
        }
        #expect(!connected.hasLeftMac(of: .unpaired))
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.enableDemoMode()
        #expect(!store.connectionState.hasLeftMac(of: connected) && !connected.hasLeftMac(of: store.connectionState), "Settings has the demo's switch")
    }

    @Test func `manual pairing is ready once the host, the code and a valid port are in`() {
        var form = ManualPairing(deviceName: "Shivam’s iPhone")
        #expect(form.port == "7420")
        #expect(!form.isReady)
        form.host = " shivams-laptop.tail1a2b.ts.net "
        #expect(!form.isReady, "the code is missing")
        form.code = "--"
        #expect(!form.isReady, "a code with no letters or digits is no code")
        form.code = "abcd-1234"
        #expect(form.isReady)
        #expect(form.target?.host == "shivams-laptop.tail1a2b.ts.net")
        #expect(form.target?.ip == nil)
        form.port = "70000"
        #expect(form.portNumber == nil)
        #expect(!form.isReady)
        form.port = "7421"
        form.host = "100.116.195.120"
        #expect(form.target?.ip == "100.116.195.120")
        #expect(form.target?.host == nil)
        #expect(form.target?.port == 7421)
        form.deviceName = " "
        #expect(!form.isReady)
    }

    @Test func `a pairing that drops or is declined ends failed, with the reason`() {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.handleConnectionEvent(.connecting(host: "mac"))
        #expect(store.connectionState == .connecting(host: "mac"))
        store.handleConnectionEvent(.disconnected(reason: "Timed out", revoked: false))
        #expect(store.connectionState == .pairingFailed(reason: "Timed out"))

        store.cancelPairing()
        #expect(store.connectionState == .unpaired)

        store.handleConnectionEvent(.connecting(host: "mac"))
        store.handleConnectionEvent(.pairingPending(confirmCode: "482 913", hostname: "Mac", expiresAt: .now))
        store.handleConnectionEvent(.disconnected(reason: "Declined on the Mac", revoked: true))
        #expect(store.connectionState == .pairingFailed(reason: "Declined on the Mac"))
        #expect(store.notice == nil, "the failure is the pairing's, not an app error")
    }

    @Test func `a link that is not a pairing code fails the pairing`() {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.pair(uri: "https://example.com", deviceName: "iPhone")
        guard case .pairingFailed = store.connectionState else {
            Issue.record("expected a failed pairing, got \(store.connectionState)")
            return
        }
    }

    @Test func `a link that is not a pairing code leaves a paired Mac connected`() {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.enableDemoMode()
        let state = store.connectionState
        store.pair(uri: "comet://open?dir=/tmp", deviceName: "iPhone")
        #expect(store.connectionState == state)
    }
}
