import CometKit
import SwiftUI

struct FilePicker: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let projectName: String
    let query: String
    let results: FileResults
    let selected: Int
    let onPick: (String) -> Void

    var body: some View {
        PickerList(selected: selected) {
            if results.paths.isEmpty {
                PickerMessage(text: results.pending ? "Searching…" : query.isEmpty ? "No files in \(projectName)" : "No files match “\(query)”")
            } else {
                PickerHeader(title: "Files in \(projectName)")
                ForEach(Array(results.paths.enumerated()), id: \.element) { index, path in
                    let name = (path as NSString).lastPathComponent
                    PickerRow(
                        title: highlighted(name, query: query, size: 15, at: dynamicTypeSize),
                        detail: (path as NSString).deletingLastPathComponent,
                        detailFromEnd: true,
                        selected: index == selected
                    ) {
                        FileTypeIcon(path: path)
                    } action: {
                        onPick(path)
                    }
                    .id(PickerPlace.row(index))
                }
            }
        }
    }
}
