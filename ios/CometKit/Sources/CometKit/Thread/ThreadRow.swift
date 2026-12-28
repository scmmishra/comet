import Foundation

// How the core lays a thread out: which items show, which steps fold into a finished turn, and which group together.
public enum ThreadRow: Sendable, Equatable, Decodable {
    case item(id: String)
    // An older core sends no `kind`.
    case group(id: String, steps: [String], live: Bool, summary: String, kind: String? = nil)
    case fold(id: String, rows: [ThreadRow], durationMs: Double?, stopped: Bool)
    case working(id: String, since: Double?)
    case unknown(id: String)

    private enum CodingKeys: String, CodingKey {
        case type, id, steps, live, summary, kind, rows, durationMs, stopped, since
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let id = try c.decode(String.self, forKey: .id)
        switch try c.decode(String.self, forKey: .type) {
        case "item":
            self = .item(id: id)
        case "group":
            self = .group(
                id: id,
                steps: try c.decode([String].self, forKey: .steps),
                live: try c.decodeIfPresent(Bool.self, forKey: .live) ?? false,
                summary: try c.decodeIfPresent(String.self, forKey: .summary) ?? "",
                kind: try c.decodeIfPresent(String.self, forKey: .kind)
            )
        case "fold":
            self = .fold(
                id: id,
                rows: try c.decode([ThreadRow].self, forKey: .rows),
                durationMs: try c.decodeIfPresent(Double.self, forKey: .durationMs),
                stopped: try c.decodeIfPresent(Bool.self, forKey: .stopped) ?? false
            )
        case "working":
            self = .working(id: id, since: try c.decodeIfPresent(Double.self, forKey: .since))
        default:
            self = .unknown(id: id)
        }
    }

    public var id: String {
        switch self {
        case .item(let id), .group(let id, _, _, _, _), .fold(let id, _, _, _), .working(let id, _), .unknown(let id): id
        }
    }
}

extension TabSessionState {
    // A patch replaces every row from `from` on. A `from` past the end appends, as the Mac app does.
    mutating func patchRows(from: Int, with tail: [ThreadRow]) {
        let kept = rows ?? []
        rows = Array(kept.prefix(max(0, min(from, kept.count)))) + tail
    }
}
