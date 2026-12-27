import CometKit
import SwiftUI

struct ProjectChip: View {
    let chosen: String?
    let projects: [String]
    let project: (String) -> ProjectIdentity
    let detail: (String) -> String
    let onPick: (String) -> Void
    let onBrowse: () -> Void

    var body: some View {
        Menu {
            Section(projects.isEmpty ? "No recent projects" : "Recent") {
                ForEach(projects, id: \.self) { path in
                    Toggle(isOn: Binding(get: { path == chosen }, set: { _ in onPick(path) })) {
                        Text(project(path).name)
                        Text(detail(path))
                    }
                }
            }
            Section {
                Button("Browse Folders…", systemImage: "laptopcomputer", action: onBrowse)
            }
        } label: {
            ContextPill(systemImage: "folder", text: chosen.map { project($0).name } ?? "Choose a project", chevron: true)
        }
        .accessibilityLabel(chosen.map { "Project, \(project($0).name)" } ?? "Choose a project")
    }
}
