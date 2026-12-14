import CometKit
import SwiftUI

struct FileTypeIcon: View {
    let path: String
    var size: CGFloat = 20

    var body: some View {
        Image("FileTypes/\(FileIcon.name(for: path))")
            .resizable()
            .scaledToFit()
            .frame(width: size, height: size)
            .accessibilityHidden(true)
    }
}
