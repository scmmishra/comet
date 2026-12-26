use crate::format;
use crate::icons;
use crate::protocol::{Changes, ClientMessage, Space, Subagent, TabInfo, ThreadItem};
use crate::shell::Comet;
use crate::subagents::{self, Status};
use crate::theme;
use rune::{El, ScrollSpec, col, el, icon, memo, row, text};
use rune_kit::{Badge, BadgeVariant, IconButton, IconButtonVariant, Kit, Placement, popover};
use rune_theme_opencode::icons as ic;
use std::hash::{DefaultHasher, Hash, Hasher};

pub const RAIL_WIDTH: f32 = 264.0;
const RAIL_EDGE: f32 = 8.0;
const RAIL_SPACE: f32 = 288.0;
const RAIL_FROM: f32 = 904.0;
const EDGE: f32 = 16.0;
const DETAIL_WIDTH: f32 = 440.0;
// The rows past these scroll inside the card, so the cards below keep their place.
const SUBAGENT_ROWS: f32 = 9.0;
const SUBAGENTS_FADE: f32 = 28.0;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Lane {
    pub left: f32,
    pub width: f32,
}

impl Lane {
    pub fn for_session(width: f32, column: f32) -> Lane {
        if width >= RAIL_FROM {
            let lane = column.min(width - RAIL_SPACE - EDGE);
            Lane { left: EDGE.max(((width - lane) / 2.0).min(width - RAIL_SPACE - lane)), width: lane }
        } else {
            let lane = column.min(width - 2.0 * EDGE);
            Lane { left: (width - lane) / 2.0, width: lane }
        }
    }

    pub fn rail(width: f32) -> bool {
        width >= RAIL_FROM
    }
}

#[derive(Default)]
pub struct Cards {
    open_subagent: Option<String>,
    chip_open: bool,
}

impl Cards {
    pub fn close_chip(&mut self) {
        self.chip_open = false;
    }
}

pub fn rail(s: &Comet, tab: &TabInfo, k: &Kit, layer: &mut Vec<El>) -> El {
    let subagents = subagents_card(s, tab, k, layer);
    let space = s.projects.get(&tab.project).and_then(|p| p.space.as_ref()).map(|space| space_card(s, space, &tab.id, k));
    col()
        .key("rail")
        .w(RAIL_WIDTH)
        .gap(8.0)
        .pb(8.0)
        .pin(None, Some(0.0), Some(RAIL_EDGE), Some(0.0))
        .scroll(ScrollSpec { stick_bottom: false })
        .children(subagents)
        .children(background_card(s, &tab.id, k))
        .children(space)
        .children(crate::commands_card::card(s, &tab.project, k, layer))
        .children(plugin_cards(s, tab, k))
}

pub fn space_chip(s: &Comet, tab: &TabInfo, k: &Kit, layer: &mut Vec<El>) -> El {
    let space = s.projects.get(&tab.project).and_then(|p| p.space.as_ref());
    let words = |w: String, color| text(w).font(crate::theme::text(12.0)).color(color);
    let chip = row()
        .key("space-chip")
        .h(28.0)
        .gap(8.0)
        .items_center()
        .radius(7.0)
        .fill(k.c.layer_02)
        .px(10.0)
        .role("button")
        .label("Project cards")
        .expanded(s.cards.chip_open)
        .on_press(|s: &mut Comet| s.cards.chip_open = !s.cards.chip_open);
    let chip = match space {
        Some(space) => chip.child(icon(&ic::BRANCH, icons::SIZE).color(k.c.text_muted)).child(words(space.branch.clone(), k.c.text_base).truncate().max_w(160.0)).child(changes(space, k)),
        None => chip.child(words("Commands".into(), k.c.text_base)),
    };
    if s.cards.chip_open {
        let cards = col()
            .key("space-chip-cards")
            .w(RAIL_WIDTH)
            .gap(8.0)
            .children(background_card(s, &tab.id, k))
            .children(space.map(|space| space_card(s, space, &tab.id, k)))
            .children(crate::commands_card::card(s, &tab.project, k, layer))
            .children(plugin_cards(s, tab, k))
            .modal(true, |s: &mut Comet| s.cards.chip_open = false);
        layer.push(popover::anchored(k, cards, "space-chip", Placement::BottomEnd, 4.0));
    }
    chip
}

