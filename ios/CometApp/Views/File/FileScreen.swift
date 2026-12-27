import CometKit
import SwiftUI

// A file an agent named, read-only.
struct FileScreen: View {
    let store: CometStore
    let project: String?
    let reference: FileReference
    let onBack: () -> Void

    private var read: FileRead? { project.flatMap { store.file(project: $0, path: reference.path) } }

    var body: some View {
        Group {
            switch read?.phase {
            case .loaded(.text(let text, let truncated)):
                FileText(text: text, path: reference.path, truncated: truncated, line: reference.line)
            case .loaded(.image(let attachment)):
                FileImage(attachment: attachment, key: "\(read?.file ?? reference.path)")
            case .loaded(.imageTooLarge):
                CenteredMessage(title: "Image too large", message: "This image is too large to preview.")
            case .loaded(.binary):
                CenteredMessage(title: "Binary file", message: "Open it on your Mac to see it.")
            case .loaded(.missing):
                CenteredMessage(title: "No file", message: "No file is at this path.")
            case .failed(let reason):
                CenteredMessage(title: "Could not read the file", message: reason) {
                    Button("Retry", action: load)
                        .buttonStyle(CapsuleButtonStyle(kind: .secondary, height: 44))
                }
            case .loading, nil:
                Spinner()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(CometTheme.ground.ignoresSafeArea())
        .safeAreaBar(edge: .top, spacing: 0) {
            PushedHeader(backLabel: "Back", onBack: onBack) { fills in
                HeaderTitle(title: reference.label, subtitle: store.displayPath(read?.file ?? reference.path), fills: fills)
                    .cometGlass(in: .capsule)
                    .accessibilityElement(children: .combine)
                    .accessibilityAddTraits(.isHeader)
            } trailing: {}
                .background { GroundFade(edge: .top) }
        }
        .toolbar(.hidden, for: .navigationBar)
        .background { EdgeSwipeBack().frame(width: 0, height: 0) }
        // Read again on a new connection, since the old one may have dropped the answer.
        .task(id: store.connectionState.isConnected) { load() }
    }

    private func load() {
        if let project { store.loadFile(project: project, path: reference.path) }
    }
}

// The lines of a file, which scroll both ways. Only the lines on screen are laid out, so a file of a megabyte opens at
// once. The width comes from the longest line, since a lazy stack does not know the lines it has not laid out.
private struct FileText: View {
    private static let vertical: CGFloat = 2.5
    private static let numberGap: CGFloat = 14
    private static let marked = UnitPoint(x: 0, y: 0.35)

    let text: String
    let path: String
    let truncated: Bool
    let line: Int?

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var position = ScrollPosition(idType: Int.self)
    @State private var source: SourceText?

    var body: some View {
        Group {
            if let source { lines(of: source) } else { Color.clear }
        }
        .task(id: text) {
            let (text, path) = (text, path)
            let read = await Task.detached { SourceText(text, path: path) }.value
            if !Task.isCancelled { source = read }
        }
    }

    @ViewBuilder
    private func lines(of source: SourceText) -> some View {
        if source.lines.isEmpty {
            CenteredMessage(title: "Empty file", message: "This file has no text.")
        } else {
            let digit = Self.digit(at: dynamicTypeSize)
            let numbers = CGFloat(String(source.lines.count).count) * digit
            GeometryReader { proxy in
                ScrollView([.horizontal, .vertical]) {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        if truncated {
                            Text("The file is long, so only its first megabyte shows.")
                                .cometFont(13)
                                .foregroundStyle(CometTheme.fg3)
                                .padding(.horizontal, ThreadMetrics.inset)
                                .padding(.vertical, 8)
                        }
                        ForEach(source.lines.indices, id: \.self) { index in
                            row(index, of: source, numbers: numbers)
                        }
                    }
                    .scrollTargetLayout()
                    .frame(width: max(proxy.size.width, numbers + Self.numberGap + CGFloat(source.longest + 1) * digit + ThreadMetrics.inset * 2), alignment: .leading)
                    .padding(.vertical, 8)
                }
                .scrollPosition($position)
                .defaultScrollAnchor(.topLeading)
                .scrollEdgeEffectStyle(.soft, for: .top)
            }
            .task {
                if let line, source.lines.indices.contains(line - 1) { position.scrollTo(id: line - 1, anchor: Self.marked) }
            }
        }
    }

    private func row(_ index: Int, of source: SourceText, numbers: CGFloat) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: Self.numberGap) {
            Text(String(index + 1))
                .foregroundStyle(CometTheme.fg3)
                .frame(width: numbers, alignment: .trailing)
                .accessibilityHidden(true)
            Text(source.lines[index].isEmpty ? " " : CodeText.line(source.lines[index], spans: source.spans?[index]))
                .foregroundStyle(CometTheme.fg)
                .textSelection(.enabled)
                .fixedSize()
        }
        .cometFont(ThreadMetrics.codeSize, design: .monospaced)
        .padding(.horizontal, ThreadMetrics.inset)
        .padding(.vertical, Self.vertical)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(index + 1 == line ? CometTheme.fill2 : .clear)
    }

    private static func digit(at size: DynamicTypeSize) -> CGFloat {
        let font = UIFont.monospacedSystemFont(ofSize: CometType.scaled(ThreadMetrics.codeSize, at: size), weight: .regular)
        return ("0" as NSString).size(withAttributes: [.font: font]).width
    }
}

private struct FileImage: View {
    private static let pixels = 3072

    let attachment: ImageAttachment
    let key: String
    @State private var image: UIImage?
    @State private var failed = false
    @State private var zoomed = false

    var body: some View {
        if failed {
            CenteredMessage(title: "Could not show the image", message: "Comet cannot read this image.")
        } else {
            ZoomableImage(image: image, inset: UIEdgeInsets(top: 12, left: 12, bottom: 12, right: 12), zoomed: $zoomed)
                .task(id: attachment) {
                    let next = await AttachmentImages.shared.image(attachment, key: "\(key)#\(attachment.data.hashValue)", maxPixel: Self.pixels)
                    guard !Task.isCancelled else { return }
                    image = next.map { UIImage(cgImage: $0) }
                    failed = next == nil
                }
        }
    }
}
