import Foundation

// Which file type icon a path gets, chosen as the Mac app chooses it (`rune_theme_opencode::file_icons::file`):
// the whole name first, then each dotted suffix, longest first, else the plain document.
public enum FileIcon {
    public static func name(for path: String) -> String {
        let name = (path.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? "").lowercased()
        if let icon = byFileName[name] { return icon }
        let suffixes = [name[...]] + name.indices.filter { name[$0] == "." && name.index(after: $0) < name.endIndex }.map { name[name.index(after: $0)...] }
        return suffixes.lazy.compactMap { byExtension[String($0)] }.first ?? fallback
    }
}
