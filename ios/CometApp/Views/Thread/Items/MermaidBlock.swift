import BeautifulMermaid
import SwiftUI
import UIKit

// A Mermaid block, drawn as its diagram. A block the renderer cannot read shows its source as code.
struct MermaidBlock: View {
    private static let placeholderHeight: CGFloat = 120

    @Environment(\.colorScheme) private var scheme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.displayScale) private var displayScale
    let source: String
    @State private var drawn: MermaidDrawing?

    var body: some View {
        let key = MermaidDrawings.Key(source: source, dark: scheme == .dark, fontSize: CometType.scaled(MermaidDrawings.fontSize, at: dynamicTypeSize))
        let drawing = MermaidDrawings.shared.drawing(for: key) ?? drawn
        Group {
            if case .failed = drawing {
                CodeBlock(language: "mermaid", code: source)
            } else {
                EdgeBlock {
                    CodeBlockHeader(label: "diagram", copying: source)
                } content: {
                    if case .image(let image) = drawing {
                        OverflowFade {
                            Image(uiImage: image)
                                .accessibilityLabel("Diagram")
                                .padding(.horizontal, ThreadMetrics.inset)
                                .padding(.bottom, 12)
                        }
                    } else {
                        Color.clear.frame(height: Self.placeholderHeight)
                    }
                }
                .padding(.vertical, 2)
            }
        }
        .task(id: key) {
            drawn = await MermaidDrawings.shared.draw(key, scale: displayScale)
        }
    }
}

enum MermaidDrawing: Sendable {
    case image(UIImage)
    case failed
}

// Kept, so a diagram that scrolls back into the thread shows at once, at the height it had.
@MainActor
final class MermaidDrawings {
    static let shared = MermaidDrawings()
    nonisolated static let fontSize: CGFloat = 13
    private static let kept = 32

    struct Key: Hashable {
        let source: String
        let dark: Bool
        let fontSize: CGFloat
    }

    private var drawings: [Key: MermaidDrawing] = [:]
    private var order: [Key] = []

    func drawing(for key: Key) -> MermaidDrawing? {
        drawings[key]
    }

    func draw(_ key: Key, scale: CGFloat) async -> MermaidDrawing {
        if let kept = drawings[key] { return kept }
        let drawing = await Self.render(key.source, theme: Self.theme(dark: key.dark, fontSize: key.fontSize), scale: scale)
        if drawings.updateValue(drawing, forKey: key) == nil { order.append(key) }
        if order.count > Self.kept { drawings[order.removeFirst()] = nil }
        return drawing
    }

    @concurrent
    private nonisolated static func render(_ source: String, theme: DiagramTheme, scale: CGFloat) async -> MermaidDrawing {
        guard let image = try? MermaidRenderer.renderImage(source: source, theme: theme, scale: scale) else { return .failed }
        return .image(image)
    }

    // The diagram goes on the code block's own background, in the thread's colors.
    private static func theme(dark: Bool, fontSize: CGFloat) -> DiagramTheme {
        let traits = UITraitCollection(userInterfaceStyle: dark ? .dark : .light)
        func color(_ color: Color) -> UIColor { UIColor(color).resolvedColor(with: traits) }
        return DiagramTheme(
            background: color(CometTheme.code),
            foreground: color(CometTheme.fg),
            font: .systemFont(ofSize: fontSize),
            transparent: true
        )
    }
}
