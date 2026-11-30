//! A new tab: the wordmark, the composer, the project and
//! checkout it works in, and threads to pick up again.

use crate::composer;
use crate::format;
use crate::protocol::{ClientMessage, TabInfo, ThreadSummary};
use crate::shell::{self, Comet};
use crate::cards::Lane;
use rune::{El, ScrollSpec, col, icon, row, text};
use rune_kit::{Kit, Menu, MenuItem, Placement};
use rune_theme_opencode::icons as ic;

/// Threads the start screen offers to pick up again.
const RECENT_THREADS: usize = 8;
/// The wordmark is a fifth of the window's width, from 120 to 240 points, `clamp(120px, 20vw, 240px)`.
const WORDMARK_SIZES: (f32, f32) = (120.0, 240.0);
/// The screen starts 6% of the window's height down, `pt-[6vh]`.
const TOP: f32 = 0.06;
/// How strongly the wordmark shows over the panel, `color-mix(… 9.6%)`.
const WORDMARK_ALPHA: f32 = 0.096;

/// A new tab, on the thread's lane: the wordmark, the composer, the project and branch it works in, and threads to pick up again.
pub fn start_screen(s: &Comet, tab: &TabInfo, lane: Option<Lane>, window: Option<[f32; 2]>, k: &Kit, layer: &mut Vec<El>) -> El {
    let [width, height] = window.unwrap_or([1280.0, 820.0]);
    let size = (width * 0.2).clamp(WORDMARK_SIZES.0, WORDMARK_SIZES.1);
    let wordmark = text("comet")
        .font(rune::TextStyle { size, weight: 600.0, line_height: size, tracking: -0.06 * size, ..k.ty.body })
        .color(k.c.text_base.alpha(WORDMARK_ALPHA))
        .a11y_hidden()
        .mb(-18.0 - 0.26 * size);
    let checkout = crate::worktrees::checkout_menu(s, tab, k, layer).map(|menu| row().gap(4.0).items_center().child(text("/").font(crate::theme::text(13.0)).color(k.c.text_faint)).child(menu));
    let place = row().gap(4.0).items_center().px(2.0).child(project_switcher(s, tab, k, layer)).children(checkout);
    let content = col()
        .w_full()
        .gap(18.0)
        .child(row().w_full().justify_center().child(wordmark))
        .child(composer::composer(s, tab, composer::ListAt::Below, k, layer))
        .child(place)
        .children(recent_threads(s, tab, k));
    col().key(format!("start-{}", tab.id)).w_full().grow(1.0).min_h(0.0).scroll(ScrollSpec { stick_bottom: false }).pt(TOP * height).pb(24.0).child(crate::thread_view::in_lane(content, lane))
}

/// Moves this tab to another project. Its thread has not started, so nothing is lost.
fn project_switcher(s: &Comet, tab: &TabInfo, k: &Kit, layer: &mut Vec<El>) -> El {
    let name = shell::project_label(s, &tab.project);
    let home = s.projects.home(&tab.project).to_owned();
    let trigger = row()
        .key("project-switcher")
        .h(32.0)
        .gap(8.0)
        .items_center()
        .px(6.0)
        .radius(8.0)
        .hover(k.c.hover)
        .role("button")
        .on_press(|s: &mut Comet| s.start.project_menu = !s.start.project_menu)
        .child(shell::project_mark(s, &tab.project, k))
        .child(text(name).font(crate::theme::text(13.0)).color(k.c.text_muted))
        .child(icon(&ic::CHEVRON_DOWN, crate::icons::SIZE).color(k.c.text_faint));
    let mut menu = Menu::new("project-menu").trigger(trigger).open(s.start.project_menu).placement(Placement::BottomStart).gutter(8.0).min_width(280.0).group_label("Projects").on_close(|s: &mut Comet| s.start.project_menu = false);
    for project in &s.workspace.recent {
        let (id, dir) = (tab.id.clone(), project.clone());
        // Each project with its mark.
        menu = menu.item(MenuItem::new(s.account.project_label(project)).lead(shell::project_mark(s, project, k)).checked(*project == home).on_select(move |s: &mut Comet| {
            let dir = dir.clone();
            s.move_tab(&id, dir);
            s.start.project_menu = false;
        }));
    }
    let id = tab.id.clone();
    menu.separator()
        .item(MenuItem::new("Open folder…").on_select_tx(move |s: &mut Comet, tx| {
            s.start.project_menu = false;
            let id = id.clone();
            tx.open_folder(rune::FileDialogOptions { title: "Open Folder".into(), ..Default::default() }, move |s: &mut Comet, result, _| {
                if let Ok(Some(dir)) = result {
                    let dir = dir.to_string_lossy().into_owned();
                    s.move_tab(&id, dir);
                }
            });
        }))
        .build(k, layer)
}

