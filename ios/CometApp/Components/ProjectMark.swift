import CometKit
import SwiftUI

// A project's mark, as the Mac draws it: its icon, else its letter on its color. The letter also stands in while the
// icon loads, and for an icon the phone cannot draw, such as an SVG.
struct ProjectMark: View {
    let store: CometStore
    let project: ProjectIdentity
    var size: CGFloat = 16

    var body: some View {
        if let icon = project.icon {
            ProjectImage(store: store, dir: project.dir, path: icon, size: size) { letter }
        } else {
            letter
        }
    }

    private var letter: some View {
        ProjectLetter(initial: project.initial, color: project.color ?? .gray, size: size)
    }
}

struct ProjectLetter: View {
    private static let radius: CGFloat = 0.25
    private static let text: CGFloat = 0.66

    let initial: String
    let color: ProjectColor
    let size: CGFloat

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: size * Self.radius, style: .continuous)
        Text(initial)
            .font(.system(size: size * Self.text, weight: .medium))
            .foregroundStyle(.white)
            .frame(width: size, height: size)
            .background(LinearGradient(colors: [.white.opacity(0.16), .clear], startPoint: .top, endPoint: .bottom), in: shape)
            .background(Color(light: color.fill.light, dark: color.fill.dark), in: shape)
            .overlay(shape.strokeBorder(Color(light: color.border.light, dark: color.border.dark), lineWidth: 0.5))
            .accessibilityHidden(true)
    }
}

// An image file of the project, or what stands in for it.
struct ProjectImage<Fallback: View>: View {
    let store: CometStore
    let dir: String
    let path: String
    let size: CGFloat
    @ViewBuilder let fallback: Fallback

    var body: some View {
        ZStack {
            if case .ready(let attachment, let generation) = store.imageAssetState(kind: .projectIcon, project: dir, path: path) {
                AttachmentImage(
                    attachment: attachment, key: AssetStore.key(.projectIcon, project: dir, path: path), size: size, fit: true, generation: generation,
                    onFailed: { store.markImageAssetUndecodable(kind: .projectIcon, project: dir, path: path) }
                )
                .frame(width: size, height: size)
            } else {
                fallback
            }
        }
        .modifier(AssetDemand(store: store, project: dir, path: path, kind: .projectIcon))
        .accessibilityHidden(true)
    }
}