fn changes(space: &Space, k: &Kit) -> El {
    let faint = |words: String| text(words).font(crate::theme::text(12.0)).color(k.c.text_muted);
    match &space.changes {
        Some(c) if c.additions > 0 || c.deletions > 0 => crate::ui::diff_changes(k, c.additions, c.deletions),
        other => faint(changes_words(other.as_ref())),
    }
}

fn changes_words(changes: Option<&Changes>) -> String {
    match changes {
        None => "Could not count".into(),
        Some(Changes { files: 0, .. }) => "None".into(),
        Some(Changes { files, .. }) => format::plural(*files as usize, "file"),
    }
}

fn plugin_cards(s: &Comet, tab: &TabInfo, k: &Kit) -> Vec<El> {
    let Some(layout) = s.plugins.layouts.get(&tab.id) else { return Vec::new() };
    layout
        .cards
        .iter()
        .filter(|view| !s.plugins.is_empty(view))
        .map(|view| {
            card(k, 6.0)
                .key(format!("card-{}", view.id))
                .child(heading(view.title.clone(), k))
                .child(col().w_full().px(8.0).child(crate::plugins::view(s, view, &tab.project, crate::plugins::Frame::Card, k)))
        })
        .collect()
}

fn card(k: &Kit, padding: f32) -> El {
    // Rune draws a border inside the box without taking room, where CSS sets the content in by its width, so the padding adds it.
    col().w_full().radius(12.0).fill(k.c.layer_01).border(1.0, k.c.border_muted).padding(padding + 1.0)
}

fn heading(words: String, k: &Kit) -> El {
    text(words).font(crate::theme::text(12.0)).color(k.c.text_faint).px(8.0).pb(4.0).pt(6.0)
}

fn line(k: &Kit, mark: &'static rune::Icon, words: String, detail: Option<El>) -> El {
    row()
        .w_full()
        .gap(10.0)
        .items_center()
        .px(8.0)
        .py(7.0)
        .radius(7.0)
        .child(icon(mark, 15.0).color(k.c.text_muted))
        .child(text(words).font(crate::theme::text(13.0)).color(k.c.text_base).truncate().grow(1.0))
        .children(detail)
}

