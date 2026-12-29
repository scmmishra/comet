import Foundation

// MARK: - Layout

public struct DrawnView: Decodable, Sendable, Equatable, Identifiable {
    public let id: String
    public let title: String
    public let plugin: String
    public let root: Int

    public init(id: String, title: String, plugin: String, root: Int) {
        self.id = id
        self.title = title
        self.plugin = plugin
        self.root = root
    }
}

public struct TabLayout: Decodable, Sendable, Equatable {
    public let sidebar: DrawnView?
    public let panels: [DrawnView]
    public let cards: [DrawnView]
    // The sidebar and panels whose plugin is not ready yet. A later layout has them.
    public let lateSidebar: String?
    public let latePanels: [String]?

    public init(sidebar: DrawnView? = nil, panels: [DrawnView] = [], cards: [DrawnView] = [], lateSidebar: String? = nil, latePanels: [String]? = nil) {
        self.sidebar = sidebar
        self.panels = panels
        self.cards = cards
        self.lateSidebar = lateSidebar
        self.latePanels = latePanels
    }

    public func waits(forPanel id: String) -> Bool { latePanels?.contains(id) == true }
}

// MARK: - Contributions

public struct PluginEntry: Decodable, Sendable, Equatable, Identifiable {
    public let id: String
    public let title: String

    public init(id: String, title: String) {
        self.id = id
        self.title = title
    }
}

public struct PluginCommand: Decodable, Sendable, Equatable, Identifiable {
    public let id: String
    public let title: String
    public let input: String?

    public init(id: String, title: String, input: String? = nil) {
        self.id = id
        self.title = title
        self.input = input
    }
}

public struct PluginContributions: Decodable, Sendable, Equatable {
    public let panels: [PluginEntry]
    public let setups: [PluginEntry]
    public let commands: [PluginCommand]

    public init(panels: [PluginEntry] = [], setups: [PluginEntry] = [], commands: [PluginCommand] = []) {
        self.panels = panels
        self.setups = setups
        self.commands = commands
    }
}

public struct ProjectSetup: Decodable, Sendable, Equatable, Identifiable {
    public let project: String
    public let id: String
    public let title: String
    // Nil for a setup with no sidebar, and from an older core.
    public let sidebar: String?

    public init(project: String, id: String, title: String, sidebar: String? = nil) {
        self.project = project
        self.id = id
        self.title = title
        self.sidebar = sidebar
    }
}

// MARK: - Primitive Data

public struct PluginBadge: Sendable, Equatable {
    public let text: String
    public let tint: String

    public init(text: String, tint: String = "neutral") {
        self.text = text
        self.tint = tint
    }
}

public struct PluginMessageData: Sendable, Equatable, Identifiable {
    public let id: String
    public let text: String
    public let author: String?
    public let at: Double?
    public let kind: String?
    public let incoming: Bool?

    public init(id: String, text: String, author: String? = nil, at: Double? = nil, kind: String? = nil, incoming: Bool? = nil) {
        self.id = id
        self.text = text
        self.author = author
        self.at = at
        self.kind = kind
        self.incoming = incoming
    }
}

public struct PluginDiffSection: Sendable, Equatable {
    public let label: String?
    public let title: String
    public let note: String?
    public let patch: String

    public init(label: String? = nil, title: String, note: String? = nil, patch: String) {
        self.label = label
        self.title = title
        self.note = note
        self.patch = patch
    }
}

// MARK: - View Tree

public enum UiOp: Decodable, Sendable, Equatable {
    case create(id: Int, type: String)
    case text(id: Int, text: String)
    case set(id: Int, key: String, value: JSONValue)
    case insert(parent: Int, id: Int, before: Int?)
    case remove(parent: Int, id: Int)

    private enum CodingKeys: String, CodingKey {
        case op, id, type, text, key, value, parent, before
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let op = try c.decode(String.self, forKey: .op)
        let id = try c.decode(Int.self, forKey: .id)
        switch op {
        case "create":
            self = .create(id: id, type: try c.decode(String.self, forKey: .type))
        case "text":
            self = .text(id: id, text: try c.decode(String.self, forKey: .text))
        case "set":
            // The core clears a prop by setting it to undefined, which JSON leaves out.
            self = .set(
                id: id,
                key: try c.decode(String.self, forKey: .key),
                value: try c.decodeIfPresent(JSONValue.self, forKey: .value) ?? .null
            )
        case "insert":
            self = .insert(
                parent: try c.decode(Int.self, forKey: .parent),
                id: id,
                before: try c.decodeIfPresent(Int.self, forKey: .before)
            )
        case "remove":
            self = .remove(parent: try c.decode(Int.self, forKey: .parent), id: id)
        default:
            throw DecodingError.dataCorruptedError(forKey: .op, in: c, debugDescription: "Unknown plugin op \(op)")
        }
    }
}

