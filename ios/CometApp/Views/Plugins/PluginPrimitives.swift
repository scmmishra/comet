import CometKit
import SwiftUI
import UIKit

struct PluginView: View {
    let view: DrawnView
    let store: CometStore
    var project: String? = nil
    var cardStyle: Bool = false
    var query = ""
    var onItemSelect: ((DrawnView, UiNode) -> Void)? = nil

    var body: some View {
        Group {
            if let nodes = store.plugins.tree(for: view.plugin).nodes.matching(query, under: view.root) {
                PluginNodeView(
                    nodeId: view.root,
                    nodes: nodes,
                    view: view,
                    store: store,
                    project: project,
                    cardStyle: cardStyle,
                    query: query,
                    onItemSelect: onItemSelect
                )
            } else {
                CenteredMessage(
                    title: "Nothing in \(view.title) matches “\(query.trimmingCharacters(in: .whitespacesAndNewlines))”",
                    message: "Search looks at the rows in this list."
                )
                .containerRelativeFrame(.vertical)
            }
        }
        .environment(\.assetContext, AssetContext(store: store, project: project))
    }
}

struct PluginNodeView: View {
    private static let longestRowText = 48
    private static let blockTypes: Set<String> = ["markdown", "diff", "list", "messages"]

    let nodeId: Int
    let nodes: [Int: UiNode]
    let view: DrawnView
    let store: CometStore
    let project: String?
    let cardStyle: Bool
    let query: String
    let onItemSelect: ((DrawnView, UiNode) -> Void)?
    @Environment(\.wideLayout) private var wide

    var body: some View {
        if let node = nodes[nodeId] {
            content(node)
        }
    }

    @ViewBuilder
    private func content(_ node: UiNode) -> some View {
        switch node.type {
        case "root": root(node)
        case "#text": Text(node.text ?? "").cometFont(14).foregroundStyle(CometTheme.fg)
        case "stack": stack(node)
        case "text": text(node)
        case "list": list(node)
        case "item": item(node)
        case "button": button(node)
        case "textinput": textInput(node)
        case "markdown": PluginMarkdown(text: node.string("text") ?? "")
        case "messages": PluginMessagesView(items: node.messageItems)
        case "diff": PluginDiffView(patch: node.string("patch"), sections: node.diffSections)
        default: EmptyView()
        }
    }

    private func child(_ id: Int) -> PluginNodeView {
        PluginNodeView(
            nodeId: id,
            nodes: nodes,
            view: view,
            store: store,
            project: project,
            cardStyle: cardStyle,
            query: query,
            onItemSelect: onItemSelect
        )
    }

    private func children(_ node: UiNode) -> some View {
        ForEach(node.children, id: \.self) { child($0) }
    }

    private func send(_ name: String, from node: UiNode, args: [JSONValue] = []) {
        guard let handler = node.handler(name) else { return }
        store.sendPluginEvent(plugin: view.plugin, handler: handler, args: args)
    }

    @ViewBuilder
    private func root(_ node: UiNode) -> some View {
        if node.children.count == 1 {
            child(node.children[0])
        } else {
            VStack(alignment: .leading, spacing: 10) { children(node) }
        }
    }

    @ViewBuilder
    private func stack(_ node: UiNode) -> some View {
        let gap = CGFloat((node.number("gap") ?? 2) * 4)
        let layout = node.string("direction") == "row" && !shouldCollapseRow(node)
            ? AnyLayout(HStackLayout(alignment: .center, spacing: gap))
            : AnyLayout(VStackLayout(alignment: .leading, spacing: gap))
        if node.bool("grow") == true {
            layout { children(node) }.frame(maxWidth: .infinity, alignment: .leading)
        } else {
            layout { children(node) }
        }
    }

    private func shouldCollapseRow(_ node: UiNode) -> Bool {
        guard !wide, node.children.count > 1 else { return false }
        return node.children.contains { id in
            guard let child = nodes[id] else { return false }
            switch child.type {
            case "stack": return child.string("direction") != "row" && child.children.count > 1
            case "text": return nodes.plainText(of: id).count > Self.longestRowText
            default: return Self.blockTypes.contains(child.type)
            }
        }
    }

