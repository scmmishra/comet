import CometKit
import SwiftUI

struct SpaceHeader: View {
    let store: CometStore
    let project: ProjectIdentity
    let branch: String?
    var upstream: SpaceUpstream? = nil
    let path: String

    private var upstreamParts: (shown: String, spoken: String)? {
        guard let upstream else { return nil }
        var shown: [String] = []
        var spoken: [String] = []
        if upstream.ahead > 0 {
            shown.append("↑\(upstream.ahead)")
            spoken.append("\(upstream.ahead) ahead")
        }
        if upstream.behind > 0 {
            shown.append("↓\(upstream.behind)")
            spoken.append("\(upstream.behind) behind")
        }
        guard !shown.isEmpty else { return nil }
        return (shown.joined(separator: " "), spoken.joined(separator: ", "))
    }

    var body: some View {
        HStack(spacing: 12) {
            ProjectMark(store: store, project: project, size: 44)
            VStack(alignment: .leading, spacing: 2) {
                Text(project.name)
                    .cometFont(20, weight: .bold)
                    .tracking(-0.4)
                    .foregroundStyle(CometTheme.fg)
                HStack(spacing: 5) {
                    if let branch {
                        Image(systemName: "arrow.triangle.branch")
                            .cometFont(12)
                            .foregroundStyle(CometTheme.fg2)
                        Text(branch)
                            .foregroundStyle(CometTheme.fg2)
                            .layoutPriority(1)
                        if let upstreamParts {
                            Text(upstreamParts.shown)
                                .monospacedDigit()
                                .foregroundStyle(CometTheme.fg3)
                                .fixedSize()
                                .accessibilityLabel(upstreamParts.spoken)
                        }
                        Text("·").foregroundStyle(CometTheme.fg3)
                    }
                    Text(path)
                        .foregroundStyle(CometTheme.fg3)
                        .truncationMode(.head)
                }
                .cometFont(13.5)
            }
            .lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 4)
        .accessibilityElement(children: .combine)
    }
}
