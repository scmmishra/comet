import Foundation

// How Comet names and draws a project, as the Mac's `project_label` and `project_mark`: a worktree is its main project,
// and the name, color and icon are the ones set in Settings, else the folder's name.
public struct ProjectIdentity: Sendable, Equatable, Identifiable {
    // The folder of the project. For a worktree, its main checkout.
    public let dir: String
    public let name: String
    public let color: ProjectColor?
    // A path inside `dir`.
    public let icon: String?

    public var id: String { dir }
    public var initial: String { name.prefix(1).uppercased() }

    init(dir: String, name: String, color: ProjectColor? = nil, icon: String? = nil) {
        self.dir = dir
        self.name = name
        self.color = color
        self.icon = icon
    }

    init(dir: String, settings: ProjectSettings?) {
        self.init(dir: dir, name: settings?.name ?? Self.folderName(dir), color: settings?.color.flatMap(ProjectColor.init), icon: settings?.icon)
    }

    public static func folderName(_ path: String) -> String {
        path.split(separator: "/").last.map(String.init) ?? path
    }
}

extension CometStore {
    // The core says which folder is a worktree in its Space, so until that is read a worktree is a project of its own.
    public func project(_ path: String) -> ProjectIdentity {
        let dir = spaces[path]?.worktree?.main ?? path
        return ProjectIdentity(dir: dir, settings: settings?.projects[dir])
    }
}
