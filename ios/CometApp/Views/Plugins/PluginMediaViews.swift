import CometKit
import SwiftUI

struct PluginMessagesView: View {
    let items: [PluginMessageData]

    var body: some View {
        LazyVStack(alignment: .leading, spacing: 10) {
            if items.isEmpty {
                QuietLine(text: "No messages")
            }
            ForEach(items) { PluginMessageRow(item: $0) }
        }
    }
}

private struct PluginMessageRow: View {
    private static let oppositeGap: CGFloat = 28

    let item: PluginMessageData

    var body: some View {
        switch item.kind {
        case "activity": activity
        case "note": note
        default: bubble
        }
    }

    private var activity: some View {
        Text([item.text, time].compactMap(\.self).joined(separator: " · "))
            .cometFont(12)
            .foregroundStyle(CometTheme.fg3)
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 2)
    }

    private var note: some View {
        content(author: author ?? "Private note", color: CometTheme.amber)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.leading, 3)
            .background(CometTheme.amber.opacity(0.11))
            .overlay(alignment: .leading) { Rectangle().fill(CometTheme.amber).frame(width: 3) }
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private var bubble: some View {
        let incoming = item.incoming == true
        return HStack(spacing: 0) {
            if !incoming { Spacer(minLength: Self.oppositeGap) }
            content(author: author, color: CometTheme.fg2)
                .background(incoming ? CometTheme.bubble : CometTheme.accent.opacity(0.14))
                .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
            if incoming { Spacer(minLength: Self.oppositeGap) }
        }
    }

    // Code blocks and tables reach past this padding by `ThreadMetrics.inset`, so each caller clips to its own shape.
    private func content(author: String?, color: Color) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            if author != nil || time != nil {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    if let author {
                        Text(author)
                            .cometFont(12, weight: .semibold)
                            .foregroundStyle(color)
                            .lineLimit(1)
                    }
                    if let time {
                        Text(time)
                            .cometFont(12)
                            .foregroundStyle(CometTheme.fg3)
                            .lineLimit(1)
                            .layoutPriority(1)
                    }
                }
            }
            VStack(alignment: .leading, spacing: 10) {
                ForEach(Array(MarkdownBlocks.parse(item.text).enumerated()), id: \.offset) { _, block in
                    MarkdownBlockView(block: block)
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
    }

    private var author: String? { item.author.flatMap { $0.isEmpty ? nil : $0 } }
    private var time: String? { item.at.map(PluginMessageTime.text) }
}

private enum PluginMessageTime {
    // Plugins send epoch seconds or epoch milliseconds. Seconds pass this only in the year 2286.
    private static let largestSeconds: Double = 10_000_000_000

    static func text(_ at: Double) -> String {
        let date = Date(timeIntervalSince1970: at > largestSeconds ? at / 1000 : at)
        let calendar = Calendar.current
        if calendar.isDateInToday(date) { return date.formatted(date: .omitted, time: .shortened) }
        let format = Date.FormatStyle.dateTime.day().month(.abbreviated).hour().minute()
        return date.formatted(calendar.isDate(date, equalTo: .now, toGranularity: .year) ? format : format.year())
    }
}

struct PluginDiffView: View {
    let patch: String?
    let sections: [PluginDiffSection]
    @Environment(\.wideLayout) private var wide
    // Parsed once per source, so folding a file does not parse every patch again.
    @State private var groups: [PluginDiffGroup] = []
    @State private var folded: Set<String> = []
    @State private var initialized = false

    var body: some View {
        LazyVStack(alignment: .leading, spacing: 12) {
            if initialized && groups.isEmpty {
                QuietLine(text: "No changes")
            }
            ForEach(groups) { group in
                if let section = group.section {
                    PluginDiffHeading(section: section)
                }
                ForEach(group.files) { entry in
                    ReviewFileSection(file: entry.file, folded: folded.contains(entry.id)) {
                        folded.formSymmetricDifference([entry.id])
                    }
                }
            }
        }
        // On a phone, file rows span the screen and bring their own inset, so this cancels the panel's.
        .padding(.horizontal, wide ? 0 : -ThreadMetrics.inset)
        .onChange(of: PluginDiffSource(patch: patch, sections: sections), initial: true) { _, source in
            groups = source.groups
            let files = groups.flatMap(\.files)
            folded = Set(files.filter { $0.file.startsFolded(among: files.count) }.map(\.id))
            initialized = true
        }
    }
}

private struct PluginDiffSource: Equatable {
    let patch: String?
    let sections: [PluginDiffSection]

    var groups: [PluginDiffGroup] {
        if !sections.isEmpty {
            return sections.enumerated().map { index, section in
                PluginDiffGroup(id: "\(index)", section: section, patch: section.patch)
            }
        }
        let group = PluginDiffGroup(id: "patch", section: nil, patch: patch ?? "")
        return group.files.isEmpty ? [] : [group]
    }
}

private struct PluginDiffGroup: Identifiable {
    // Two sections can change the same path, so a file's id is not its path alone.
    struct Entry: Identifiable {
        let id: String
        let file: ReviewFile
    }

    let id: String
    let section: PluginDiffSection?
    let files: [Entry]

    init(id: String, section: PluginDiffSection?, patch: String) {
        self.id = id
        self.section = section
        files = UnifiedDiff.parse(patch).map(ReviewFile.init(patchFile:)).enumerated().map { index, file in
            Entry(id: "\(id):\(index):\(file.path)", file: file)
        }
    }
}

private struct PluginDiffHeading: View {
    let section: PluginDiffSection
    @Environment(\.wideLayout) private var wide

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let label = section.label, !label.isEmpty {
                Text(label)
                    .cometFont(11, weight: .semibold)
                    .foregroundStyle(CometTheme.accent)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(CometTheme.accent.opacity(0.14), in: Capsule())
            }
            Text(section.title)
                .cometFont(15.5, weight: .semibold)
                .foregroundStyle(CometTheme.fg)
                .accessibilityAddTraits(.isHeader)
            if let note = section.note, !note.isEmpty {
                Text(note)
                    .cometFont(13)
                    .foregroundStyle(CometTheme.fg2)
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .padding(.horizontal, wide ? 0 : ThreadMetrics.inset)
        .padding(.top, 4)
    }
}

private struct QuietLine: View {
    let text: String

    var body: some View {
        Text(text)
            .cometFont(13)
            .foregroundStyle(CometTheme.fg3)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 12)
    }
}
