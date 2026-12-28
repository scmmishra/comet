import Foundation

// The images in a project that can be its icon, as the core last found them.
public enum IconSearch: Sendable, Equatable {
    case looking
    case found([String])
    case failed(String)
}

// A setting the user types. It saves when they leave the field, and stays as typed until the core has it.
public struct SettingDraft: Sendable, Equatable {
    public var text: String
    private var saved: String

    public init(saved: String?) {
        text = saved ?? ""
        self.saved = text
    }

    // Nil while the text is what the core holds. Empty text clears the setting.
    public var change: PatchField? {
        let typed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return text == saved || typed == saved ? nil : PatchField(typed.isEmpty ? nil : typed)
    }

    // A value another client saved takes the place of the text, unless the user is typing it.
    public mutating func sync(saved next: String?, editing: Bool) {
        let next = next ?? ""
        guard next != saved else { return }
        if !editing || change == nil { text = next }
        saved = next
    }
}

extension CometStore {
    // As the Mac's `listed_projects`: the open projects, the recent ones, then the rest that have settings.
    public var listedProjects: [ProjectIdentity] {
        var seen = Set<String>()
        return (tabs.map(\.project) + recentProjects + (settings?.projects.keys.sorted() ?? []))
            .map(project)
            .filter { seen.insert($0.dir).inserted }
    }

    public var canEditProjects: Bool {
        demoMode || coreFeatures.contains(CometProtocol.projectMerge)
    }

    public func saveProject(_ dir: String, name: PatchField = .keep, color: PatchField = .keep, icon: PatchField = .keep) {
        guard canEditProjects else { return }
        saveSettings(.project(dir, name: name, color: color, icon: icon))
    }

    public func iconSearch(in dir: String) -> IconSearch {
        iconSearches[dir]?.state ?? .looking
    }

    public func findIcons(in dir: String) {
        guard !demoMode else {
            iconSearches[dir] = iconSearches[dir] ?? ("", .found([]))
            return
        }
        let reqId = UUID().uuidString.lowercased()
        var state = iconSearch(in: dir)
        if case .failed = state { state = .looking }
        iconSearches[dir] = (reqId, state)
        sendOutbound { try OutboundMessage.projectGet(project: dir, part: "icons", reqId: reqId) }
    }

    // False for an error that answers another request.
    func failIconSearch(reqId: String, message: String) -> Bool {
        guard let dir = iconSearches.first(where: { $0.value.reqId == reqId })?.key else { return false }
        iconSearches[dir]?.state = .failed(message)
        return true
    }
}
