import SwiftUI

struct CompactionView: View {
    let status: String
    let preTokens: Int?
    let postTokens: Int?
    let error: String?

    var body: some View {
        switch status {
        case "running":
            ThreadDivider {
                HStack(spacing: 8) {
                    Spinner(size: .small)
                    ShimmerText(text: "Compacting context", size: 13)
                }
            }
        case "done":
            VStack(spacing: 0) {
                ThreadDivider {
                    HStack(spacing: 7) {
                        Image(systemName: "arrow.down.right.and.arrow.up.left")
                            .font(.system(size: 12, weight: .medium))
                        Text("Context compacted")
                        if let preTokens, let postTokens {
                            Text("\(Self.tokens(preTokens)) → \(Self.tokens(postTokens))")
                                .fontWeight(.medium)
                                .monospacedDigit()
                                .foregroundStyle(CometTheme.fg2)
                        }
                    }
                }
                Text("The agent keeps a summary of the messages above")
                    .font(.system(size: 12.5))
                    .foregroundStyle(CometTheme.fg3)
                    .multilineTextAlignment(.center)
                    .padding(.top, -6)
                    .padding(.bottom, 8)
            }
        case "stopped":
            ThreadDivider { Text("Compaction stopped") }
        default:
            NoticeLine(text: error ?? "Could not compact the context.", warning: true)
        }
    }

    private static func tokens(_ count: Int) -> String {
        count >= 1000 ? "\((count / 1000).formatted())k" : count.formatted()
    }
}
