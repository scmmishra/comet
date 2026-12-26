import CometKit
import SwiftUI
import UIKit

struct AssetContext {
    let store: CometStore
    let project: String?
}

extension EnvironmentValues {
    @Entry var assetContext: AssetContext? = nil
}

// Keeps an image wanted while its view shows, so the store fetches it, retries it and does not evict it.
// Attach it to a view that always draws something, since SwiftUI may skip onAppear and onDisappear on an empty one.
struct AssetDemand: ViewModifier {
    let store: CometStore
    let project: String?
    let path: String
    // What was retained, since the project or path may have changed by the time it is released.
    @State private var held: (project: String?, path: String, key: String)?

    private var key: String {
        AssetStore.imageKey(project: project, path: CometStore.normalizedAssetPath(path))
    }

    func body(content: Content) -> some View {
        content
            .onAppear { sync() }
            .onChange(of: key) { sync() }
            .onDisappear { release() }
    }

    private func sync() {
        let current = key
        guard held?.key != current else { return }
        release()
        store.retainImageAsset(project: project, path: path)
        held = (project, path, current)
    }

    private func release() {
        guard let held else { return }
        store.releaseImageAsset(project: held.project, path: held.path)
        self.held = nil
    }
}

struct MarkdownBlockView: View {
    let block: MarkdownBlock

    var body: some View {
        switch block {
        case .paragraph(let text):
            BodyText(text: text)
        case .heading(let level, let text):
            BodyText(text: text, size: level <= 2 ? 18 : 16.5, weight: .semibold)
                .padding(.top, 4)
        case .list(let items):
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    // An image has no text baseline, so a bullet with only images would sit at the bottom of the first one.
                    HStack(alignment: item.text.characters.isEmpty ? .top : .firstTextBaseline, spacing: 8) {
                        Text(item.ordinal.map { "\($0)." } ?? "•")
                            .cometFont(ThreadMetrics.bodySize)
                            .monospacedDigit()
                            .foregroundStyle(CometTheme.fg3)
                            .frame(minWidth: 12, alignment: .leading)
                        VStack(alignment: .leading, spacing: 6) {
                            if !item.text.characters.isEmpty { BodyText(text: item.text) }
                            ForEach(Array(item.images.enumerated()), id: \.offset) { _, image in
                                MarkdownImage(alt: image.alt, source: image.source)
                            }
                        }
                    }
                    .padding(.leading, 6 + CGFloat(item.depth) * 18)
                }
            }
        case .code(let language, let text) where language?.lowercased() == "mermaid":
            MermaidBlock(source: text)
        case .code(let language, let text):
            CodeBlock(language: language, code: text)
        case .table(let header, let rows):
            MarkdownTable(header: header, rows: rows)
        case .image(let alt, let source):
            MarkdownImage(alt: alt, source: source)
        case .quote(let text):
            BodyText(text: text)
                .foregroundStyle(CometTheme.fg2)
                .padding(.leading, 12)
                .overlay(alignment: .leading) {
                    Capsule().fill(CometTheme.fill2).frame(width: 3)
                }
        case .rule:
            Hairline().padding(.vertical, 6)
        }
    }
}

private struct MarkdownImage: View {
    private static let maxHeight: CGFloat = 360
    private static let maxPixelWidth: CGFloat = 720

    @Environment(\.assetContext) private var assetContext
    @Environment(\.displayScale) private var displayScale
    let alt: String
    let source: String
    @State private var decoded: (key: String, image: UIImage)?

    var body: some View {
        Group {
            if let picture = Self.decodeDataURI(source) {
                framed(Image(uiImage: picture).resizable().scaledToFit())
            } else if let url = Self.remoteURL(source) {
                // Match the Mac: never auto-fetch remote markdown images without user action.
                Link(destination: url) {
                    Text(alt.isEmpty ? source : alt)
                        .cometFont(13)
                        .foregroundStyle(CometTheme.accent)
                }
            } else if let ctx = assetContext {
                localImage(ctx: ctx)
            } else {
                fallback
            }
        }
    }

    private func localImage(ctx: AssetContext) -> some View {
        let attachment = ctx.store.imageAsset(project: ctx.project, path: source)
        let generation = ctx.store.imageAssetGeneration(project: ctx.project, path: source)
        let missing = ctx.store.isImageAssetMissing(project: ctx.project, path: source)
        let key = AssetStore.imageKey(project: ctx.project, path: CometStore.normalizedAssetPath(source))
        return ZStack(alignment: .leading) {
            if missing {
                if alt.isEmpty {
                    Color.clear.frame(width: 0, height: 0)
                } else {
                    fallback
                }
            } else if let decoded, decoded.key == key {
                framed(Image(uiImage: decoded.image).resizable().scaledToFit())
            } else {
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(CometTheme.fill)
                    .frame(height: 120)
            }
        }
        .modifier(AssetDemand(store: ctx.store, project: ctx.project, path: source))
        .task(id: "\(key):\(generation ?? -1)") {
            guard let attachment else {
                decoded = nil
                return
            }
            let maxPixel = Int(Self.maxPixelWidth * displayScale)
            let cacheKey = generation.map { "\(key)#\($0)" } ?? key
            let picture = await AttachmentImages.shared.image(attachment, key: cacheKey, maxPixel: maxPixel)
            guard !Task.isCancelled else { return }
            decoded = picture.map { (key, UIImage(cgImage: $0)) }
            if picture == nil { ctx.store.markImageAssetUndecodable(project: ctx.project, path: source) }
        }
    }

    private func framed(_ image: some View) -> some View {
        image
            .frame(maxWidth: .infinity, maxHeight: Self.maxHeight, alignment: .leading)
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .accessibilityLabel(alt.isEmpty ? "Image" : alt)
    }

    @ViewBuilder
    private var fallback: some View {
        if !alt.isEmpty {
            Text(alt)
                .cometFont(13)
                .foregroundStyle(CometTheme.fg3)
        }
    }

    private static func decodeDataURI(_ source: String) -> UIImage? {
        guard source.hasPrefix("data:"), let comma = source.firstIndex(of: ","),
              source[..<comma].hasSuffix(";base64"),
              let data = Data(base64Encoded: String(source[source.index(after: comma)...]))
        else { return nil }
        return UIImage(data: data)
    }

    private static func remoteURL(_ source: String) -> URL? {
        guard let url = URL(string: source), url.scheme == "https" || url.scheme == "http" else { return nil }
        return url
    }
}

// Reply text, with inline code drawn as a small monospaced chip.
struct BodyText: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let text: AttributedString
    var size: CGFloat = ThreadMetrics.bodySize
    var weight: Font.Weight = .regular

    var body: some View {
        Text(styled)
            .cometFont(size, weight: weight)
            .tracking(ThreadMetrics.bodyTracking)
            .lineSpacing(ThreadMetrics.bodyLineSpacing)
            .foregroundStyle(CometTheme.fg)
            .tint(CometTheme.accent)
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
    }

    private var styled: AttributedString {
        var result = text
        for run in result.runs where run.inlinePresentationIntent?.contains(.code) == true {
            result[run.range].font = .comet(size - 2.5, design: .monospaced, at: dynamicTypeSize)
            result[run.range].backgroundColor = CometTheme.fill
        }
        return result
    }
}
