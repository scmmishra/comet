import Foundation
import Network
import os

/// Bridges a loopback TCP WebSocket connection (`NWProtocolWebSocket`) onto a local `AF_UNIX` core socket.
/// Apple's `NWProtocolWebSocket` framer rejects `NWEndpoint.unix` directly, while plain `NWParameters.tcp`
/// connects over `AF_UNIX` cleanly.
final class LocalUnixRelay: @unchecked Sendable {
    private let listener: NWListener
    private let unixPath: String
    private let queue = DispatchQueue(label: "dev.comet.ios.unixrelay")
    private var tcpConn: NWConnection?
    private var unixConn: NWConnection?
    private var closed = false

    private(set) var port: UInt16 = 0

    init(unixPath: String) throws {
        self.unixPath = unixPath
        self.listener = try NWListener(using: .tcp, on: .any)
    }

    func start() async throws -> UInt16 {
        let once = OSAllocatedUnfairLock(initialState: false)
        listener.newConnectionHandler = { [weak self] accepted in
            self?.attach(tcp: accepted)
        }
        let p: UInt16 = try await withCheckedThrowingContinuation { cont in
            listener.stateUpdateHandler = { [weak self] state in
                guard let self else { return }
                switch state {
                case .ready:
                    if let port = self.listener.port?.rawValue, once.withLock({ let w = $0; $0 = true; return !w }) {
                        cont.resume(returning: port)
                    }
                case .failed(let err):
                    if once.withLock({ let w = $0; $0 = true; return !w }) {
                        cont.resume(throwing: err)
                    }
                case .cancelled:
                    if once.withLock({ let w = $0; $0 = true; return !w }) {
                        cont.resume(throwing: CancellationError())
                    }
                default:
                    break
                }
            }
            listener.start(queue: queue)
        }
        self.port = p
        return p
    }

    func stop() {
        queue.async { [weak self] in
            guard let self, !self.closed else { return }
            self.closed = true
            self.listener.cancel()
            self.tcpConn?.cancel()
            self.unixConn?.cancel()
            self.tcpConn = nil
            self.unixConn = nil
        }
    }

    private func attach(tcp: NWConnection) {
        guard !closed else {
            tcp.cancel()
            return
        }
        tcpConn?.cancel()
        unixConn?.cancel()

        let unix = NWConnection(to: .unix(path: unixPath), using: .tcp)
        tcpConn = tcp
        unixConn = unix

        tcp.stateUpdateHandler = { [weak self] state in
            if case .failed = state { self?.stop() }
            if case .cancelled = state { self?.stop() }
        }
        unix.stateUpdateHandler = { [weak self] state in
            if case .failed = state { self?.stop() }
            if case .cancelled = state { self?.stop() }
        }

        tcp.start(queue: queue)
        unix.start(queue: queue)

        pump(from: tcp, to: unix)
        pump(from: unix, to: tcp)
    }

    private func pump(from src: NWConnection, to dst: NWConnection) {
        src.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, isComplete, error in
            guard let self, !self.closed else { return }
            if let data, !data.isEmpty {
                dst.send(content: data, completion: .contentProcessed { _ in })
            }
            if isComplete || error != nil {
                dst.send(content: nil, isComplete: true, completion: .contentProcessed { _ in })
                return
            }
            self.pump(from: src, to: dst)
        }
    }
}
