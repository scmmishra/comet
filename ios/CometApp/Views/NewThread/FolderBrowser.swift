import CometKit
import SwiftUI

// The folders on the Mac, one level at a time. The core says whether a folder is a Git repo, but not its branch.
struct FolderBrowser: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable var store: CometStore

    private var folderName: String {
        store.fsPath.isEmpty ? "Folders" : URL(fileURLWithPath: store.fsPath).lastPathComponent
    }

    var body: some View {
        VStack(spacing: 0) {
            ZStack {
                Text(folderName)
                    .font(.system(size: 17, weight: .semibold))
                    .foregroundStyle(CometTheme.fg)
                    .lineLimit(1)
                    .padding(.horizontal, 48)
                HStack {
                    if let parent = store.fsParent {
                        GlassCircleButton(systemImage: "chevron.left", label: "Back", size: 34, iconSize: 16) {
                            store.browseFolder(path: parent)
                        }
                    }
                    Spacer()
                }
            }
            .padding(.horizontal, 14)
            .padding(.top, 14)
            .padding(.bottom, 16)
            ScrollView {
                VStack(alignment: .leading, spacing: 8) {
                    folders
                    Text(store.displayPath(store.fsPath))
                        .font(.system(size: 13))
                        .foregroundStyle(CometTheme.fg3)
                        .lineLimit(1)
                        .truncationMode(.head)
                        .padding(.horizontal, 16)
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 16)
            }
            Button("Use “\(folderName)”") {
                store.chooseNewThreadProject(store.fsPath)
                dismiss()
            }
            .buttonStyle(CapsuleButtonStyle(fill: true))
            .lineLimit(1)
            .disabled(store.fsPath.isEmpty || store.fsLoading || store.fsError != nil)
            .padding(.horizontal, 16)
            .padding(.bottom, 12)
        }
        .background(CometTheme.sheet)
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
        .onAppear(perform: store.browseForNewThread)
    }

    @ViewBuilder
    private var folders: some View {
        if store.fsLoading && store.fsEntries.isEmpty {
            Spinner()
                .frame(maxWidth: .infinity, minHeight: 100)
        } else if let error = store.fsError {
            VStack(spacing: 6) {
                Image(systemName: "exclamationmark.circle.fill")
                    .font(.system(size: 24))
                    .foregroundStyle(CometTheme.red)
                    .padding(.bottom, 4)
                Text("Couldn’t open \(folderName)")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(CometTheme.fg)
                Text(error)
                    .font(.system(size: 14))
                    .foregroundStyle(CometTheme.fg2)
                    .multilineTextAlignment(.center)
                    .textSelection(.enabled)
                Button("Retry", action: store.retryFolder)
                    .buttonStyle(CapsuleButtonStyle(kind: .secondary, height: 40))
                    .padding(.top, 10)
            }
            .padding(.horizontal, 20)
            .frame(maxWidth: .infinity, minHeight: 200)
        } else if store.fsEntries.isEmpty {
            Text("No folders in \(folderName)")
                .font(.system(size: 15))
                .foregroundStyle(CometTheme.fg2)
                .frame(maxWidth: .infinity, minHeight: 100)
        } else {
            VStack(spacing: 0) {
                ForEach(Array(store.fsEntries.enumerated()), id: \.element.id) { index, entry in
                    row(entry, divided: index > 0)
                }
            }
            .background(CometTheme.card2, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
            .opacity(store.fsLoading ? 0.5 : 1)
        }
    }

    private func row(_ entry: FsEntry, divided: Bool) -> some View {
        Button {
            store.browseFolder(path: entry.path)
        } label: {
            HStack(spacing: 12) {
                Image(systemName: "folder")
                    .font(.system(size: 19))
                    .foregroundStyle(CometTheme.accent)
                    .frame(width: 30)
                Text(entry.name)
                    .font(.system(size: 16))
                    .foregroundStyle(CometTheme.fg)
                    .lineLimit(1)
                Spacer(minLength: 8)
                if entry.git == true {
                    Label("Git", systemImage: "arrow.triangle.branch")
                        .labelStyle(.titleAndIcon)
                        .font(.system(size: 14))
                        .foregroundStyle(CometTheme.fg2)
                }
                Image(systemName: "chevron.right")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(CometTheme.fg3)
            }
            .padding(.horizontal, 16)
            .frame(minHeight: 50)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .overlay(alignment: .top) {
            if divided { Hairline().padding(.leading, 58) }
        }
    }
}
