import CometKit
import SwiftUI
import UIKit

// A one-line field whose owner takes Return, the arrows and Escape. SwiftUI's own field keeps those keys to itself.
struct KeyField: UIViewRepresentable {
    private static let fontSize: CGFloat = 16

    @Binding var text: String
    let placeholder: String
    // Each new count gives the field the keyboard, with its words selected, so typing replaces them.
    let asks: Int
    // True takes the key. The on-screen keyboard's Return comes here too.
    let onKey: (ComposerKey, _ shift: Bool) -> Bool

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> KeyTextField {
        let view = KeyTextField()
        view.delegate = context.coordinator
        view.addTarget(context.coordinator, action: #selector(Coordinator.changed), for: .editingChanged)
        view.placeholder = placeholder
        view.textColor = UIColor(CometTheme.fg)
        view.tintColor = UIColor(CometTheme.accent)
        view.returnKeyType = .search
        view.autocorrectionType = .no
        view.autocapitalizationType = .none
        view.spellCheckingType = .no
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        view.setContentHuggingPriority(.defaultLow, for: .horizontal)
        return view
    }

    func updateUIView(_ view: KeyTextField, context: Context) {
        let coordinator = context.coordinator
        coordinator.parent = self
        view.onKey = onKey
        if view.text != text { view.text = text }
        view.font = .systemFont(ofSize: CometType.scaled(Self.fontSize, at: context.environment.dynamicTypeSize))
        guard coordinator.asks != asks else { return }
        coordinator.asks = asks
        // A view takes the keyboard only once it is in a window, which is after this update.
        Task {
            view.becomeFirstResponder()
            view.selectAll(nil)
        }
    }

    final class Coordinator: NSObject, UITextFieldDelegate {
        var parent: KeyField
        var asks: Int?

        init(_ parent: KeyField) {
            self.parent = parent
        }

        @objc func changed(_ view: UITextField) {
            parent.text = view.text ?? ""
        }

        func textFieldShouldReturn(_ view: UITextField) -> Bool {
            _ = parent.onKey(.enter, false)
            return false
        }
    }
}

final class KeyTextField: UITextField {
    var onKey: (ComposerKey, _ shift: Bool) -> Bool = { _, _ in false }
    private var keys = TakenKeys()

    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        let rest = keys.began(presses, but: .shift) { key, modifiers in
            markedTextRange == nil && onKey(key, modifiers.contains(.shift))
        }
        if !rest.isEmpty { super.pressesBegan(rest, with: event) }
    }

    override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        let rest = keys.ended(presses)
        if !rest.isEmpty { super.pressesEnded(rest, with: event) }
    }

    override func pressesCancelled(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        let rest = keys.ended(presses)
        if !rest.isEmpty { super.pressesCancelled(rest, with: event) }
    }
}

// The keys of a hardware keyboard that a field's owner took, so the field sees neither their start nor their end. Only
// a hardware keyboard sends presses.
@MainActor
struct TakenKeys {
    private var taken: Set<UIKeyboardHIDUsage> = []

    // The presses left for the field. A key with a modifier other than `allowed` is one of them.
    mutating func began(_ presses: Set<UIPress>, but allowed: UIKeyModifierFlags = [], take: (ComposerKey, UIKeyModifierFlags) -> Bool) -> Set<UIPress> {
        var rest: Set<UIPress> = []
        for press in presses {
            if let key = press.key, let composerKey = Self.composerKey(key, but: allowed), take(composerKey, key.modifierFlags) {
                taken.insert(key.keyCode)
            } else {
                rest.insert(press)
            }
        }
        return rest
    }

    mutating func ended(_ presses: Set<UIPress>) -> Set<UIPress> {
        var rest: Set<UIPress> = []
        for press in presses where press.key.flatMap({ taken.remove($0.keyCode) }) == nil { rest.insert(press) }
        return rest
    }

    private static func composerKey(_ key: UIKey, but allowed: UIKeyModifierFlags) -> ComposerKey? {
        guard key.modifierFlags.subtracting([.alphaShift, .numericPad]).isSubset(of: allowed) else { return nil }
        switch key.keyCode {
        case .keyboardReturnOrEnter, .keypadEnter: return .enter
        case .keyboardUpArrow: return .up
        case .keyboardDownArrow: return .down
        case .keyboardEscape: return .escape
        default: return nil
        }
    }
}