    private func text(_ node: UiNode) -> some View {
        let tone = node.string("tone")
        return Text(nodes.plainText(of: nodeId))
            .cometFont(tone == "muted" ? 13 : 14, weight: tone == "strong" ? .semibold : .regular)
            .foregroundStyle(tone == "muted" ? CometTheme.fg2 : CometTheme.fg)
            .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder
    private func list(_ node: UiNode) -> some View {
        if !node.children.isEmpty {
            // In a card, the SheetGroup around the list draws the container.
            if cardStyle {
                listRows(node)
            } else {
                let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
                listRows(node)
                    .background(CometTheme.card, in: shape)
                    .clipShape(shape)
            }
        }
    }

    private func listRows(_ node: UiNode) -> some View {
        VStack(spacing: 0) {
            ForEach(node.children, id: \.self) { id in
                if id != node.children.first {
                    Hairline().padding(.leading, 14)
                }
                child(id)
            }
        }
    }

    private func item(_ node: UiNode) -> some View {
        var onSelect: (() -> Void)?
        if node.handler("onSelect") != nil {
            onSelect = {
                send("onSelect", from: node)
                onItemSelect?(view, node)
            }
        }
        return PluginItemRow(node: node, store: store, project: project, query: query, onSelect: onSelect)
    }

    private func button(_ node: UiNode) -> some View {
        PluginButton(
            label: node.string("label") ?? nodes.plainText(of: nodeId),
            variant: node.string("variant"),
            disabled: node.bool("disabled") == true
        ) {
            send("onClick", from: node)
        }
    }

    private func textInput(_ node: UiNode) -> some View {
        PluginTextInput(
            propValue: node.string("value") ?? "",
            placeholder: node.string("placeholder") ?? "",
            multiline: node.bool("multiline") == true,
            onInput: { send("onInput", from: node, args: [.string($0)]) },
            onSubmit: { send("onSubmit", from: node, args: [.string($0)]) }
        )
    }
}

private extension [Int: UiNode] {
    func plainText(of id: Int) -> String {
        guard let node = self[id] else { return "" }
        return (node.text ?? "") + node.children.map { plainText(of: $0) }.joined()
    }
}

private struct PluginItemRow: View {
    @Environment(\.openURL) private var openURL
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let node: UiNode
    let store: CometStore
    let project: String?
    let query: String
    let onSelect: (() -> Void)?

