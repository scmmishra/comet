import CometKit
import SwiftUI

// What stands at the top of a list the core holds: the change that runs, why the last one failed, why the core could not
// read the list, or that it still reads it.
struct ManagedListStatus<Item: Sendable & Equatable>: View {
    let list: ManagedList<Item>
    let connected: Bool
    let reading: String
    let empty: String

    var body: some View {
        if let job = list.jobs.first { working(job.doing) }
        if let failure = list.failure { ListFailure(message: failure.message, detail: failure.detail) }
        if let problem = list.problem { ListFailure(message: problem) }
        if !connected {
            note("Connect to your Mac to see this list.")
        } else if list.items == nil {
            working(reading)
        } else if list.items?.isEmpty == true, list.problem == nil {
            note(empty)
        }
    }

    private func working(_ words: String) -> some View {
        HStack(spacing: 10) {
            Spinner(size: .small)
            note(words)
        }
        .accessibilityElement(children: .combine)
    }

    private func note(_ words: String) -> some View {
        Text(words)
            .cometFont(15)
            .foregroundStyle(CometTheme.fg2)
    }

    // Whether there is a row to draw, so a section with none is left out.
    var isShown: Bool {
        !connected || list.isBusy || list.failure != nil || list.problem != nil || list.items?.isEmpty != false
    }
}

struct ListFailure: View {
    let message: String
    var detail: String?

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Image(systemName: "exclamationmark.circle.fill")
                .cometFont(14, weight: .semibold)
                .foregroundStyle(CometTheme.red)
            VStack(alignment: .leading, spacing: 3) {
                Text(message)
                    .cometFont(15)
                    .foregroundStyle(CometTheme.fg)
                if let detail {
                    Text(detail)
                        .cometFont(13)
                        .foregroundStyle(CometTheme.fg2)
                        .textSelection(.enabled)
                }
            }
        }
        .accessibilityElement(children: .combine)
    }
}
