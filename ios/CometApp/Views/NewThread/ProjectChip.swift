import CometKit
import SwiftUI

struct ProjectChip: View {
    let store: CometStore
    let chosen: String?
    let onPick: (String) -> Void
    let onBrowse: () -> Void

    var body: some View {
        Menu {
            Section(store.newThreadProjects.isEmpty ? "No recent projects" : "Recent") {
                ForEach(store.newThreadProjects, id: \.self) { path in
                    Toggle(isOn: Binding(get: { path == chosen }, set: { _ in onPick(path) })) {
                        Text(store.project(path).name)
                        Text(store.displayPath(path))
                    }
                }
            }
            Section {
                Button("Browse Folders…", systemImage: "laptopcomputer", action: onBrowse)
            }
        } label: {
            if let project = chosen.map(store.project) {
                ContextPill(text: project.name, chevron: true) { ProjectMark(store: store, project: project, size: 14) }
            } else {
                ContextPill(systemImage: "folder", text: "Choose a project", chevron: true)
            }
        }
        .accessibilityLabel(chosen.map { "Project, \(store.project($0).name)" } ?? "Choose a project")
    }
}
