import CometKit
import SwiftUI

// One project's name, color and icon.
struct ProjectSettingsView: View {
    private static let swatch: CGFloat = 32
    private static let tile: CGFloat = 52
    private static let tileImage: CGFloat = 32

    let store: CometStore
    let dir: String
    @State private var name: SettingDraft
    @FocusState private var typing: Bool

    init(store: CometStore, dir: String) {
        self.store = store
        self.dir = dir
        _name = State(initialValue: SettingDraft(saved: store.settings?.projects[dir]?.name))
    }

    private var project: ProjectIdentity { store.project(dir) }
    private var savedName: String? { store.settings?.projects[dir]?.name }

    var body: some View {
        List {
            Group {
                Section {
                    HStack(spacing: 12) {
                        ProjectMark(store: store, project: project, size: 30)
                        TextField("Name", text: $name.text, prompt: Text(ProjectIdentity.folderName(dir)).foregroundStyle(CometTheme.fg3))
                            .cometFont(16)
                            .foregroundStyle(CometTheme.fg)
                            .focused($typing)
                            .submitLabel(.done)
                            .autocorrectionDisabled()
                    }
                } header: {
                    Text("Name")
                } footer: {
                    Text("Leave it empty to use the folder’s name. The folder is \(store.displayPath(dir)).")
                }
                Section {
                    colors
                } header: {
                    Text("Color")
                } footer: {
                    Text("The color of the project’s letter, when it has no icon.")
                }
                Section {
                    icons
                } header: {
                    Text("Icon")
                } footer: {
                    Text("An image from the project, such as its logo or favicon. An SVG shows on your Mac, and as the letter here.")
                }
            }
            .listRowBackground(CometTheme.card2)
        }
        .settingsPage(project.name)
        .scrollDismissesKeyboard(.interactively)
        .onChange(of: typing) { if !typing { saveName() } }
        .onChange(of: savedName) { _, saved in name.sync(saved: saved, editing: typing) }
        // A name typed as the connection went saves once the Mac is back.
        .onChange(of: store.canSend) { if store.canSend, !typing { saveName() } }
        .onDisappear(perform: saveName)
        .task(id: store.canSend) { if store.canSend { store.findIcons(in: dir) } }
    }

    private func saveName() {
        if let change = name.change { store.saveProject(dir, name: change) }
    }

    private var colors: some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: Self.swatch + 10), spacing: 8)], spacing: 10) {
            ForEach(ProjectColor.allCases) { color in
                let picked = project.color == color
                Button { store.saveProject(dir, color: .set(color.rawValue)) } label: {
                    ProjectLetter(initial: project.initial, color: color, size: Self.swatch)
                        .padding(3)
                        .overlay(RoundedRectangle(cornerRadius: Self.swatch * 0.25 + 3, style: .continuous).strokeBorder(picked ? CometTheme.accent : .clear, lineWidth: 2))
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(color.displayName)
                .accessibilityAddTraits(picked ? .isSelected : [])
            }
        }
        .disabled(!store.canSend)
        .padding(.vertical, 4)
    }

    @ViewBuilder
    private var icons: some View {
        switch store.iconSearch(in: dir) {
        case .looking:
            note("Looking for images…")
        case .failed(let reason):
            note(reason)
        case .found(let paths) where paths.isEmpty:
            note("No logo, icon or favicon images in this project.")
        case .found(let paths):
            LazyVGrid(columns: [GridItem(.adaptive(minimum: Self.tile), spacing: 8)], spacing: 8) {
                ForEach(paths, id: \.self, content: iconTile)
            }
            .disabled(!store.canSend)
            .padding(.vertical, 4)
        }
        if project.icon != nil {
            Button("Remove Icon", role: .destructive) { store.saveProject(dir, icon: .clear) }
                .cometFont(16)
                .foregroundStyle(CometTheme.red)
                .disabled(!store.canSend)
        }
    }

    private func iconTile(_ path: String) -> some View {
        let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
        let picked = project.icon == path
        return Button { store.saveProject(dir, icon: .set(path)) } label: {
            ProjectImage(store: store, dir: dir, path: path, size: Self.tileImage) {
                Text((path as NSString).pathExtension.uppercased())
                    .cometFont(11, weight: .medium)
                    .foregroundStyle(CometTheme.fg3)
            }
            .frame(width: Self.tile, height: Self.tile)
            .background(CometTheme.fill, in: shape)
            .overlay(shape.strokeBorder(picked ? CometTheme.accent : .clear, lineWidth: 2))
            .contentShape(shape)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(path)
        .accessibilityAddTraits(picked ? .isSelected : [])
    }

    private func note(_ words: String) -> some View {
        Text(words)
            .cometFont(15)
            .foregroundStyle(CometTheme.fg2)
    }
}
