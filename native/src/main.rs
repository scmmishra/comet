//! Comet, drawn with Rune. The Bun core does the work. This app draws what it sends.

mod account;
mod agents;
mod answers;
mod appearance;
mod attachments;
mod base64;
mod branch_notice;
mod cards;
mod commands_card;
mod composer;
mod context_chips;
mod core;
mod diff;
// A copy of rune-kit's diff view, for what rune-kit's does not do. `diff_view/mod.rs` says what that is.
// Its options Review does not use yet, such as annotations and comments, stay with it.
#[allow(dead_code)]
mod diff_view;
mod extensions;
mod file_search;
mod format;
mod icons;
mod ids;
mod images;
mod instance;
mod keyboard;
mod lineage;
mod meters;
mod minimap;
mod model_picker;
mod models;
mod new_menu;
mod notifications;
mod opening;
mod palette;
mod panes;
mod panel;
mod plugins;
mod projects;
mod prompt_history;
mod protocol;
mod questions;
mod reply;
mod rewind;
mod scenes;
mod search;
mod session_menu;
mod settings;
mod shell;
mod start_screen;
mod tab_bar;
mod tab_numbers;
mod tabs;
mod theme;
mod theme_picker;
mod thread_find;
mod thread_now;
mod thread_view;
mod terminal;
mod terminal_view;
mod threads;
mod toasts;
mod triggers;
mod ui;
mod window_frame;
mod workspace;
mod worktrees;

use rune::{AppSpec, MenuItem, Titlebar, Tx};
use shell::{Comet, commands};

/// A menu item: its title and shortcut, if it has one, its menu and what it runs.
type Command = (&'static str, &'static str, &'static str, fn(&mut Comet, &mut Tx));

/// The app menu, Comet's first, which Rune fills when an item names no menu.
const APP_MENU: &str = "";

const NO_KEYS: &str = "";

const COMMANDS: &[Command] = &[
    ("New Session", "cmd+t", "File", commands::new_session),
    ("New Terminal", NO_KEYS, "File", commands::new_terminal),
    ("Open Folder…", "cmd+o", "File", commands::open_folder),
    ("Close Tab", "cmd+w", "File", commands::close_tab),
    ("Reopen Closed Tab", "cmd+shift+t", "File", commands::reopen_tab),
    ("Settings…", "cmd+,", APP_MENU, commands::settings),
    ("Terminal", "ctrl+`", "View", commands::terminal),
    ("Toggle Panel", "cmd+\\", "View", commands::toggle_panel),
    ("Command Palette…", "cmd+k", "View", commands::palette),
    ("Search Threads…", "cmd+shift+o", "View", commands::search_threads),
    ("Search Files…", "cmd+p", "View", commands::search_files),
];

fn main() {
    // Headless runs, such as `--snap`, start no core and save nothing, so they run beside a Comet. A release build
    // takes no flags: Rune ignores them there, so it opens as any Comet does, or ends if one runs.
    let headless = rune::is_headless();
    if !headless && let Err(message) = instance::move_desk_home() {
        eprintln!("comet: {message}");
        return;
    }
    let _lock = if headless { None } else { instance::lock() };
    if !headless && _lock.is_none() {
        eprintln!("comet: Comet is already running.");
        return;
    }
    rune::prewarm_gpu();
    // OpenCode sets `text-wrap-style: pretty` on every element: a paragraph never ends on a lone short word.
    // rune-kit's Markdown wraps its paragraphs greedily whatever this says, so a streamed paragraph does not
    // break again when it ends. Rune caches text layouts, so this runs before any text is laid out.
    rune::text::set_pretty_wrap(true);
    let core = core::Core::default();
    let state = core.clone();
    let frame = if headless { window_frame::WindowFrame::default() } else { window_frame::WindowFrame::load() };
    let placement = frame.placement();
    let last_appearance = if headless { appearance::LastAppearance::default() } else { appearance::LastAppearance::load() };
    let account = account::Account { last_appearance, ..Default::default() };
    let (sans, mono) = account.font_families();
    let color_scheme = account.color_scheme();
    let mut app = rune::App::new(AppSpec {
        min_size: Some((720.0, 480.0)),
        // Rune keeps the names for as long as it runs.
        families: (sans.leak(), mono.leak()),
        poll: Some(shell::poll),
        on_key: Some(keyboard::on_key),
        setup: Some(|s: &mut Comet, waker| s.images.setup(waker)),
        scenes: scenes::SCENES,
        ..AppSpec::new("Comet", (1280.0, 820.0), Comet::default, shell::view)
    })
    .init(move || {
        let mut comet = Comet::new(state.clone(), if headless { composer::Drafts::default() } else { composer::Drafts::load() });
        comet.window_frame = frame;
        comet.account = account;
        comet.notifier = notifications::Notifier::new(!headless);
        // A Comet run from the repo opens the folder `COMET_DIR` names, as `COMET_DIR=<folder> mise run dev` does.
        if let Some(dir) = opening::folder_from_env() {
            comet.open_asked(dir, None);
        }
        comet
    })
    .on_open_url(shell::open_url)
    .on_ime(shell::ime)
    .on_placement(window_frame::moved)
    .on_quit(shell::quitting)
    // Comet's text draws with grayscale smoothing, which is Rune's Off.
    .font_smoothing(rune::FontSmoothing::Off)
    .on_modifiers(shell::modifiers)
    // macOS lets Tab reach text fields only, until the user turns Keyboard navigation on.
    .tab_visits_controls(true)
    .color_scheme(color_scheme)
    .titlebar(Titlebar::new(shell::TITLEBAR_HEIGHT));
    if let Some(placement) = placement {
        app = app.window_placement(placement);
    }
    for &(title, keys, menu, action) in COMMANDS {
        let mut item = MenuItem::new(title, action);
        if keys != NO_KEYS {
            item = item.key_equivalent(keys.parse().expect("a shortcut"));
        }
        app = app.menu_item(if menu == APP_MENU { item } else { item.menu(menu) });
    }
    for (index, action) in commands::SHOW_TAB.into_iter().enumerate() {
        let number = workspace::tab_number(index).expect("a ⌘ number for each tab shortcut");
        let item = MenuItem::new(format!("Tab {number}"), action).key_equivalent(format!("cmd+{number}").parse().expect("a shortcut"));
        app = app.menu_item(item.menu("View"));
    }

    // The core starts beside the window, not after it, so both take their time at once. What it sends
    // before the loop runs waits in the handle. Headless runs start none.
    if !headless {
        let handle = app.handle();
        core.send(&protocol::ClientMessage::AgentsGet);
        core.start(move |event| handle.update_if(move |s: &mut Comet, tx| s.receive_if(event, tx)));
        core.stop_at_quit();
        notifications::on_click(app.handle());
    }
    // Rune ends the process when the app quits, so code after this line does not run.
    app.run();
}
