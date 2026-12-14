import CoreGraphics

// A picked skill's argument hint follows the caret on its line, and never leaves the field. It takes the room left on
// that line and ends in an ellipsis. Less room than `minWidth` says nothing useful, so the hint hides.
public enum ArgumentHint {
    public static let minWidth: CGFloat = 48

    public static func width(fitting: CGFloat, caretX: CGFloat, lineEnd: CGFloat) -> CGFloat? {
        let room = lineEnd - caretX
        return room < minWidth ? nil : min(fitting, room)
    }
}