/// Threads in this tab's repo that no tab has open. Picking one continues it in the checkout it runs in.
fn recent_threads(s: &Comet, tab: &TabInfo, k: &Kit) -> Option<El> {
    let project = s.projects.get(&tab.project)?;
    let closed: Vec<&ThreadSummary> = project.threads.as_ref()?.iter().filter(|t| s.tab_with(t).is_none()).take(RECENT_THREADS).collect();
    if closed.is_empty() {
        return None;
    }
    let current = project.space.as_ref().map(|space| space.branch.as_str());
    let now = format::now_ms();
    let rows = closed.into_iter().map(|thread| {
        // A thread's branch shows when it differs from the branch the project is on now.
        let other = thread.branch.as_deref().filter(|b| Some(*b) != current).map(|b| {
            row().gap(4.0).items_center().child(icon(&ic::BRANCH, crate::icons::SIZE).color(k.c.text_faint)).child(text(b.to_owned()).font(crate::theme::text(12.0)).color(k.c.text_faint))
        });
        // A thread from another checkout of the repo names its folder.
        let elsewhere = (thread.project != s.projects.home(&tab.project)).then(|| {
            row().gap(4.0).items_center().child(icon(&ic::OUTLINE_WORKTREE, crate::icons::SIZE).color(k.c.text_faint)).child(text(format::project_name(&thread.project).to_owned()).font(crate::theme::text(12.0)).color(k.c.text_faint))
        });
        let summary = thread.clone();
        row()
            .key(format!("thread-{}", thread.id))
            .h(36.0)
            .w_full()
            .gap(10.0)
            .items_center()
            .px(8.0)
            .radius(7.0)
            .hover(k.c.hover)
            .hover_group()
            .role("button")
            .on_press(move |s: &mut Comet| s.open_thread(&summary))
            // The agent the thread ran on, which the tab that continues it runs.
            .child(crate::agents::mark(&thread.agent, 14.0, k))
            .child(text(thread.title.clone()).font(crate::theme::text(13.0)).color(k.c.text_muted).group_color(k.c.text_base).truncate().grow(1.0))
            .children(elsewhere)
            .children(other)
            // `w-12 text-right`: times end on one edge, whatever their length.
            .child(row().w(48.0).justify_end().child(text(format::ago(thread.updated_at, now)).font(crate::theme::text(12.0)).color(k.c.text_faint)))
    });
    Some(col().w_full().gap(4.0).pt(8.0).child(text("Recent threads").font(crate::theme::text(12.0)).color(k.c.text_faint).px(8.0).pb(4.0)).children(rows))
}

/// What the start screen has open.
#[derive(Default)]
pub struct Start {
    project_menu: bool,
    /// The tab the start screen last read, and the project it read.
    read_for: Option<(String, String)>,
}

impl Comet {
    /// Reads the active tab's project whenever another tab comes to the front, or the tab moves to another folder.
    pub fn sync_start(&mut self) {
        let Some(tab) = self.workspace.active_tab() else { return };
        let wanted = (tab.id.clone(), tab.project.clone());
        if self.start.read_for.as_ref() == Some(&wanted) {
            return;
        }
        for part in crate::projects::START_PARTS {
            self.tell(ClientMessage::ProjectGet { project: wanted.1.clone(), part: part.into() });
        }
        self.start.read_for = Some(wanted);
    }
}
