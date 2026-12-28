import Foundation

// What a view draws for a code block, kept by its language and code, so a row the thread draws again does not colour its
// code again. A block that streams is coloured once per delta, and each of those takes a place until newer ones do.
@MainActor
public final class CodeBlockCache<Drawn> {
    private struct Key: Hashable {
        let language: String?
        let code: String
    }

    private static var kept: Int { 64 }

    private var drawn: [Key: Drawn] = [:]
    private var order: [Key] = []

    nonisolated public init() {}

    public func block(_ code: String, language: String?, draw: () -> Drawn) -> Drawn {
        let key = Key(language: language, code: code)
        if let kept = drawn[key] { return kept }
        let next = draw()
        drawn[key] = next
        order.append(key)
        if order.count > Self.kept { drawn[order.removeFirst()] = nil }
        return next
    }
}
