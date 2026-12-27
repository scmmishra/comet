import CometKit
import SwiftUI

// The past threads that match a search of the thread list, from every project, under the open ones. While a project's
// list loads and nothing matches yet, grey rows hold their place.
struct PastThreadSearchResults: View {
    static let failedNote = "Comet could not load the past threads of every project, so some may be missing."
    static let offlineNote = "Past threads show once Comet reconnects to your Mac."

    let search: PastThreadSearch
    let query: String
    let offline: Bool
    let projectName: (ThreadSummary) -> String
    let onOpen: (ThreadSummary) -> Void
    let onRetry: () -> Void

    var body: some View {
        if !search.threads.isEmpty || search.loading || search.failed || search.notAsked {
            VStack(alignment: .leading, spacing: 0) {
                PastThreadLabel(title: "Past threads", loading: search.loading)
                    .padding(.leading, 8)
                    .padding(.top, 14)
                    .padding(.bottom, 4)
                if !search.threads.isEmpty {
                    PastThreadCard(threads: search.threads, fill: CometTheme.card, projectName: projectName, highlight: query, onOpen: onOpen)
                } else if search.loading || (search.notAsked && !offline) {
                    PastThreadPlaceholder(fill: CometTheme.card)
                }
                if let note {
                    HStack(spacing: 10) {
                        Text(note)
                            .cometFont(13)
                            .foregroundStyle(CometTheme.fg2)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        if search.failed {
                            Button("Try Again", action: onRetry)
                                .buttonStyle(MiniButtonStyle())
                        }
                    }
                    .padding(.horizontal, 8)
                    .padding(.top, 10)
                }
            }
        }
    }

    private var note: String? {
        if search.failed { return Self.failedNote }
        if search.notAsked && offline { return Self.offlineNote }
        return nil
    }
}
