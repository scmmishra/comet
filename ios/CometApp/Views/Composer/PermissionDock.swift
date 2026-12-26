import CometKit
import SwiftUI

// The agent's requests, one at a time, above the composer. An answered one stays until its answer has shown. Then the
// next one takes its place, or the card drops into the composer. The card's height moves the thread with it.
struct PermissionDock: View {
    private struct Shown: Equatable {
        let request: PermissionRequest
        let waiting: Int
        var answer: PermissionAnswer?

        init?(_ requests: [PermissionRequest]) {
            guard let first = requests.first else { return nil }
            request = first
            waiting = requests.count
        }
    }

    private static let gap: CGFloat = 8
    private static let radius: CGFloat = 30
    private static let answerShows = Duration.milliseconds(320)
    private static let travel = Animation.spring(duration: 0.42, bounce: 0)
    // The last request is gone before the next one shows, so their words never overlap.
    private static let lastOut = Animation.easeOut(duration: 0.1)
    private static let nextIn = Animation.easeOut(duration: 0.2).delay(0.1)

    let agent: AgentId
    let requests: [PermissionRequest]
    let canSend: Bool
    // Returns whether the answer was sent.
    let onAnswer: (PermissionRequest, PermissionAnswer) -> Bool

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var shown: Shown?
    @State private var open: Bool
    // An answer shows for a moment before the card moves on.
    @State private var holding = false
    @State private var height: CGFloat?

    init(agent: AgentId, requests: [PermissionRequest], canSend: Bool, onAnswer: @escaping (PermissionRequest, PermissionAnswer) -> Bool) {
        self.agent = agent
        self.requests = requests
        self.canSend = canSend
        self.onAnswer = onAnswer
        _shown = State(initialValue: Shown(requests))
        _open = State(initialValue: !requests.isEmpty)
    }

    private var travel: Animation? { reduceMotion ? nil : Self.travel }

    var body: some View {
        let surface = RoundedRectangle(cornerRadius: Self.radius, style: .continuous)
        ZStack(alignment: .top) {
            if let shown {
                PermissionCard(agent: agent, request: shown.request, waiting: shown.waiting, answer: shown.answer, canSend: canSend, onAnswer: answer)
                    .fixedSize(horizontal: false, vertical: true)
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { measured in
                        withAnimation(height == nil ? nil : travel) { height = measured }
                    }
                    // Without it, each part inside runs its own animation as the card moves, and they drift apart.
                    .geometryGroup()
                    .id(shown.request.requestId)
                    .transition(.asymmetric(insertion: .opacity.animation(Self.nextIn), removal: .opacity.animation(Self.lastOut)))
            }
        }
        .frame(height: open ? height : 0, alignment: .top)
        .clipShape(surface)
        .background {
            // Not glass: glass cannot show other glass through it, and the slide's knob is glass.
            surface
                .fill(CometTheme.card)
                .stroke(CometTheme.glassEdge, lineWidth: 0.5)
                .shadow(color: .black.opacity(0.12), radius: 15, y: 6)
        }
        .padding(.bottom, open ? Self.gap : 0)
        .opacity(open ? 1 : 0)
        .onChange(of: requests) { settle() }
        .task(id: holding) {
            guard holding, (try? await Task.sleep(for: Self.answerShows)) != nil else { return }
            holding = false
            settle()
        }
    }

    private func answer(_ answer: PermissionAnswer) -> Bool {
        guard let shown, shown.answer == nil, open, onAnswer(shown.request, answer) else { return false }
        self.shown?.answer = answer
        holding = true
        return true
    }

    private func settle() {
        guard !holding else { return }
        if let next = Shown(requests) {
            withAnimation(travel) {
                shown = next
                open = true
            }
        } else {
            withAnimation(travel) { open = false } completion: {
                if !open { shown = nil }
            }
        }
    }
}
