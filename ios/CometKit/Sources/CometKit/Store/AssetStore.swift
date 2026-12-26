import Foundation
import Observation

@MainActor
@Observable
public final class AssetStore {
    static let maxReady = 64
    static let missingTTL: TimeInterval = 3

    private enum Entry {
        case pending
        case ready(ImageAttachment)
        case missing(Date)
    }

    private var entries: [String: Entry] = [:]
    private var order: [String] = []

    nonisolated public init() {}

    public static func imageKey(project: String?, path: String) -> String {
        "image:\(project ?? "")\0\(path)"
    }

    public func attachment(forKey key: String) -> ImageAttachment? {
        guard case .ready(let attachment) = entries[key] else { return nil }
        return attachment
    }

    public func isMissing(forKey key: String, now: Date = Date()) -> Bool {
        guard case .missing(let at) = entries[key] else { return false }
        return now.timeIntervalSince(at) < Self.missingTTL
    }

    func needsFetch(key: String, now: Date = Date()) -> Bool {
        switch entries[key] {
        case .none: true
        case .pending, .ready: false
        case .missing(let at): now.timeIntervalSince(at) >= Self.missingTTL
        }
    }

    func markPending(key: String) {
        entries[key] = .pending
    }

    func receive(key: String, mediaType: String?, data: String?, missing: Bool, now: Date = Date()) {
        if !missing, let mediaType, ImageAttachment.types.contains(mediaType), let data, !data.isEmpty {
            entries[key] = .ready(ImageAttachment(mediaType: mediaType, data: data))
            order.removeAll { $0 == key }
            order.append(key)
            while order.count > Self.maxReady {
                entries.removeValue(forKey: order.removeFirst())
            }
        } else {
            entries[key] = .missing(now)
            order.removeAll { $0 == key }
        }
    }

    func resetPending() {
        entries = entries.filter { _, entry in
            if case .pending = entry { return false }
            return true
        }
    }

    func clear() {
        entries = [:]
        order = []
    }
}
