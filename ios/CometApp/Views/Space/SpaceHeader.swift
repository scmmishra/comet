import SwiftUI

struct SpaceHeader: View {
    let name: String
    let branch: String?
    let path: String

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: "folder")
                .font(.system(size: 21))
                .foregroundStyle(CometTheme.fg)
                .frame(width: 44, height: 44)
                .background(CometTheme.fill2, in: RoundedRectangle(cornerRadius: 13, style: .continuous))
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(name)
                    .font(.system(size: 20, weight: .bold))
                    .tracking(-0.4)
                    .foregroundStyle(CometTheme.fg)
                HStack(spacing: 5) {
                    if let branch {
                        Image(systemName: "arrow.triangle.branch")
                            .font(.system(size: 12))
                            .foregroundStyle(CometTheme.fg2)
                        Text(branch)
                            .foregroundStyle(CometTheme.fg2)
                            .layoutPriority(1)
                        Text("·").foregroundStyle(CometTheme.fg3)
                    }
                    Text(path)
                        .foregroundStyle(CometTheme.fg3)
                        .truncationMode(.head)
                }
                .font(.system(size: 13.5))
            }
            .lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 4)
        .accessibilityElement(children: .combine)
    }
}
