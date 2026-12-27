import CometKit
import SwiftUI

// What the window's shortcuts do, as the layout on screen does it. Each one calls the function its button calls. Nil
// turns an item off, and a sheet over the window turns off all but the one that closes it. Two values with the same state hold the same actions, so they compare by state, and the menus
// update only when an item turns on or off.
struct WindowActions: Equatable {
    struct Toggle: Equatable {
        let shown: Bool
        let action: () -> Void

        static func == (a: Toggle, b: Toggle) -> Bool { a.shown == b.shown }
    }

    private struct State: Equatable {
        // The sidebar and Space toggles and the search act on the layout they were made for.
        var layout: WindowLayout
        var listed = false
        var threads: [String] = []
        var open: String?
        var canStop = false
        var canBrowse = false
        var canReopen = false
        var canOpenSettings = false
        var shown: String?
        var finding = false
    }

    private(set) var newThread: (() -> Void)?
    private(set) var reopenTab: (() -> Void)?
    private(set) var search: (() -> Void)?
    // In the order the list shows the threads, up to ⌘9.
    private(set) var threads: [() -> Void] = []
    private(set) var close: (() -> Void)?
    let sidebar: Toggle?
    let space: Toggle?
    private(set) var browse: (() -> Void)?
    private(set) var stop: (() -> Void)?
    private(set) var searchFiles: (() -> Void)?
    private(set) var find: (() -> Void)?
    // One match on, or back. Only while the find bar is open.
    private(set) var findStep: ((_ forward: Bool) -> Void)?
    private(set) var settings: (() -> Void)?
    private var state: State

    @MainActor
    init(store: CometStore, nav: Binding<Navigation<ActiveSheet>>, layout: WindowLayout, open: @escaping (String) -> Void, search: (() -> Void)?, sidebar: Toggle?, space: Toggle?, clearPanels: @escaping () -> Void = {}) {
        state = State(layout: layout)
        // The phone shows the past threads in a sheet.
        let pastSheet = layout == .phone && nav.wrappedValue.pastThreads != nil
        if nav.wrappedValue.sheet != nil || pastSheet {
            let isSpace = if case .space = nav.wrappedValue.sheet { true } else { false }
            self.sidebar = nil
            self.space = isSpace ? space : nil
            return
        }
        self.sidebar = sidebar
        self.space = space
        state.canOpenSettings = true
        settings = { nav.wrappedValue.sheet = .settings() }
        let revoked = if case .revoked = store.connectionState { true } else { false }
        if store.connectionState.pairedMac != nil && !revoked {
            state.listed = true
            state.canBrowse = true
            let listed = (1...CometStore.numberedTabs).compactMap(store.tab(number:)).map(\.id)
            state.threads = listed
            newThread = { nav.startNewThread(on: store) }
            self.search = search
            threads = listed.map { id in { open(id) } }
            browse = {
                if !nav.wrappedValue.composing || store.newThread == nil {
                    nav.startNewThread(on: store)
                }
                nav.wrappedValue.sheet = .folders
            }
            if store.connectionState.isConnected {
                state.canReopen = true
                reopenTab = { store.reopenClosedTab() }
            }
        }
        if let tabId = nav.wrappedValue.tabId {
            state.open = tabId
            close = { nav.close(tabId, on: store) }
            searchFiles = {
                clearPanels()
                nav.wrappedValue.sheet = .files(tabId: tabId)
            }
            if store.session(for: tabId).canStop {
                state.canStop = true
                stop = { store.interrupt(tabId: tabId) }
            }
        }
        if let tabId = nav.wrappedValue.shownThread(in: layout) {
            state.shown = tabId
            find = {
                clearPanels()
                store.finder.open(tabId)
            }
            if store.finder.tabId == tabId {
                state.finding = true
                findStep = { store.finder.step(forward: $0) }
            }
        }
    }

    static func == (a: WindowActions, b: WindowActions) -> Bool {
        a.state == b.state && a.sidebar == b.sidebar && a.space == b.space
    }
}

// Reads the store for the window's shortcuts in a view of its own, so a change they read, such as a session that
// starts work, draws nothing else.
struct WindowActionsPublisher: View {
    let actions: () -> WindowActions

    var body: some View {
        Color.clear.focusedSceneValue(\.window, actions())
    }
}

extension FocusedValues {
    @Entry var window: WindowActions?
}

// The menus a hardware keyboard's ⌘ shows, as the Mac app names them where it has the same command.
struct CometCommands: Commands {
    @FocusedValue(\.window) private var window
    @FocusedValue(\.composer) private var composer

    var body: some Commands {
        CommandGroup(replacing: .appSettings) {
            item("Settings…", window?.settings)
                .keyboardShortcut(",", modifiers: .command)
        }
        CommandMenu("Threads") {
            item("New Thread", window?.newThread)
                .keyboardShortcut("t", modifiers: .command)
            item("Reopen Closed Thread", window?.reopenTab)
                .keyboardShortcut("t", modifiers: [.command, .shift])
            item("Search Threads", window?.search)
                .keyboardShortcut("o", modifiers: [.command, .shift])
            // The Mac's ⌘K also lists actions, which iOS has no list of.
            item("Search", window?.search)
                .keyboardShortcut("k", modifiers: .command)
            ForEach(1...CometStore.numberedTabs, id: \.self) { number in
                item("Go to Thread \(number)", window?.threads.indices.contains(number - 1) == true ? window?.threads[number - 1] : nil)
                    .keyboardShortcut(KeyEquivalent(Character("\(number)")), modifiers: .command)
            }
            item("Close Thread", window?.close)
                .keyboardShortcut("w", modifiers: .command)
        }
        CommandGroup(after: .pasteboard) {
            item("Find in Thread", window?.find)
                .keyboardShortcut("f", modifiers: .command)
            item("Find Next", window?.findStep.map { step in { step(true) } })
                .keyboardShortcut("g", modifiers: .command)
            item("Find Previous", window?.findStep.map { step in { step(false) } })
                .keyboardShortcut("g", modifiers: [.command, .shift])
        }
        CommandGroup(replacing: .sidebar) {
            item(window?.sidebar?.shown == true ? "Hide Sidebar" : "Show Sidebar", window?.sidebar?.action)
                .keyboardShortcut("s", modifiers: [.command, .control])
            item(window?.space?.shown == true ? "Hide Space Details" : "Show Space Details", window?.space?.action)
                .keyboardShortcut("\\", modifiers: .command)
        }
        CommandMenu("Composer") {
            // The field takes a plain Return first. Both run the composer's Return.
            item("Send", composer?.send)
                .keyboardShortcut(.return, modifiers: [])
            item("Queue or Steer", composer?.sendOther)
                .keyboardShortcut(.return, modifiers: .command)
            item("Stop Agent", window?.stop)
                .keyboardShortcut(".", modifiers: .command)
        }
        CommandMenu("Projects") {
            item("Browse Folders", window?.browse)
                .keyboardShortcut("o", modifiers: .command)
            item("Search Files", window?.searchFiles)
                .keyboardShortcut("p", modifiers: .command)
        }
    }

    // The system's own Find has the same keys, and iPadOS gives them to it. No text view here answers it.
    static func takeFindKeys() {
        let menus = UIMainMenuSystem.Configuration()
        menus.findingPreference = .removed
        UIMainMenuSystem.shared.setBuildConfiguration(menus)
    }

    private func item(_ title: String, _ action: (() -> Void)?) -> some View {
        Button(title) { action?() }
            .disabled(action == nil)
    }
}
