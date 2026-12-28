// What a step, or a changes card, shows of what it holds. The views draw these, and Find in Thread searches them, so
// a match is always one that can show.
public enum StepDetail {
    public static let editLines = 16
    public static let files = 5
    private static let outputLines = 12

    // The key in `TabSessionState.open` for the lines of an edit past the first ones. The step's own id says whether
    // the step is open.
    public static func more(_ id: String) -> String { "more:\(id)" }

    public static func command(_ summary: String) -> String { "$ \(summary)" }

    // Long output shows its last lines, which hold the result.
    public static func output(_ output: String) -> String {
        let lines = output.split(separator: "\n", omittingEmptySubsequences: false)
        return lines.count > outputLines ? "…\n" + lines.suffix(outputLines).joined(separator: "\n") : output
    }
}
