import CometKit
import SwiftUI

// A tapped line of a review, with the hunk its comment may reach over.
struct CommentTarget: Identifiable {
    let id = UUID()
    let path: String
    let hunk: DiffHunk
    let spans: [[SyntaxSpan]]?
    let line: Int
}

// Writes a comment on lines of a diff. A tap on another line picks every line up to it.
struct CommentSheet: View {
    // The lines around the tapped one that show without a scroll.
    private static let diffHeight: CGFloat = 220
    // The lines that show above the tapped one.
    private static let above = 3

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
            lines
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

    private var lines: some View {
        ScrollViewReader { proxy in
            ScrollView {
                OverflowFade {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(target.hunk.lines.indices, id: \.self) { index in
                            Button { picked.tap(index) } label: {
                                DiffLineRow(line: target.hunk.lines[index], numberWidth: CGFloat(String(target.hunk.lines.compactMap(\.number).max() ?? 0).count) * 7.6, spans: target.spans?[index])
                                    .overlay { if picked.lines.contains(index) { CometTheme.accent.opacity(0.22).allowsHitTesting(false) } }
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityAddTraits(picked.lines.contains(index) ? .isSelected : [])
                            .id(index)
                        }
                    }
                }
            }
            .frame(maxHeight: Self.diffHeight)
            .fixedSize(horizontal: false, vertical: true)
            .background(CometTheme.code)
            .overlay(alignment: .top) { Hairline() }
            .overlay(alignment: .bottom) { Hairline() }
            .onAppear { proxy.scrollTo(max(0, target.line - Self.above), anchor: .top) }
        }
    }

    private func save() {
        guard let comment else { return }
        onSave(comment)
        dismiss()
    }
}
