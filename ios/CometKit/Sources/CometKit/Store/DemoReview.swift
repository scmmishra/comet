import Foundation

// How the demo core answers a review: with the fixture's changes, with none, never, or with Git's error.
public enum DemoReview: Sendable {
    case changes
    case empty
    case loading
    case failed
}

extension DemoFixture {
    static func commands(worstCase: Bool) -> [CommandInfo] {
        var commands = [
            CommandInfo(id: "dev", name: "dev", command: worstCase ? "bun run --filter './packages/*' --parallel dev -- --port 4000 --host 0.0.0.0" : "mise run dev", terminal: "command-dev"),
            CommandInfo(id: "test", name: "test", command: "mise run test", run: .running, terminal: "command-test"),
            CommandInfo(id: "check", name: "check", command: "mise run check", run: worstCase ? .failed(code: 101) : .idle, terminal: "command-check"),
        ]
        if worstCase {
            commands += [
                CommandInfo(id: "web", name: "web", command: "bun run dev", group: "servers-for-the-whole-monorepo-with-a-long-name", run: .running, terminal: "command-web"),
                CommandInfo(id: "api", name: "api", command: "bun run api", group: "servers-for-the-whole-monorepo-with-a-long-name", terminal: "command-api"),
            ]
        }
        return commands
    }

    // The mock's seven files, which add up to the Space's counts. The worst case adds generated files up to its 148
    // files, +12,408 and −9,331.
    static func reviewFiles(worstCase: Bool) -> [ReviewFile] {
        var files = [
            change("ios/CometApp/Views/TabsHomeView.swift", hunk(at: 41, [
                (" ", "ForEach(group.tabs) { tab in"), (" ", "  TabRow(tab: tab)"),
                ("-", "}"), ("-", ".swipeActions { closeButtons(group) }"),
                ("+", "    .swipeActions { closeButton(tab) }"), ("+", "}"),
            ])),
            change("native/src/core_settings.rs", status: "added", hunk(at: 1, [
                ("+", "use rune::prelude::*;"), ("+", "use crate::settings::Section;"), ("+", ""),
                ("+", "// Shown under Settings → Core."),
                ("+", "pub fn core_settings(cx: &mut Cx) -> Section {"), ("+", "    Section::new(\"Core\")"),
            ] + (0..<95).map { ("+", "        .row(\"Setting \($0)\", cx.value(\($0)))") } + [("+", "}"), ("+", "")])),
            change("native/src/core_status.rs", status: "deleted", hunk(at: 1, (0..<203).map { ("-", "// The core's status line \($0)") })),
            change("native/src/main.rs", hunk(at: 12, [(" ", "mod core;"), ("-", "mod core_status;"), ("+", "mod core_settings;"), (" ", "mod cards;")])),
            change("native/src/scenes.rs", hunk(at: 88, [(" ", "pub fn scenes() -> Vec<Scene> {"), ("-", "    vec![thread(), review()]")] + (0..<7).map { ("+", "    scene_\($0)(),") } + [(" ", "}")])),
            change("CHANGELOG.md", hunk(at: 3, [(" ", "## Unreleased"), ("+", "- Core status moved into Settings.")])),
            change("README.md", hunk(at: 20, [(" ", "## Run"), ("+", "Settings → Core shows the core's status.")])),
        ]
        if worstCase {
            files += (0..<141).map { index in
                let path = "native/src/some/very/deeply/nested/module/path/that/keeps/going/generated_module_with_a_long_name_\(index).rs"
                let added = (0..<(index < 26 ? 88 : 87)).map { ("+", "pub const VALUE_\($0): usize = \($0); // a long generated line that runs past the edge of the phone's screen") }
                let removed = (0..<(index < 100 ? 65 : 64)).map { ("-", "pub const OLD_\($0): usize = \($0);") }
                return change(path, hunk(at: 1, removed + added))
            }
        }
        return files
    }

    private static func change(_ path: String, status: String = "modified", _ hunk: (patch: String, additions: Int, deletions: Int)) -> ReviewFile {
        let header = switch status {
        case "added": "diff --git a/\(path) b/\(path)\nnew file mode 100644\n--- /dev/null\n+++ b/\(path)\n"
        case "deleted": "diff --git a/\(path) b/\(path)\ndeleted file mode 100644\n--- a/\(path)\n+++ /dev/null\n"
        default: "diff --git a/\(path) b/\(path)\n--- a/\(path)\n+++ b/\(path)\n"
        }
        return ReviewFile(FileChange(path: path, status: status, additions: hunk.additions, deletions: hunk.deletions, patch: header + hunk.patch))
    }

    private static func hunk(at start: Int, _ lines: [(String, String)]) -> (patch: String, additions: Int, deletions: Int) {
        let old = lines.count { $0.0 != "+" }, new = lines.count { $0.0 != "-" }
        let body = lines.map { $0.0 + $0.1 + "\n" }.joined()
        let header = "@@ -\(old == 0 ? 0 : start),\(old) +\(new == 0 ? 0 : start),\(new) @@\n"
        return (header + body, lines.count { $0.0 == "+" }, lines.count { $0.0 == "-" })
    }
}