public struct UiNode: Sendable, Equatable {
    private static let textType = "#text"

    public let type: String
    public var props: [String: JSONValue]
    public var children: [Int]
    public var text: String?
    public var parent: Int?

    public init(type: String, props: [String: JSONValue] = [:], children: [Int] = [], text: String? = nil, parent: Int? = nil) {
        self.type = type
        self.props = props
        self.children = children
        self.text = text
        self.parent = parent
    }

    public static func applyOps(_ ops: [UiOp], to nodes: inout [Int: UiNode]) {
        var removed: [Int] = []
        for op in ops {
            switch op {
            case .create(let id, let type):
                nodes[id] = UiNode(type: type)
            case .text(let id, let text):
                nodes[id, default: UiNode(type: textType)].text = text
            case .set(let id, let key, let value):
                nodes[id]?.props[key] = value
            case .insert(let parent, let id, let before):
                guard nodes[parent] != nil, nodes[id] != nil else { continue }
                detach(id, in: &nodes)
                let siblings = nodes[parent]?.children ?? []
                let index = before.flatMap { siblings.firstIndex(of: $0) } ?? siblings.endIndex
                nodes[parent]?.children.insert(id, at: index)
                nodes[id]?.parent = parent
            case .remove(_, let id):
                detach(id, in: &nodes)
                removed.append(id)
            }
        }
        // A node removed and then inserted again in the same batch has moved, so it stays.
        for id in removed where nodes[id]?.parent == nil { drop(id, from: &nodes) }
    }

    private static func detach(_ id: Int, in nodes: inout [Int: UiNode]) {
        guard let parent = nodes[id]?.parent else { return }
        nodes[parent]?.children.removeAll { $0 == id }
        nodes[id]?.parent = nil
    }

    private static func drop(_ id: Int, from nodes: inout [Int: UiNode]) {
        guard let node = nodes.removeValue(forKey: id) else { return }
        for child in node.children { drop(child, from: &nodes) }
    }
}

// MARK: - Search

extension [Int: UiNode] {
    // The same tree, with only the items whose title or subtitle holds the query. Nil when no item under the root does.
    public func matching(_ query: String, under root: Int) -> [Int: UiNode]? {
        let query = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !query.isEmpty else { return self }
        var shown = self
        var found = false
        func keepMatches(in id: Int) {
            guard let node = self[id] else { return }
            shown[id]?.children = node.children.filter { child in
                guard let item = self[child], item.type == "item" else { return true }
                let matches = ["title", "subtitle"].contains { item.string($0)?.localizedStandardContains(query) == true }
                if matches { found = true }
                return matches
            }
            node.children.forEach(keepMatches)
        }
        keepMatches(in: root)
        return found ? shown : nil
    }

    public func containsType(_ type: String, under root: Int) -> Bool {
        var visited: Set<Int> = []
        var stack = [root]
        while let id = stack.popLast() {
            guard visited.insert(id).inserted, let node = self[id] else { continue }
            if node.type == type { return true }
            stack.append(contentsOf: node.children)
        }
        return false
    }
}

// MARK: - Props

extension UiNode {
    public func string(_ key: String) -> String? { props[key]?.string }
    public func bool(_ key: String) -> Bool? { props[key]?.bool }
    public func number(_ key: String) -> Double? { props[key]?.number }
    public func handler(_ key: String) -> Int? { props[key]?["handler"]?.number.flatMap { Int(exactly: $0) } }

    public var badge: PluginBadge? {
        guard let badge = props["badge"], let text = badge["text"]?.string else { return nil }
        return PluginBadge(text: text, tint: badge["tint"]?.string ?? "neutral")
    }

    public var messageItems: [PluginMessageData] {
        (props["items"]?.array ?? []).compactMap { item in
            guard let id = item["id"]?.string, let text = item["text"]?.string else { return nil }
            return PluginMessageData(
                id: id,
                text: text,
                author: item["author"]?.string,
                at: item["at"]?.number,
                kind: item["kind"]?.string,
                incoming: item["incoming"]?.bool
            )
        }
    }

    public var diffSections: [PluginDiffSection] {
        (props["sections"]?.array ?? []).compactMap { section in
            guard let title = section["title"]?.string, let patch = section["patch"]?.string else { return nil }
            return PluginDiffSection(label: section["label"]?.string, title: title, note: section["note"]?.string, patch: patch)
        }
    }
}

private extension JSONValue {
    var string: String? { if case .string(let value) = self { value } else { nil } }
    var bool: Bool? { if case .bool(let value) = self { value } else { nil } }
    var number: Double? { if case .number(let value) = self { value } else { nil } }
    var array: [JSONValue]? { if case .array(let value) = self { value } else { nil } }

    subscript(key: String) -> JSONValue? {
        if case .object(let fields) = self { fields[key] } else { nil }
    }
}
