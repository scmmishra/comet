import CometKit
import SwiftUI

// Where a new thread runs: in the project's folder, on the branch it is on, or in a new worktree.
struct CheckoutPill: View {
    // Nil until the core said which branch the folder is on.
    let branch: String?
    let newWorktree: Bool
    let onPick: (Bool) -> Void

    private var fresh: String { branch.map { "New worktree from \($0)" } ?? "New worktree" }
    private var here: String { branch ?? "This folder" }

    var body: some View {
        Menu {
            option(here, systemImage: "arrow.triangle.branch", worktree: false)
            option(fresh, systemImage: "square.on.square", worktree: true)
        } label: {
            ContextPill(systemImage: newWorktree ? "square.on.square" : "arrow.triangle.branch", text: newWorktree ? fresh : here, chevron: true)
        }
        .accessibilityLabel(newWorktree ? fresh : "Branch, \(here)")
    }

    private func option(_ title: String, systemImage: String, worktree: Bool) -> some View {
        Toggle(title, systemImage: systemImage, isOn: Binding { newWorktree == worktree } set: { _ in onPick(worktree) })
    }
}
