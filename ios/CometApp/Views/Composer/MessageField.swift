import CometKit
import SwiftUI
import UIKit

// SwiftUI's text fields cannot colour a range or say where the caret is, and a picked mention must read as one coloured
// piece. So the composer wraps UITextView, and every rule about the text lives in CometKit's ComposerDraft.
struct MessageField: UIViewRepresentable {
    private static let fontSize: CGFloat = 16.5
    private static let maxLines: CGFloat = 6

    @Binding var draft: ComposerDraft
    let placeholder: String
    let hint: String?
    // Set, the field takes and gives up the keyboard as the binding says.
    var focused: Binding<Bool>?
    let onReturn: () -> Bool
    // A key from a hardware keyboard, with whether the input method still composes a word, and whether text is selected.
    // True takes the key.
    let onKey: (ComposerKey, _ composing: Bool, _ selecting: Bool) -> Bool
    let onPasteImages: ([Data]) -> Void
    var field: ComposerField?

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> ComposerTextView {
        let view = ComposerTextView()
        view.delegate = context.coordinator
        view.backgroundColor = .clear
        view.textColor = UIColor(CometTheme.fg)
        view.tintColor = UIColor(CometTheme.accent)
        view.textContainerInset = .zero
        view.textContainer.lineFragmentPadding = 0
        view.isScrollEnabled = false
        field?.view = view
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        for label in [context.coordinator.placeholder, view.hint] {
            label.textColor = UIColor(CometTheme.fg3)
            view.addSubview(label)
        }
        let coordinator = context.coordinator
        view.registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (view: ComposerTextView, _) in
            coordinator.restyle(view)
            view.invalidateIntrinsicContentSize()
        }
        return view
    }

    func updateUIView(_ view: ComposerTextView, context: Context) {
        context.coordinator.parent = self
        view.onPasteImages = onPasteImages
        view.onKey = onKey
        let coordinator = context.coordinator
        if let change = coordinator.sync.draftChange(draft, field: FieldSync.State(text: view.text, caret: view.selectedRange.location)) {
            coordinator.applying = true
            // Ends a word the keyboard still composes, so it neither survives the change nor comes back on the next key.
            if view.markedTextRange != nil { view.unmarkText() }
            view.text = change.text
            view.selectedRange = NSRange(location: min(change.caret, view.text.utf16.count), length: 0)
            coordinator.applying = false
        }
        coordinator.restyle(view)
        if let focused, focused.wrappedValue != view.isFirstResponder {
            // A view takes the keyboard only once it is in a window, which is after this update.
            Task { focused.wrappedValue ? view.becomeFirstResponder() : view.resignFirstResponder() }
        }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView view: ComposerTextView, context: Context) -> CGSize? {
        let width = proposal.width ?? 300
        let fitted = view.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
        let most = UIFont.systemFont(ofSize: CometType.scaled(Self.fontSize, for: view.traitCollection)).lineHeight * Self.maxLines
        view.isScrollEnabled = fitted.height > most
        return CGSize(width: width, height: min(fitted.height, most))
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: MessageField
        let placeholder = UILabel()
        var sync = FieldSync()
        // Set while the field takes the draft, so the field's callbacks do not copy it back.
        var applying = false
        private var fontSize: CGFloat?

        init(_ parent: MessageField) {
            self.parent = parent
        }

        func textView(_ view: UITextView, shouldChangeTextIn range: NSRange, replacementText text: String) -> Bool {
            guard view.markedTextRange == nil else { return true }
            if text == "\n" && parent.onReturn() { return false }
            // A backspace into a picked token takes the whole token.
            if text.isEmpty && range.length == 1, parent.draft.tokenRanges.contains(where: { NSIntersectionRange($0, range).length > 0 }) {
                parent.draft.replace(range, with: "")
                return false
            }
            return true
        }

        func textViewDidBeginEditing(_ view: UITextView) {
            if parent.focused?.wrappedValue == false { parent.focused?.wrappedValue = true }
        }

        func textViewDidEndEditing(_ view: UITextView) {
            if parent.focused?.wrappedValue == true { parent.focused?.wrappedValue = false }
        }

        func textViewDidChange(_ view: UITextView) {
            guard !applying else { return }
            mirror(view)
            if view.markedTextRange == nil { restyle(view) }
        }

        func textViewDidChangeSelection(_ view: UITextView) {
            guard !applying, parent.draft.caret != view.selectedRange.location, parent.draft.text == view.text else { return }
            mirror(view)
        }

        private func mirror(_ view: UITextView) {
            let state = FieldSync.State(text: view.text, caret: view.selectedRange.location)
            sync.fieldChanged(to: state)
            parent.draft.text = state.text
            parent.draft.caret = state.caret
        }

        func restyle(_ view: UITextView) {
            let size = CometType.scaled(MessageField.fontSize, for: view.traitCollection)
            let font = UIFont.systemFont(ofSize: size)
            if fontSize != size {
                fontSize = size
                view.font = font
                placeholder.font = font
                (view as? ComposerTextView)?.hint.font = font
            }
            let plain: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: UIColor(CometTheme.fg)]
            let storage = view.textStorage
            storage.beginEditing()
            storage.setAttributes(plain, range: NSRange(location: 0, length: storage.length))
            for range in parent.draft.tokenRanges where NSMaxRange(range) <= storage.length {
                storage.addAttributes([.foregroundColor: UIColor(CometTheme.accent), .font: UIFont.systemFont(ofSize: size, weight: .medium)], range: range)
            }
            storage.endEditing()
            view.typingAttributes = plain

            placeholder.text = parent.placeholder
            placeholder.isHidden = !view.text.isEmpty
            placeholder.sizeToFit()
            (view as? ComposerTextView)?.hintText = parent.hint
        }
    }
}

