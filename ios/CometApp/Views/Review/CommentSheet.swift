import CometKit
import SwiftUI

// A tapped line of a review, with the hunk its comment may reach over.
struct CommentTarget: Identifiable {
    let id = UUID()
    let path: String
    let hunk: DiffHunk
    let spans: [[SyntaxSpan]]?
    let line: Int
    fileprivate let numberWidth: CGFloat
    fileprivate let longest: Int

    init(path: String, hunk: DiffHunk, spans: [[SyntaxSpan]]?, line: Int) {
        self.path = path
        self.hunk = hunk
        self.spans = spans
        self.line = line
        numberWidth = DiffLineRow.numberWidth(for: hunk.lines)
        longest = hunk.lines.map { CodeCells.count($0.text) }.max() ?? 0
    }
}

// Writes a comment on lines of a diff. A tap on another line picks every line up to it.
struct CommentSheet: View {
    @Environment(\.dismiss) private var dismiss
    let target: CommentTarget
    let onSave: (DiffComment) -> Void

    @State private var picked: DiffSelection
    @State private var text = ""
    @FocusState private var writing: Bool

    init(target: CommentTarget, onSave: @escaping (DiffComment) -> Void) {
        self.target = target
        self.onSave = onSave
        _picked = State(initialValue: DiffSelection(line: target.line))
    }

    private var comment: DiffComment? { DiffComment(on: picked, of: target.hunk, path: target.path, text: text) }

    var body: some View {
        VStack(spacing: 14) {
            HStack {
                Button("Cancel") { dismiss() }
                    .buttonStyle(MiniButtonStyle())
                Spacer()
                Button("Comment", action: save)
                    .buttonStyle(MiniButtonStyle(primary: true))
                    .disabled(comment == nil)
                    .opacity(comment == nil ? 0.4 : 1)
            }
            .overlay {
                VStack(spacing: 0) {
                    Text((target.path as NSString).lastPathComponent)
                        .cometFont(15, weight: .semibold)
                        .foregroundStyle(CometTheme.fg)
                    Text(DiffComment.words(for: Array(target.hunk.lines[picked.lines])))
                        .cometFont(12)
                        .foregroundStyle(CometTheme.fg2)
                }
                .lineLimit(1)
                .padding(.horizontal, 90)
                .accessibilityElement(children: .combine)
            }
            .padding(.horizontal, 16)
            CommentLines(target: target, picked: picked) { picked.tap($0) }
                .equatable()
            TextField("Add a comment…", text: $text, axis: .vertical)
                .cometFont(16)
                .foregroundStyle(CometTheme.fg)
                .tint(CometTheme.accent)
                .lineLimit(2...6)
                .focused($writing)
                .padding(.horizontal, 14)
                .padding(.vertical, 12)
                .background(CometTheme.card2, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .padding(.horizontal, 16)
            Text("It goes with your next message. Tap another line to comment on several.")
                .cometFont(13)
                .foregroundStyle(CometTheme.fg3)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 20)
        }
        .padding(.top, 20)
        .frame(maxHeight: .infinity, alignment: .top)
        .background(CometTheme.sheet)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
        .task { writing = true }
    }

    private func save() {
        guard let comment else { return }
        onSave(comment)
        dismiss()
    }
}

// The hunk's lines, which scroll both ways. Only the lines on screen are laid out, since a new file is one hunk. Drawn
// again only when the picked lines change, not on each key of the comment.
private struct CommentLines: View, Equatable {
    // The lines around the tapped one that show without a scroll.
    private static let maxHeight: CGFloat = 220
    // The lines that show above the tapped one.
    private static let above = 3

    let target: CommentTarget
    let picked: DiffSelection
    let onTap: (Int) -> Void

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var position = ScrollPosition(idType: Int.self)

    nonisolated static func == (a: Self, b: Self) -> Bool { a.target.id == b.target.id && a.picked == b.picked }

    var body: some View {
        let row = DiffLineRow.size(longest: target.longest, numberWidth: target.numberWidth, at: dynamicTypeSize)
        GeometryReader { proxy in
            ScrollView([.horizontal, .vertical]) {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(target.hunk.lines.indices, id: \.self) { index in
                        Button { onTap(index) } label: {
                            DiffLineRow(line: target.hunk.lines[index], numberWidth: target.numberWidth, spans: target.spans?[index])
                                .overlay { if picked.lines.contains(index) { CometTheme.accent.opacity(0.22).allowsHitTesting(false) } }
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(picked.lines.contains(index) ? .isSelected : [])
                    }
                }
                .scrollTargetLayout()
                .frame(width: max(proxy.size.width, row.width), alignment: .leading)
            }
            .scrollPosition($position)
            .defaultScrollAnchor(.topLeading)
        }
        .frame(height: min(Self.maxHeight, CGFloat(target.hunk.lines.count) * row.height))
        .background(CometTheme.code)
        .overlay(alignment: .top) { Hairline() }
        .overlay(alignment: .bottom) { Hairline() }
        .task { position.scrollTo(id: max(0, target.line - Self.above), anchor: .topLeading) }
    }
}
