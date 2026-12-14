import CometKit
import SwiftUI

struct CommandPicker: View {
    let sections: [CommandSection]
    let query: String
    // A list with no pick only shows the skill already picked.
    var onPick: ((CommandSuggestion) -> Void)?

    var body: some View {
        PickerList {
            if sections.isEmpty {
                PickerMessage(text: "No commands match “\(query)”")
            } else {
                ForEach(Array(sections.enumerated()), id: \.offset) { sectionIndex, section in
                    if !section.title.isEmpty {
                        PickerHeader(title: section.title)
                    }
                    ForEach(Array(section.commands.enumerated()), id: \.offset) { index, command in
                        PickerRow(
                            title: title(command),
                            detail: oneLine(command.description),
                            selected: sectionIndex == 0 && index == 0,
                            icon: {
                                Image(systemName: icon(command))
                                    .font(.system(size: 16))
                                    .foregroundStyle(CometTheme.fg3)
                                    .frame(width: 20)
                            },
                            action: onPick.map { pick in { pick(command) } }
                        )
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
            words.font = .system(size: 15)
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