fn space_card(s: &Comet, space: &Space, tab: &str, k: &Kit) -> El {
    let faint = |words: String| text(words).font(crate::theme::text(13.0)).color(k.c.text_faint);
    let upstream = space.upstream.as_ref().and_then(|u| {
        let parts: Vec<String> = [(u.ahead, "↑"), (u.behind, "↓")].iter().filter(|(n, _)| *n > 0).map(|(n, a)| format!("{a}{n}")).collect();
        (!parts.is_empty()).then(|| faint(parts.join(" ")))
    });
    let moving = crate::worktrees::moving_line(s, tab, k);
    // Review already shows the folder the thread moves to, which these counts are not of.
    let changes = moving.is_none().then(|| changes(space, k));
    let place = crate::worktrees::space_line(space, tab, k).unwrap_or_else(|| line(k, &ic::FOLDER, s.short_path(&space.root), None));
    let tab = tab.to_owned();
    let changes_line = line(k, &ic::REVIEW, "Changes".into(), changes).hover(k.c.bg_base).role("button").on_press(move |s: &mut Comet| s.open_review(&tab, "git"));
    let local = col().w_full().padding(6.0).child(place).children(moving).child(line(k, &ic::BRANCH, space.branch.clone(), upstream)).child(changes_line);
    let pr = space.pr.as_ref().map(|pr| {
        let (state, accent) = match (pr.state.as_str(), pr.draft) {
            ("MERGED", _) => ("Merged", false),
            ("CLOSED", _) => ("Closed", false),
            (_, true) => ("Draft", false),
            _ => ("Ready", true),
        };
        let badge = Badge::new(state).variant(if accent { BadgeVariant::Accent } else { BadgeVariant::Neutral }).build(k);
        let url = pr.url.clone();
        let head = row()
            .w_full()
            .gap(10.0)
            .px(8.0)
            .py(7.0)
            .radius(7.0)
            .hover(k.c.bg_base)
            .role("link")
            .on_press(move |s: &mut Comet, tx: &mut rune::Tx| {
                if let Err(e) = tx.open_url(&url) {
                    s.toasts.show(e.to_string(), true);
                }
            })
            .child(icon(&icons::PULL_REQUEST, 15.0).color(k.c.text_muted))
            .child(
                col()
                    .grow(1.0)
                    .min_w(0.0)
                    .gap(2.0)
                    .child(text(pr.title.clone()).font(crate::theme::text(13.0).lh(17.875)).color(k.c.text_base).wrap())
                    .child(row().w_full().items_center().child(text(format!("#{}", pr.number)).font(crate::theme::mono(13.0)).color(k.c.text_faint).grow(1.0)).child(badge)),
            );
        let total = pr.checks.passed + pr.checks.failed + pr.checks.pending;
        let checks = (total > 0).then(|| {
            let badge = if pr.checks.failed > 0 {
                Badge::new(format!("{} failing", pr.checks.failed)).variant(BadgeVariant::Danger).build(k)
            } else if pr.checks.pending > 0 {
                Badge::new(format!("{} running", pr.checks.pending)).variant(BadgeVariant::Subtle).build(k)
            } else {
                Badge::new(format!("{} / {total}", pr.checks.passed)).variant(BadgeVariant::Success).build(k)
            };
            line(k, &ic::CHECK, "Checks".into(), Some(badge))
        });
        // The top border takes a point of room in CSS, which Rune's does not.
        col().w_full().padding(6.0).pt(7.0).border_sides([1.0, 0.0, 0.0, 0.0], k.c.border_muted).child(head).children(checks)
    });
    card(k, 0.0).key("space-card").child(local).children(pr)
}

fn subagents_card(s: &Comet, tab: &TabInfo, k: &Kit, layer: &mut Vec<El>) -> Option<El> {
    let thread = s.threads.get(&tab.id)?;
    let nodes = subagents::this_turn(thread);
    if nodes.is_empty() {
        return None;
    }
    let opened = s.cards.open_subagent.as_ref();
    if let Some(subagent) = thread.subagents.iter().find(|x| opened == Some(&x.meta.id)) {
        let detail = crate::ui::popover(k, subagent_detail(s, subagent, &tab.agent, k)).modal(true, |s: &mut Comet| s.cards.open_subagent = None);
        layer.push(popover::anchored(k, detail, &format!("subagent-{}", subagent.meta.id), Placement::LeftStart, 12.0));
    }
    let rows = nodes.iter().map(|node| {
        let id = &node.subagent.id;
        let open = opened == Some(id);
        let next = (!open).then(|| id.clone());
        let row = subagents::row(node.subagent, &tab.agent, s.now_ms, k)
            .key(format!("subagent-{id}"))
            .fill(if open { k.c.bg_base } else { rune::Color::TRANSPARENT })
            .expanded(open)
            .on_press(move |s: &mut Comet| s.cards.open_subagent = next.clone());
        subagents::indented(row, node.level, k)
    });
    let list = col().key("subagents-list").w_full().max_h(SUBAGENT_ROWS * subagents::ROW_HEIGHT).scroll(ScrollSpec { stick_bottom: false }).scroll_edge_fade(SUBAGENTS_FADE).children(rows.collect::<Vec<_>>());
    Some(card(k, 6.0).key("subagents-card").role("region").label("Subagents").child(heading(subagents::heading("Subagents", &nodes), k)).child(list))
}