    var body: some View {
        let url = node.string("href").flatMap { URL(string: $0) }
        if url != nil || onSelect != nil {
            Button {
                if let url { openURL(url) }
                onSelect?()
            } label: {
                row(opensLink: url != nil).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .hoverEffect(.highlight)
            .accessibilityAddTraits(selected ? .isSelected : [])
        } else {
            row(opensLink: false)
        }
    }

    private var selected: Bool { node.bool("selected") == true }

    private func row(opensLink: Bool) -> some View {
        HStack(spacing: 10) {
            PluginItemIcon(store: store, project: project, image: node.string("image"), icon: node.string("icon"))
            VStack(alignment: .leading, spacing: 2) {
                titleLine(opensLink: opensLink)
                if let subtitle = node.string("subtitle") {
                    Text(highlighted(subtitle, query: query, size: 13, at: dynamicTypeSize))
                        .cometFont(13)
                        .foregroundStyle(CometTheme.fg2)
                        .lineLimit(2)
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .background(selected ? CometTheme.selectedRow : .clear)
        // The row asks for the image, since the icon draws no view when its image is missing.
        .background {
            if let local = localImagePath {
                Color.clear.modifier(AssetDemand(store: store, project: project, path: local))
            }
        }
    }

    private var localImagePath: String? {
        node.string("image").flatMap(PluginItemIcon.localPath)
    }

    private func titleLine(opensLink: Bool) -> some View {
        HStack(spacing: 6) {
            Text(highlighted(node.string("title") ?? "", query: query, size: 14.5, at: dynamicTypeSize))
                .cometFont(14.5, weight: .medium)
                .foregroundStyle(CometTheme.fg)
                .lineLimit(1)
            if let badge = node.badge {
                PluginBadgeView(badge: badge)
            }
            Spacer(minLength: 4)
            if let detail = node.string("detail") {
                Text(detail)
                    .cometFont(12.5)
                    .foregroundStyle(CometTheme.fg3)
                    .lineLimit(1)
            }
            if opensLink {
                Image(systemName: "arrow.up.right")
                    .cometFont(11, weight: .semibold)
                    .foregroundStyle(CometTheme.fg3)
                    .accessibilityHidden(true)
            }
        }
    }
}

private struct PluginItemIcon: View {
    let store: CometStore
    let project: String?
    let image: String?
    let icon: String?

    var body: some View {
        if let picture = image.flatMap(Self.decode) {
            framed(Image(uiImage: picture).resizable().scaledToFill())
        } else if let url = image.flatMap(Self.remoteURL) {
            framed(AsyncImage(url: url) { $0.resizable().scaledToFill() } placeholder: { CometTheme.fill2 })
        } else if let path = image.flatMap(Self.localPath) {
            localImage(path)
        } else if let icon {
            symbol(icon)
        }
    }

    @ViewBuilder
    private func localImage(_ source: String) -> some View {
        let attachment = store.imageAsset(project: project, path: source)
        let missing = store.isImageAssetMissing(project: project, path: source)
        let key = AssetStore.imageKey(project: project, path: CometStore.normalizedAssetPath(source))
        if let attachment {
            framed(AttachmentImage(
                attachment: attachment,
                key: key,
                size: 20,
                generation: store.imageAssetGeneration(project: project, path: source),
                onFailed: { store.markImageAssetUndecodable(project: project, path: source) }
            ))
        } else if missing {
            if let icon { symbol(icon) }
        } else {
            framed(CometTheme.fill2)
        }
    }

    private func symbol(_ name: String) -> some View {
        Image(systemName: PluginIcons.symbol(for: name))
            .cometFont(14)
            .foregroundStyle(CometTheme.fg2)
            .frame(width: 20)
            .accessibilityHidden(true)
    }

    private func framed(_ picture: some View) -> some View {
        picture
            .frame(width: 20, height: 20)
            .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
            .accessibilityHidden(true)
    }

    private static func decode(_ source: String) -> UIImage? {
        guard source.hasPrefix("data:"), let comma = source.firstIndex(of: ","),
              source[..<comma].hasSuffix(";base64"),
              let data = Data(base64Encoded: String(source[source.index(after: comma)...]))
        else { return nil }
        return UIImage(data: data)
    }

    static func localPath(_ source: String) -> String? {
        guard !source.isEmpty, !source.hasPrefix("data:"), remoteURL(source) == nil else { return nil }
        return source
    }

    private static func remoteURL(_ source: String) -> URL? {
        guard let url = URL(string: source), url.scheme == "https" || url.scheme == "http" else { return nil }
        return url
    }
}

private struct PluginButton: View {
    let label: String
    let variant: String?
    let disabled: Bool
    let action: () -> Void

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 9, style: .continuous)
        Button(action: action) {
            Text(label)
                .cometFont(13.5, weight: .medium)
                .foregroundStyle(colors.foreground)
                .padding(.horizontal, isGhost ? 0 : 12)
                .padding(.vertical, isGhost ? 6 : 7)
                .background(colors.background, in: shape)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .opacity(disabled ? 0.45 : 1)
    }

    private var isGhost: Bool { variant == "ghost" }

    private var colors: (foreground: Color, background: Color) {
        switch variant {
        case "primary": (.white, CometTheme.accent)
        case "ghost": (CometTheme.fg2, .clear)
        default: (CometTheme.fg, CometTheme.fill2)
        }
    }
}

private struct PluginTextInput: View {
    private static let sentLimit = 64

    let propValue: String
    let placeholder: String
    let multiline: Bool
    let onInput: (String) -> Void
    let onSubmit: (String) -> Void

    @State private var text: String
    // Values the plugin has yet to echo. An echo that arrives late must not overwrite what was typed since.
    @State private var sent: [String] = []

    init(
        propValue: String,
        placeholder: String,
        multiline: Bool,
        onInput: @escaping (String) -> Void,
        onSubmit: @escaping (String) -> Void
    ) {
        self.propValue = propValue
        self.placeholder = placeholder
        self.multiline = multiline
        self.onInput = onInput
        self.onSubmit = onSubmit
        _text = State(initialValue: propValue)
    }

    var body: some View {
        field
            .textFieldStyle(.plain)
            .cometFont(14)
            .foregroundStyle(CometTheme.fg)
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .background(CometTheme.fill, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            .onSubmit { onSubmit(text) }
            .onChange(of: propValue) { _, value in receive(value) }
    }

    @ViewBuilder
    private var field: some View {
        let edited = Binding(get: { text }, set: { edit($0) })
        if multiline {
            TextField(placeholder, text: edited, axis: .vertical).lineLimit(2...6)
        } else {
            TextField(placeholder, text: edited)
        }
    }

    private func edit(_ next: String) {
        guard next != text else { return }
        text = next
        sent.append(next)
        if sent.count > Self.sentLimit {
            sent.removeFirst(sent.count - Self.sentLimit)
        }
        onInput(next)
    }

    private func receive(_ value: String) {
        if let echo = sent.firstIndex(of: value) {
            sent.removeSubrange(...echo)
        } else {
            sent.removeAll()
            text = value
        }
    }
}

private struct PluginMarkdown: View {
    let text: String

    var body: some View {
        let blocks = MarkdownBlocks.parse(text)
        VStack(alignment: .leading, spacing: 12) {
            ForEach(blocks.indices, id: \.self) { MarkdownBlockView(block: blocks[$0]) }
        }
    }
}

struct PluginBadgeView: View {
    let badge: PluginBadge

    var body: some View {
        Text(badge.text)
            .cometFont(11.5, weight: .medium)
            .foregroundStyle(tint ?? CometTheme.fg2)
            .lineLimit(1)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(tint?.opacity(0.14) ?? CometTheme.fill2, in: Capsule())
    }

    private var tint: Color? {
        switch badge.tint {
        case "blue": CometTheme.accent
        case "green": CometTheme.green
        case "orange": CometTheme.amber
        case "red": CometTheme.red
        case "purple": CometTheme.purple
        default: nil
        }
    }
}