// The field for the Composer menu's Send, which may hear a hardware Return before the field does.
@MainActor
final class ComposerField {
    weak var view: ComposerTextView?

    // A Return while the input method composes a word commits the word, as it does in the field, and sends nothing.
    func pressReturn() {
        guard let view else { return }
        if view.markedTextRange != nil {
            view.unmarkText()
        } else {
            _ = view.onKey(.enter, false, false)
        }
    }
}

// A text view takes only text from a paste. This one also offers Paste for images and hands them to the draft. It reads
// the pasteboard only inside the paste, so iOS asks the user for nothing before they paste. It also shows a picked
// skill's argument hint after the text.
final class ComposerTextView: UITextView {
    var onPasteImages: ([Data]) -> Void = { _ in }
    var onKey: (ComposerKey, _ composing: Bool, _ selecting: Bool) -> Bool = { _, _, _ in false }
    private var taken: Set<UIKeyboardHIDUsage> = []
    let hint = UILabel()
    var hintText: String? {
        didSet {
            hint.text = hintText
            setNeedsLayout()
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let end = caretRect(for: endOfDocument)
        let lineEnd = bounds.width - textContainerInset.right - textContainer.lineFragmentPadding
        let width = hintText == nil ? nil : ArgumentHint.width(fitting: hint.intrinsicContentSize.width, caretX: end.minX, lineEnd: lineEnd)
        hint.isHidden = width == nil
        guard let width else { return }
        let height = hint.intrinsicContentSize.height
        hint.frame = CGRect(x: end.minX, y: end.minY + (end.height - height) / 2, width: width, height: height)
    }

    // Only a hardware keyboard sends presses. The on-screen keyboard's Return arrives as typed text, in the delegate.
    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        let rest = presses.filter { press in
            guard let key = press.key, let composerKey = Self.composerKey(key), onKey(composerKey, markedTextRange != nil, selectedRange.length > 0) else { return true }
            taken.insert(key.keyCode)
            return false
        }
        if !rest.isEmpty { super.pressesBegan(rest, with: event) }
    }

    override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        let rest = untaken(presses)
        if !rest.isEmpty { super.pressesEnded(rest, with: event) }
    }

    override func pressesCancelled(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        let rest = untaken(presses)
        if !rest.isEmpty { super.pressesCancelled(rest, with: event) }
    }

    private func untaken(_ presses: Set<UIPress>) -> Set<UIPress> {
        presses.filter { press in
            guard let code = press.key?.keyCode, taken.remove(code) != nil else { return true }
            return false
        }
    }

    // Shift-Return and the keys with ⌘ go on to the field and the menus.
    private static func composerKey(_ key: UIKey) -> ComposerKey? {
        guard key.modifierFlags.subtracting([.alphaShift, .numericPad]).isEmpty else { return nil }
        switch key.keyCode {
        case .keyboardReturnOrEnter, .keypadEnter: return .enter
        case .keyboardUpArrow: return .up
        case .keyboardDownArrow: return .down
        case .keyboardEscape: return .escape
        default: return nil
        }
    }

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        (action == #selector(paste(_:)) && UIPasteboard.general.hasImages) || super.canPerformAction(action, withSender: sender)
    }

    override func paste(_ sender: Any?) {
        let board = UIPasteboard.general
        let content = PasteContent(items: board.types(forItemSet: nil) ?? [])
        if content.action != .images { super.paste(sender) }
        let images = content.images.compactMap { image in
            let item = IndexSet(integer: image.item)
            return board.data(forPasteboardType: image.type, inItemSet: item)?.first
                ?? (board.values(forPasteboardType: image.type, inItemSet: item)?.first as? UIImage)?.pngData()
        }
        if !images.isEmpty { onPasteImages(images) }
    }
}
