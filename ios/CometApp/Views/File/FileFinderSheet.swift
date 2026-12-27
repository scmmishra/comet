import CometKit
import SwiftUI

// Search Files: the files of the open thread's project, by name.
struct FileFinderSheet: View {
    @Environment(\.dismiss) private var dismiss
    let store: CometStore
    let project: String
    let onOpen: (FileReference) -> Void

    @State private var finder = FileFinder()

    private var results: FileResults { store.fileResults(project: project, query: finder.query, for: .finder) }
    private var projectName: String { store.project(project).name }

    var body: some View {
        let results = results
        let selected = finder.selectedRow(among: results.paths.count)
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .cometFont(16, weight: .medium)
                    .foregroundStyle(CometTheme.fg2)
                KeyField(text: $finder.query, placeholder: "Search files in \(projectName)", asks: 1, onKey: key)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, 14)
            .frame(minHeight: 48)
            .background(CometTheme.fill, in: Capsule())
            .padding(.horizontal, 16)
            .padding(.top, 20)
            .padding(.bottom, 8)
            PickerScroll(selected: selected) {
                FileRows(projectName: projectName, query: finder.query, results: results, selected: selected, onPick: open)
            }
            .contentMargins(.horizontal, 10, for: .scrollContent)
            .scrollDismissesKeyboard(.immediately)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(CometTheme.sheet)
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
        .task(id: finder.query) { store.searchFiles(project: project, query: finder.query, for: .finder) }
    }

    private func key(_ key: ComposerKey, shift: Bool) -> Bool {
        let paths = results.paths
        switch key {
        case .up: finder.move(by: -1, among: paths.count)
        case .down: finder.move(by: 1, among: paths.count)
        case .enter:
            let row = finder.selectedRow(among: paths.count)
            if paths.indices.contains(row) { open(paths[row]) }
        case .escape: dismiss()
        }
        return true
    }

    private func open(_ path: String) {
        onOpen(FileReference(path: path, line: nil))
    }
}
