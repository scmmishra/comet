import CometKit
import SwiftUI

struct CommandPicker: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let sections: [CommandSection]
    let query: String
    let selected: Int
    let onPick: (CommandSuggestion) -> Void

    var body: some View {
        PickerList(selected: selected) {
            if sections.isEmpty {
                PickerMessage(text: "No commands match “\(query)”")
            } else {
                let starts = sections.indices.map { sections[..<$0].reduce(0) { $0 + $1.commands.count } }
                ForEach(Array(sections.enumerated()), id: \.offset) { sectionIndex, section in
                    if !section.title.isEmpty {
                        PickerHeader(title: section.title)
                    }
                    ForEach(Array(section.commands.enumerated()), id: \.offset) { index, command in
                        let row = starts[sectionIndex] + index
                        PickerRow(
                            title: title(command),
                            detail: oneLine(command.description),
                            selected: row == selected,
                            icon: {
                                Image(systemName: icon(command))
                                    .cometFont(16)
                                    .foregroundStyle(CometTheme.fg3)
                                    .cometWidth(20, scalingWith: 16)
                            },
                            action: { onPick(command) }
                        )
                        .id(PickerPlace.row(row))
                    }
                }
            }
        }
    }

    private func title(_ command: CommandSuggestion) -> AttributedString {
        var title = AttributedString("/\(command.name)")
        if case .skill(let skill) = command, let hint = skill.argumentHint {
            var words = AttributedString(" \(hint)")
            words.foregroundColor = CometTheme.fg3
            words.font = .comet(15, at: dynamicTypeSize)
            title += words
        }
        return title
    }

    private func icon(_ command: CommandSuggestion) -> String {
        switch command {
        case .comet: "gearshape"
        case .skill: "slash.circle"
        }
    }

    private func oneLine(_ text: String) -> String {
        text.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }.joined(separator: " ")
    }
}
