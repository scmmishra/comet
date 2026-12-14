import CometKit
import SwiftUI

struct HomeHeader: View {
    let macName: String
    let connection: ConnectionState
    let connectedLabel: String
    // A Mac that removed this iPhone has nothing left to show.
    let onOpenMac: (() -> Void)?

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            if let onOpenMac {
                Button(action: onOpenMac) { title }
                    .buttonStyle(.plain)
            } else {
                title
            }

            ConnectionStatusLine(connection: connection, connectedLabel: connectedLabel)
                .padding(.leading, 31)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 20)
        .padding(.top, 6)
        .padding(.bottom, 4)
    }

    private var title: some View {
        HStack(spacing: 9) {
            Image(systemName: "laptopcomputer")
                .font(.system(size: 17, weight: .medium))
                .foregroundStyle(CometTheme.fg2)
            Text(macName)
                .font(.system(size: 22, weight: .bold))
                .tracking(-0.55)
                .foregroundStyle(CometTheme.fg)
                .lineLimit(1)
            Image(systemName: "chevron.down")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(CometTheme.fg3)
        }
        .contentShape(Rectangle())
    }
}
