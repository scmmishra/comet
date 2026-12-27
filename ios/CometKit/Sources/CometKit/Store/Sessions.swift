import Foundation
import Observation

// Each tab's session is its own observed object, so a delta in one tab redraws only the views that read that tab. The
// table changes only when a tab's session is added or removed.
@MainActor
@Observable
public final class Sessions {
    private var boxes: [String: Box] = [:]

    nonisolated init() {}

    public subscript(id: String) -> TabSessionState? {
        get { boxes[id]?.state }
        set {
            guard let newValue else {
                boxes[id] = nil
                return
            }
            if let box = boxes[id] {
                box.state = newValue
                box.changed()
            } else {
                boxes[id] = Box(newValue)
            }
        }
    }

    // Changes a tab's session where it is, so a long thread's items are not copied on every delta.
    @discardableResult
    public func mutate<Result>(_ id: String, _ body: (inout TabSessionState) -> Result) -> Result {
        let box = boxes[id] ?? add(id)
        let result = body(&box.state)
        box.changed()
        return result
    }

    public var ids: [String] { Array(boxes.keys) }

    public func id(where matches: (TabSessionState) -> Bool) -> String? {
        boxes.first { matches($0.value.state) }?.key
    }

    public func attention(_ id: String) -> Attention? {
        boxes[id]?.attention
    }

    public func lines(_ id: String) -> [ThreadLine] {
        boxes[id]?.lines ?? []
    }

    // Goes up with every change to the session.
    public func version(_ id: String) -> Int {
        boxes[id]?.version ?? 0
    }

    public func replace(with sessions: [String: TabSessionState]) {
        boxes = sessions.mapValues(Box.init)
    }

    private func add(_ id: String) -> Box {
        let box = Box(TabSessionState())
        boxes[id] = box
        return box
    }

    @MainActor
    @Observable
    fileprivate final class Box {
        var state: TabSessionState
        // Observed apart from the state, so a dot that shows a tab needs you redraws only when the dot changes.
        private(set) var attention: Attention?
        @ObservationIgnored fileprivate var version = 0
        @ObservationIgnored private var cached: (version: Int, lines: [ThreadLine])?

        init(_ state: TabSessionState) {
            self.state = state
            attention = state.attention
        }

        func changed() {
            version += 1
            let now = state.attention
            if attention != now { attention = now }
        }

        var lines: [ThreadLine] {
            let state = self.state
            if let cached, cached.version == version { return cached.lines }
            let lines = state.lines
            cached = (version, lines)
            return lines
        }
    }
}
