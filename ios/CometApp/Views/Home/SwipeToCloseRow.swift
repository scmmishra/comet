import CometKit
import SwiftUI

struct SwipeToCloseRow<Content: View>: View {
    static var actionWidth: CGFloat { 86 }

    let isOpen: Bool
    let onOpenChange: (Bool) -> Void
    let onClose: () -> Void
    @ViewBuilder var content: Content

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var rest: CGFloat
    @State private var grabbedAt: CGFloat?
    @State private var dragOffset: CGFloat?
    @State private var settle: Settle?
    @State private var width: CGFloat = 0

    init(isOpen: Bool, onOpenChange: @escaping (Bool) -> Void, onClose: @escaping () -> Void, @ViewBuilder content: () -> Content) {
        self.isOpen = isOpen
        self.onOpenChange = onOpenChange
        self.onClose = onClose
        self.content = content()
        _rest = State(initialValue: isOpen ? -Self.actionWidth : 0)
    }

    var body: some View {
        TimelineView(.animation(paused: settle == nil)) { context in
            let offset = reduceMotion ? 0 : offset(at: context.date)
            content
                .background(CometTheme.card)
                .offset(x: offset)
                .background(alignment: .trailing) {
                    if offset < 0 {
                        action.frame(width: -offset)
                    }
                }
        }
        .overlay(alignment: .trailing) {
            if reduceMotion && rest < 0 {
                action
                    .frame(width: Self.actionWidth)
                    .transition(.opacity)
            }
        }
        .clipped()
        .gesture(HorizontalPan(canBegin: canBegin, onBegan: began, onChanged: changed, onEnded: ended))
        .onGeometryChange(for: CGFloat.self, of: \.size.width) { width = $0 }
        .sensoryFeedback(.impact(weight: .medium), trigger: armed) { _, armed in armed }
        .accessibilityAction(named: "Close", onClose)
        .onChange(of: isOpen) { _, open in
            if !open && dragOffset == nil && rest != 0 {
                settle(to: 0, damping: 1)
            }
        }
        .task(id: settle?.id) {
            guard let current = settle else { return }
            try? await Task.sleep(for: .seconds(current.spring.duration))
            guard settle?.id == current.id else { return }
            settle = nil
            if current.closesThread { onClose() }
        }
    }

    private var action: some View {
        ZStack(alignment: armed ? .leading : .trailing) {
            CometTheme.red
            Button(action: onClose) {
                VStack(spacing: 3) {
                    Image(systemName: "xmark")
                        .font(.system(size: 19, weight: .semibold))
                    Text("Close")
                        .font(.system(size: 12, weight: .semibold))
                }
                .foregroundStyle(.white)
                .frame(width: Self.actionWidth)
                .frame(maxHeight: .infinity)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHidden(true)
        }
        .animation(.spring(response: 0.3, dampingFraction: 1), value: armed)
    }

    private var armed: Bool {
        guard let dragOffset, width > 0 else { return false }
        return -dragOffset >= width * SwipeRowPhysics.fullSwipeFraction
    }

    private func offset(at date: Date) -> CGFloat {
        if let dragOffset { return dragOffset }
        if let settle { return settle.spring.value(at: date.timeIntervalSince(settle.start)) }
        return rest
    }

    private func canBegin(_ translation: CGFloat) -> Bool {
        translation < 0 || offset(at: .now) < 0
    }

    private func began() {
        let now = Date()
        grabbedAt = reduceMotion ? rest : offset(at: now)
        settle = nil
        onOpenChange(true)
    }

    private func changed(_ translation: CGFloat) {
        guard let grabbedAt else { return }
        dragOffset = SwipeRowPhysics.trackedOffset(grabbedAt + translation, openWidth: Self.actionWidth, rowWidth: width)
    }

    private func ended(_ translation: CGFloat, _ velocity: CGFloat) {
        changed(translation)
        let released = dragOffset ?? rest
        grabbedAt = nil
        switch SwipeRowPhysics.rest(offset: released, velocity: velocity, openWidth: Self.actionWidth, rowWidth: width) {
        case .closed:
            settle(to: 0, from: released, velocity: velocity, damping: 1)
            onOpenChange(false)
        case .open:
            settle(to: -Self.actionWidth, from: released, velocity: velocity, damping: 0.85)
        case .fullSwipe:
            settle(to: -width, from: released, velocity: velocity, damping: 1, closesThread: true)
        }
        dragOffset = nil
    }

    private func settle(to target: CGFloat, from start: CGFloat? = nil, velocity: CGFloat? = nil, damping: Double, closesThread: Bool = false) {
        let now = Date()
        if reduceMotion {
            settle = nil
            withAnimation(.easeOut(duration: 0.2)) { rest = target }
            if closesThread { onClose() }
            return
        }
        let from = start ?? offset(at: now)
        let speed = velocity ?? settle.map { $0.spring.velocity(at: now.timeIntervalSince($0.start)) } ?? 0
        rest = target
        settle = Settle(
            spring: SwipeRowPhysics.Spring(from: from, velocity: speed, to: target, response: 0.35, damping: damping),
            start: now,
            closesThread: closesThread
        )
    }
}

private struct Settle {
    let id = UUID()
    let spring: SwipeRowPhysics.Spring
    let start: Date
    let closesThread: Bool
}