fn background_card(s: &Comet, tab: &str, k: &Kit) -> Option<El> {
    let thread = s.threads.get(tab)?;
    if thread.background.is_empty() {
        return None;
    }
    let rows = thread.background.iter().map(|task| {
        let (tab, id) = (tab.to_owned(), task.id.clone());
        let stop = IconButton::new(&ic::STOP)
            .variant(IconButtonVariant::GhostMuted)
            .label("Stop command")
            .help("Stop")
            .on_press(move |s: &mut Comet| s.tell(ClientMessage::TasksStop { tab_id: tab.clone(), ids: vec![id.clone()] }))
            .build(k);
        crate::keyboard::returning(row())
            .key(format!("background-{}", task.id))
            .w_full()
            .gap(10.0)
            .items_center()
            .pl(8.0)
            .pr(4.0)
            .py(3.0)
            .help(task.label.clone())
            .child(icon(&ic::OUTLINE_CONSOLE, icons::SIZE).color(k.c.text_muted))
            .child(text(task.label.clone()).font(crate::theme::text(13.0)).color(k.c.text_base).truncate().grow(1.0).min_w(0.0))
            .child(text(format::duration((s.now_ms - task.started_at).max(0.0))).font(crate::theme::text(12.0)).color(k.c.text_faint))
            .child(stop)
    });
    let waiting = (!thread.busy && s.tab_can(tab, "background-wake")).then(|| text(format!("{} picks up again when one finishes.", s.agent_name(s.tab_agent(tab)))).font(crate::theme::text(12.0)).color(k.c.text_faint).wrap().px(8.0).pt(4.0).pb(4.0));
    Some(
        card(k, 6.0)
            .key("background-card")
            .role("region")
            .label("Background commands")
            .child(heading(format!("Background · {} running", thread.background.len()), k))
            .children(rows.collect::<Vec<_>>())
            .children(waiting),
    )
}

