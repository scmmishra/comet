import CometKit
import SwiftUI

// How each project shows in Comet, on every device.
struct ProjectsView: View {
    let store: CometStore

    var body: some View {
        let projects = store.listedProjects
        List {
            Section {
                if projects.isEmpty {
                    Text("No projects yet.")
                        .cometFont(15)
                        .foregroundStyle(CometTheme.fg2)
                }
                ForEach(projects) { project in
                    if store.canEditProjects {
                        NavigationLink(value: SettingsPage.project(project.dir)) { row(project) }
                    } else {
                        row(project)
                    }
                }
            } footer: {
                if !store.canEditProjects {
                    Text("To change a project here, update Comet on your Mac.")
                }
            }
            .listRowBackground(CometTheme.card2)
        }
        .settingsPage("Projects")
    }

    private func row(_ project: ProjectIdentity) -> some View {
        HStack(spacing: 12) {
            ProjectMark(store: store, project: project, size: 30)
            VStack(alignment: .leading, spacing: 1) {
                Text(project.name)
                    .cometFont(16)
                    .foregroundStyle(CometTheme.fg)
                Text(store.displayPath(project.dir))
                    .cometFont(13)
                    .foregroundStyle(CometTheme.fg2)
                    .truncationMode(.head)
            }
            .lineLimit(1)
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
    }
}
