import CometKit
import SwiftUI

struct WorkingLine: View {
    let since: Double?
    let stopping: Bool

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            ShimmerText(text: ThreadLine.workingLabel(since: since, stopping: stopping, now: context.date))
        }
        .padding(.vertical, 6)
    }
}