fn subagent_detail(s: &Comet, subagent: &Subagent, thread_agent: &str, k: &Kit) -> El {
    let Subagent { meta, items } = subagent;
    let runs_on = meta.agent.as_deref().map(|agent| [Some(s.agent_name(agent).to_owned()), meta.model.clone()].into_iter().flatten().collect::<Vec<_>>().join(" "));
    let facts: Vec<String> = [runs_on, meta.kind.clone(), Some(Status::of(meta).look(k).0.to_owned()), Some(subagents::elapsed(meta, s.now_ms)), (meta.tool_uses > 0).then(|| format::plural(meta.tool_uses as usize, "tool use"))].into_iter().flatten().collect();
    let header = col()
        .w_full()
        .px(16.0)
        .py(12.0)
        .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_muted)
        .child(row().gap(8.0).items_center().child(subagents::mark(meta, thread_agent, 16.0, k)).child(text(format::one_line(&meta.description)).font(crate::theme::medium(13.0)).color(k.c.text_base).truncate().help_when_truncated(meta.description.clone())))
        .child(text(facts.join(" · ")).font(crate::theme::text(12.0)).color(k.c.text_faint).mt(4.0))
        .children(meta.summary.clone().map(|summary| text(summary).font(crate::theme::text(13.0)).color(k.c.text_muted).wrap().mt(6.0)));
    let look = theme::look_key(k, s.account.color_theme(), 13.0);
    let steps = items.iter().map(|item| match item {
        ThreadItem::Tool { label, .. } | ThreadItem::Thinking { label, .. } => text(label.clone()).font(crate::theme::text(13.0)).color(k.c.text_muted).truncate().h(24.0),
        ThreadItem::Text { id, text: words, .. } => {
            let mut h = DefaultHasher::new();
            (words.as_str(), look).hash(&mut h);
            memo(format!("subagent-md-{}-{id}", meta.id), h.finish(), || crate::reply::document(words).style(theme::markdown(k, 13.0)).build(k).my(4.0))
        }
        _ => el(),
    });
    let empty = items.is_empty().then(|| text("No steps yet.").font(crate::theme::text(13.0)).color(k.c.text_faint));
    let body = col()
        .w_full()
        .px(16.0)
        .py(12.0)
        .shrink()
        .min_h(0.0)
        .scroll(ScrollSpec { stick_bottom: true })
        .children(meta.prompt.clone().map(|p| text(p).font(crate::theme::text(12.0)).color(k.c.text_faint).wrap().max_lines(3).mb(8.0)))
        .children(steps.collect::<Vec<_>>())
        .children(empty);
    col().key("subagent-detail").w(DETAIL_WIDTH).max_h(560.0).child(header).child(body)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_background_card_shows_only_while_commands_run() {
        let mut s = Comet::default();
        let k = theme::kit(true);
        let tab = serde_json::json!({ "type": "tabs", "active": "t", "tabs": [{ "id": "t", "title": "New session", "project": "/code/web", "terminals": [], "agent": "claude", "model": "default", "permissionMode": "auto" }] });
        s.receive(crate::core::Event::Message(serde_json::from_value(tab).unwrap())).unwrap();
        let tasks = |list: serde_json::Value| serde_json::from_value(serde_json::json!({ "type": "session.event", "tabId": "t", "event": { "kind": "background", "tasks": list } })).unwrap();
        s.receive(crate::core::Event::Message(tasks(serde_json::json!([{ "id": "b1", "label": "npm run dev", "startedAt": 0.0 }])))).unwrap();
        assert!(background_card(&s, "t", k).is_some());
        s.receive(crate::core::Event::Message(tasks(serde_json::json!([])))).unwrap();
        assert!(background_card(&s, "t", k).is_none());
    }

    #[test]
    fn the_background_card_promises_wake_only_for_agents_with_background_wake() {
        let texts_for = |features: &[&str]| {
            let mut s = Comet::default();
            s.status = crate::shell::CoreState::Ready;
            let agents = serde_json::json!({
                "type": "agents",
                "agents": [{ "id": "codex", "name": "Codex", "state": "ready", "features": features, "models": [] }],
            });
            let tab = serde_json::json!({ "type": "tabs", "active": "t", "tabs": [{ "id": "t", "title": "New", "project": "/code/web", "terminals": [], "agent": "codex", "model": "default", "permissionMode": "auto" }] });
            let bg = serde_json::json!({ "type": "session.event", "tabId": "t", "event": { "kind": "background", "tasks": [{ "id": "b1", "label": "npm run dev", "startedAt": 0.0 }] } });
            let mut rt = rune::Runtime::new(s, crate::shell::view, (1600.0, 820.0), rune::Env { system_dark: true, scale: 2.0 });
            for msg in [agents, tab, bg] {
                let parsed: crate::protocol::CoreMessage = serde_json::from_value(msg).unwrap();
                rt.update(move |s, tx| s.receive_in(crate::core::Event::Message(parsed), tx));
            }
            rt.frame(1.0);
            rt.elements().into_iter().filter_map(|e| e.text).collect::<Vec<_>>()
        };
        assert!(texts_for(&["background-wake"]).iter().any(|t| t == "Codex picks up again when one finishes."));
        assert!(!texts_for(&["stop-subagents"]).iter().any(|t| t.contains("picks up again")));
    }

    #[test]
    fn the_subagents_card_keeps_a_stopped_subagent_after_the_turn_ends() {
        let mut s = Comet::default();
        let k = theme::kit(true);
        let tab = serde_json::json!({ "type": "tabs", "active": "t", "tabs": [{ "id": "t", "title": "New session", "project": "/code/web", "terminals": [], "agent": "claude", "model": "default", "permissionMode": "auto" }] });
        s.receive(crate::core::Event::Message(serde_json::from_value(tab).unwrap())).unwrap();
        let stopped = serde_json::json!({ "type": "session.event", "tabId": "t", "event": { "kind": "subagent", "subagent": { "id": "a", "description": "Review the diff", "agent": "codex", "status": "stopped", "startedAt": 0.0, "endedAt": 1.0, "items": [] } } });
        s.receive(crate::core::Event::Message(serde_json::from_value(stopped).unwrap())).unwrap();
        assert!(!s.threads.get("t").unwrap().busy);
        let info = s.workspace.tabs.iter().find(|x| x.id == "t").unwrap().clone();
        assert!(subagents_card(&s, &info, k, &mut Vec::new()).is_some());
    }

    #[test]
    fn the_subagents_card_indents_the_tree_and_scrolls_past_nine_rows() {
        let mut s = Comet::default();
        s.status = crate::shell::CoreState::Ready;
        let mut rt = rune::Runtime::new(s, crate::shell::view, (1600.0, 820.0), rune::Env { system_dark: true, scale: 2.0 });
        let mut hear = |message: serde_json::Value| {
            let message: crate::protocol::CoreMessage = serde_json::from_value(message).unwrap();
            rt.update(move |s, tx| s.receive_in(crate::core::Event::Message(message), tx));
        };
        hear(serde_json::json!({ "type": "tabs", "active": "t", "tabs": [{ "id": "t", "title": "New", "project": "/code/web", "terminals": [], "agent": "claude", "model": "default", "permissionMode": "auto" }] }));
        for n in (0..12).rev() {
            let subagent = serde_json::json!({ "id": n.to_string(), "parentId": (n == 1).then_some("0"), "description": format!("Task {n}"), "status": "running", "asks": (n == 1).then_some("Which one?"), "startedAt": n, "items": [] });
            hear(serde_json::json!({ "type": "session.event", "tabId": "t", "event": { "kind": "subagent", "subagent": subagent } }));
        }
        rt.frame(1.0);
        let rect = |key: &str| rt.presented(key).unwrap().0;
        assert_eq!(rect("subagent-1")[0] - rect("subagent-0")[0], 16.0);
        assert_eq!(rect("subagent-2")[0], rect("subagent-0")[0]);
        assert!(rect("subagent-0")[1] < rect("subagent-1")[1] && rect("subagent-1")[1] < rect("subagent-2")[1], "the first started comes first");
        assert_eq!(rect("subagents-list")[3], 301.5);
        let texts: Vec<String> = rt.elements().into_iter().filter_map(|e| e.text).collect();
        assert!(texts.iter().any(|t| t == "Subagents · 1 needs you · 11 running") && texts.iter().any(|t| t == "Needs you"), "{texts:?}");
    }

    #[test]
    fn the_lane_centres_and_moves_aside_for_the_rail() {
        assert_eq!(Lane::for_session(800.0, 720.0), Lane { left: 40.0, width: 720.0 });
        assert_eq!(Lane::for_session(600.0, 720.0), Lane { left: 16.0, width: 568.0 });
        assert_eq!(Lane::for_session(1000.0, 720.0), Lane { left: 16.0, width: 696.0 });
        assert_eq!(Lane::for_session(1600.0, 720.0), Lane { left: 440.0, width: 720.0 });
    }

    #[test]
    fn the_space_card_never_takes_changes_git_could_not_count_for_none() {
        let words = |changes: serde_json::Value| {
            let mut space = serde_json::json!({ "root": "/code/web", "branch": "main" });
            if !changes.is_null() {
                space["changes"] = changes;
            }
            let space: Space = serde_json::from_value(space).unwrap();
            changes_words(space.changes.as_ref())
        };
        assert_eq!(words(serde_json::json!({ "files": 0 })), "None");
        assert_eq!(words(serde_json::json!({ "files": 2 })), "2 files");
        assert_eq!(words(serde_json::Value::Null), "Could not count");
    }
}
