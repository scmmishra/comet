use crate::format;
use crate::protocol::{ChangedFile, ClientMessage, FORK_SUBAGENT, Subagent, SubagentMeta, TabInfo, ThreadItem};
use crate::shell::Comet;
use crate::subagents::{self, Status};
use crate::theme;
use crate::thread_find::Marks;
use crate::thread_view::{BUBBLE_SHARE, bubble, error_view, notice_view, self_started_view, steer_mark, step_view};
use rune::{Color, El, ScrollSpec, Tx, col, el, icon, memo, row, text};
use rune_kit::{ButtonVariant, Kit, Link, LinkVariant, Placement, popover};
use rune_theme_opencode::icons as ic;
use std::collections::HashSet;

const WIDTH: f32 = 460.0;
const PADDING: f32 = 16.0;
const TEXT: f32 = 13.0;
const TASK_LINES: usize = 3;

#[derive(Clone, Copy, PartialEq)]
pub enum From {
    Card,
    Menu,
}

/// The subagent whose detail is open.
pub struct Detail {
    tab: String,
    id: String,
    from: From,
    whole_task: bool,
    open_steps: HashSet<String>,
    /// The request for an earlier task's prompt and steps, and its answer.
    asked: Option<String>,
    loaded: Option<Subagent>,
}

impl Detail {
    pub fn shows(&self, id: &str) -> bool {
        self.id == id
    }
}

impl Comet {
    pub fn open_subagent(&mut self, tab: &str, id: &str, from: From) {
        self.detail = Some(Detail { tab: tab.to_owned(), id: id.to_owned(), from, whole_task: false, open_steps: HashSet::new(), asked: None, loaded: None });
        self.cards.close_chip();
        self.sync_subagent();
    }

    /// Asks once for the prompt and the steps of an earlier task, which its record leaves out. A task may join the record while its detail is open.
    pub fn sync_subagent(&mut self) {
        let Some(detail) = &mut self.detail else { return };
        let Some(thread) = self.threads.get(&detail.tab) else { return };
        if thread.subagents.iter().any(|x| x.meta.id == detail.id) {
            (detail.asked, detail.loaded) = (None, None);
        } else if detail.asked.is_none() && thread.earlier_subagents.iter().any(|x| x.id == detail.id) {
            let (tab_id, id) = (detail.tab.clone(), detail.id.clone());
            let req_id = Some(self.next_req_id());
            self.detail.as_mut().expect("the detail is open").asked = req_id.clone();
            self.tell(ClientMessage::SubagentLoad { tab_id, id, req_id });
        }
    }

    pub fn subagent_loaded(&mut self, subagent: Subagent, req_id: Option<String>) -> bool {
        let Some(detail) = self.detail.as_mut().filter(|x| x.asked.is_some() && x.asked == req_id) else { return false };
        detail.loaded = Some(subagent);
        true
    }

    pub fn fail_subagent_load(&mut self, req_id: &str) {
        self.detail.take_if(|x| x.asked.as_deref() == Some(req_id));
    }

    pub fn forget_subagent_load(&mut self) {
        if let Some(detail) = &mut self.detail {
            detail.asked = None;
        }
    }

    // An agent's own subagent has no thread to copy.
    fn can_continue_subagent(&self, subagent: &SubagentMeta) -> bool {
        subagent.status != "running" && self.core_has(FORK_SUBAGENT) && subagent.agent.as_deref().is_some_and(|agent| self.account.can(agent, "fork"))
    }

    fn can_stop_subagent(&self, tab: &str, subagent: &SubagentMeta) -> bool {
        subagent.status == "running" && (subagent.agent.is_some() || self.tab_can(tab, "stop-subagents"))
    }
}

/// Beside its row while the card holds one, else under the lineage button.
pub fn popover(s: &Comet, tab: &TabInfo, rail: bool, k: &Kit, layer: &mut Vec<El>) {
    let Some(detail) = s.detail.as_ref().filter(|x| x.tab == tab.id) else { return };
    let Some(content) = content(s, tab, detail, k) else { return };
    let surface = popover::raised(k, content, 12.0).fill(k.c.layer_01).modal(true, |s: &mut Comet| s.detail = None);
    let beside_row = rail && detail.from == From::Card && s.threads.get(&tab.id).is_some_and(|x| x.subagents.iter().any(|x| x.meta.id == detail.id));
    layer.push(if beside_row { popover::anchored(k, surface, &format!("subagent-{}", detail.id), Placement::LeftStart, 12.0) } else { popover::anchored(k, surface, "lineage", Placement::BottomEnd, 4.0) });
}

fn content(s: &Comet, tab: &TabInfo, detail: &Detail, k: &Kit) -> Option<El> {
    let thread = s.threads.get(&tab.id)?;
    let list: Vec<&SubagentMeta> = subagents::this_turn(thread).into_iter().chain(&thread.earlier_subagents).collect();
    let meta = *list.iter().find(|x| x.id == detail.id)?;
    let whole = thread.subagents.iter().chain(&detail.loaded).find(|x| x.meta.id == detail.id);
    let parent = |x: &SubagentMeta| list.iter().copied().find(|above| Some(&above.id) == x.parent_id.as_ref());
    let mut path: Vec<&SubagentMeta> = std::iter::successors(parent(meta), |x| parent(x)).collect();
    path.reverse();

    let header = col()
        .w_full()
        .px(PADDING)
        .py(12.0)
        .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_base)
        .child(crumbs(detail, &path, k))
        .child(title(s, tab, meta, k))
        .child(facts(s, tab, detail, meta, path.last().copied(), k));
    let body = col()
        .key(format!("subagent-detail-{}", meta.id))
        .w_full()
        .px(PADDING)
        .pb(14.0)
        .shrink()
        .min_h(0.0)
        .scroll(ScrollSpec { stick_bottom: true })
        .children(whole.and_then(|x| x.meta.prompt.as_deref()).map(|prompt| task(prompt, detail.whole_task, k)))
        .children(inside(s, tab, detail, &list, k))
        .child(activity(s, detail, meta, whole, k));
    Some(col().key("subagent-detail").w(WIDTH).max_h(560.0).child(header).child(body))
}

fn small(words: impl Into<String>, ink: Color) -> El {
    text(words.into()).font(theme::text(12.0)).color(ink)
}

fn section(words: impl Into<String>, k: &Kit) -> El {
    small(words, k.c.text_faint).mt(12.0).mb(4.0)
}

fn link(detail: &Detail, to: &SubagentMeta, key: &str, k: &Kit) -> El {
    let (tab, id, from) = (detail.tab.clone(), to.id.clone(), detail.from);
    Link::new(format::one_line(&to.description)).variant(LinkVariant::Muted).font(theme::text(12.0)).truncate().on_press(move |s: &mut Comet| s.open_subagent(&tab, &id, from)).build(k).key(format!("{key}-{}", to.id))
}

fn crumbs(detail: &Detail, path: &[&SubagentMeta], k: &Kit) -> El {
    let shown = if path.len() > 2 { &path[path.len() - 1..] } else { path };
    let folded = (path.len() > 2).then(|| small("…", k.c.text_faint).help(path[..path.len() - 1].iter().map(|x| format::one_line(&x.description)).collect::<Vec<_>>().join(" › ")));
    let steps = folded.into_iter().chain(shown.iter().map(|x| link(detail, x, "detail-path", k)));
    row().w_full().gap(5.0).items_center().mb(6.0).child(small("This thread", k.c.text_faint)).children(steps.flat_map(|step| [icon(&ic::CHEVRON_RIGHT, 12.0).color(k.c.text_faint), step]).collect::<Vec<_>>())
}

fn title(s: &Comet, tab: &TabInfo, meta: &SubagentMeta, k: &Kit) -> El {
    let stop = s.can_stop_subagent(&tab.id, meta).then(|| {
        let (tab_id, id) = (tab.id.clone(), meta.id.clone());
        theme::small_button("Stop").variant(ButtonVariant::Outline).icon(&ic::STOP).on_press(move |s: &mut Comet| s.tell(ClientMessage::TasksStop { tab_id: tab_id.clone(), ids: vec![id.clone()] })).build(k).key("detail-stop")
    });
    let go_on = s.can_continue_subagent(meta).then(|| {
        let (tab_id, id) = (tab.id.clone(), meta.id.clone());
        let fork = move |s: &mut Comet| {
            s.detail = None;
            s.tell(ClientMessage::ThreadFork { tab_id: tab_id.clone(), message_id: None, subagent_id: Some(id.clone()) });
        };
        theme::small_button("Continue in a new tab").variant(ButtonVariant::Outline).on_press(fork).build(k).key("detail-continue")
    });
    let words = text(format::one_line(&meta.description)).font(theme::medium(13.0)).color(k.c.text_base).wrap_anywhere().max_lines(3).grow(1.0).shrink().min_w(0.0);
    row().w_full().gap(8.0).items_start().child(subagents::mark(meta, &tab.agent, 16.0, k).mt(1.75)).child(words).children(stop).children(go_on)
}

fn facts(s: &Comet, tab: &TabInfo, detail: &Detail, meta: &SubagentMeta, parent: Option<&SubagentMeta>, k: &Kit) -> El {
    let value = |words: String| small(words, k.c.text_muted).truncate();
    let cut = |whole: &str, shown: String| small(shown, k.c.text_muted).truncate_middle().help_when_truncated(whole);
    let agent = match &meta.agent {
        Some(agent) => [Some(s.agent_name(agent).to_owned()), meta.model.clone(), meta.effort.as_deref().map(|x| format!("{} effort", crate::models::effort_label(x)))],
        None => [Some(format!("{}'s own subagent", s.agent_name(&tab.agent))), meta.kind.clone(), None],
    };
    let facts = [
        Some(("Agent", value(agent.into_iter().flatten().collect::<Vec<_>>().join(" · ")))),
        meta.role.as_deref().map(|role| ("Role", value(crate::agents::capitalized(role)))),
        Some(("Started by", parent.map_or_else(|| value("This thread".into()), |x| link(detail, x, "detail-parent", k)))),
        Some(("Status", state(meta, s.now_ms, k))),
        meta.dir.as_deref().map(|dir| ("Worktree", cut(dir, s.short_path(dir)))),
        meta.branch.as_deref().map(|branch| ("Branch", cut(branch, branch.to_owned()))),
    ];
    let line = |(name, value): (&str, El)| row().w_full().gap(16.0).child(small(name, k.c.text_faint).w(60.0)).child(value.min_w(0.0).shrink());
    col().w_full().gap(3.0).mt(10.0).children(facts.into_iter().flatten().map(line).collect::<Vec<_>>())
}

fn state(meta: &SubagentMeta, now: f64, k: &Kit) -> El {
    let status = Status::of(meta);
    let time = subagents::elapsed(meta, now);
    let uses = (meta.tool_uses > 0).then(|| format::plural(meta.tool_uses as usize, "tool use"));
    let muted = |words: String| small(words, k.c.text_muted);
    if status == Status::NeedsYou {
        let rest = [time, uses].into_iter().flatten().map(|x| format!(" · {x}")).collect();
        return row().child(small("Waiting for your answer", status.look(k).1)).child(muted(rest));
    }
    let after = match status {
        Status::Running => "for",
        Status::Done => "in",
        _ => "after",
    };
    let word = status.look(k).0;
    let said = time.map_or_else(|| word.to_owned(), |time| format!("{word} {after} {time}"));
    muted([Some(said), uses].into_iter().flatten().collect::<Vec<_>>().join(" · "))
}

fn task(prompt: &str, whole: bool, k: &Kit) -> El {
    let words = text(prompt.to_owned()).font(theme::text(13.0)).color(k.c.text_muted).wrap_anywhere();
    let toggle = move |s: &mut Comet| if let Some(detail) = &mut s.detail { detail.whole_task = !whole };
    col().w_full().child(section("Task", k)).child(crate::ui::folded(words, TASK_LINES, whole, "detail-more", toggle, k))
}

fn inside(s: &Comet, tab: &TabInfo, detail: &Detail, list: &[&SubagentMeta], k: &Kit) -> Option<El> {
    let nodes = subagents::tree(list.iter().copied(), Some(&detail.id));
    let rows = nodes.iter().map(|node| {
        let (tab_id, id, from) = (detail.tab.clone(), node.subagent.id.clone(), detail.from);
        let row = subagents::row(node.subagent, &tab.agent, s.now_ms, k).key(format!("detail-subagent-{id}")).hover(k.c.hover).on_press(move |s: &mut Comet| s.open_subagent(&tab_id, &id, from));
        subagents::indented(row, node.level, k)
    });
    (!nodes.is_empty()).then(|| col().w_full().child(section(subagents::heading("Subagents", &nodes), k)).child(col().ml(-8.0).mr(-8.0).children(rows.collect::<Vec<_>>())))
}

fn activity(s: &Comet, detail: &Detail, meta: &SubagentMeta, whole: Option<&Subagent>, k: &Kit) -> El {
    let faint = |words: &str| text(words.to_owned()).font(theme::text(13.0)).color(k.c.text_faint);
    let list = col().w_full().child(section("Activity", k));
    let Some(Subagent { items, .. }) = whole else { return list.child(faint("Loading the steps…")) };
    let mut steps: Vec<El> = items.iter().filter_map(|item| step(s, detail, item, k)).collect();
    let told = items.iter().any(|item| matches!(item, ThreadItem::Text { .. } | ThreadItem::Error { .. }));
    let status = Status::of(meta);
    steps.extend(match (status, &meta.asks, &meta.summary) {
        (_, Some(asks), _) => Some(live(format!("Asks: {asks}"), status.look(k).1, k)),
        (Status::Running, _, Some(summary)) => Some(live(summary.clone(), status.look(k).1, k)),
        // Its last words, or its error, already say how it ended.
        (_, _, Some(summary)) if !told => Some(ended(summary, if status == Status::Failed { k.c.danger.fg } else { k.c.text_base })),
        _ => None,
    });
    if steps.is_empty() {
        steps.push(faint("No steps yet."));
    }
    let files: Vec<&ChangedFile> = items.iter().filter_map(|item| if let ThreadItem::Changes { files, .. } = item { Some(files) } else { None }).flatten().collect();
    list.children(steps).children((!files.is_empty()).then(|| col().w_full().child(section("Changes", k)).children(files.into_iter().map(|x| changed(x, k)).collect::<Vec<_>>())))
}

fn step(s: &Comet, detail: &Detail, item: &ThreadItem, k: &Kit) -> Option<El> {
    let key = format!("subagent-step-{}-{}", detail.id, item.id());
    match item {
        ThreadItem::Tool { id, .. } | ThreadItem::Thinking { id, .. } => {
            let (step, row) = (id.clone(), key.clone());
            let toggle = move |s: &mut Comet, tx: &mut Tx| {
                let Some(Detail { open_steps, .. }) = &mut s.detail else { return };
                if !open_steps.remove(&step) {
                    open_steps.insert(step.clone());
                }
                // The steps stick to their end, so without this the one that opens would jump up.
                tx.keep_on_screen(row.clone());
            };
            let open = detail.open_steps.contains(id);
            let look = theme::look_key(k, s.account.color_theme(), TEXT);
            Some(match item {
                // The detail redraws every second while a subagent runs, and a large edit is slow to lay out.
                ThreadItem::Tool { kind, label, file, edits: Some(edits), result, .. } if open => {
                    memo(key, (kind, label, file, edits, result, look), || step_view(k, item, &Marks::default(), open, toggle))
                }
                _ => step_view(k, item, &Marks::default(), open, toggle).key(key),
            })
        }
        ThreadItem::Text { text: words, .. } => {
            Some(memo(key, (words, theme::look_key(k, s.account.color_theme(), TEXT)), || crate::reply::document(words).style(theme::markdown(k, TEXT)).build(k).my(4.0)))
        }
        ThreadItem::Error { message, .. } => Some(error_view(k, TEXT, message, &Marks::default()).key(key).my(4.0)),
        ThreadItem::User { text: words, self_started: true, .. } => Some(self_started_view(k, words, &Marks::default()).key(key).my(4.0)),
        ThreadItem::User { text: words, task: true, .. } => Some(notice_view(k, words, false, &Marks::default()).key(key).my(4.0)),
        // Only the thread itself can be rewound or forked at a message, so one to a task offers neither.
        ThreadItem::User { text: words, steered, waiting, .. } => {
            let bubble = bubble(k, TEXT, (WIDTH - 2.0 * PADDING) * BUBBLE_SHARE, words, &Marks::default());
            Some(col().key(key).w_full().items_end().gap(4.0).my(8.0).children(steered.then(|| steer_mark(k, *waiting))).child(bubble))
        }
        ThreadItem::Notice { text: words, warning, .. } => Some(notice_view(k, words, *warning, &Marks::default()).key(key).my(4.0)),
        _ => None,
    }
}

fn live(words: String, dot: Color, k: &Kit) -> El {
    row().w_full().gap(8.0).items_start().py(3.0).child(el().size(7.0, 7.0).radius(3.5).fill(dot).mt(6.0).ml(3.5).mr(3.5)).child(ended(&words, k.c.text_base).shrink().min_w(0.0))
}

fn ended(words: &str, ink: Color) -> El {
    text(words.to_owned()).font(theme::text(13.0)).color(ink).wrap_anywhere()
}

fn changed(file: &ChangedFile, k: &Kit) -> El {
    let path = text(file.path.clone()).font(theme::mono(12.0)).color(k.c.text_muted).truncate_middle().help_when_truncated(file.path.clone()).grow(1.0);
    row().w_full().h(24.0).gap(8.0).items_center().child(path).child(crate::ui::diff_changes(k, file.additions, file.deletions))
}

#[cfg(test)]
mod tests {
    use crate::core::Event;
    use crate::keyboard::tests::settle;
    use crate::shell::{Comet, CoreState, view};
    use rune::{Env, Runtime};
    use serde_json::{Value, json};

    fn hear(rt: &mut Runtime<Comet>, message: Value) {
        let message: crate::protocol::CoreMessage = serde_json::from_value(message).unwrap();
        rt.update(move |s, tx| s.receive_in(Event::Message(message), tx));
        rt.frame(1.0);
    }

    fn event(rt: &mut Runtime<Comet>, event: Value) {
        hear(rt, json!({ "type": "session.event", "tabId": "a", "event": event }));
    }

    fn subagent(id: &str, fields: Value) -> Value {
        let mut all = json!({ "id": id, "description": format!("Task {id}"), "agent": "codex", "status": "completed", "startedAt": 0.0, "endedAt": 9_000.0, "items": [] });
        all.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
        all
    }

    fn window(this_turn: &[Value], earlier: &[Value]) -> Runtime<Comet> {
        let mut s = Comet::default();
        s.status = CoreState::Ready;
        let mut rt = Runtime::new(s, view, (1280.0, 820.0), Env { system_dark: true, scale: 2.0 });
        hear(&mut rt, json!({ "type": "tabs", "active": "a", "tabs": [{ "id": "a", "title": "New", "project": "/code/web", "terminals": [], "agent": "claude", "model": "default", "permissionMode": "auto" }] }));
        for x in this_turn {
            event(&mut rt, json!({ "kind": "subagent", "subagent": x }));
        }
        event(&mut rt, json!({ "kind": "subagents.earlier", "subagents": earlier }));
        rt
    }

    /// The window with the detail of `id` open from its row, and what the detail says.
    fn opened(id: &str, fields: Value) -> (Runtime<Comet>, Vec<String>) {
        let mut rt = window(&[subagent(id, fields)], &[]);
        press(&mut rt, &format!("subagent-{id}"));
        let said = said(&rt);
        (rt, said)
    }

    fn said(rt: &Runtime<Comet>) -> Vec<String> {
        let Some(([x, y, w, h], ..)) = rt.presented("subagent-detail") else { return Vec::new() };
        let inside = |r: [f32; 4]| r[0] >= x && r[1] >= y && r[0] < x + w && r[1] < y + h;
        rt.elements().into_iter().filter(|e| inside(e.rect)).filter_map(|e| e.text).collect::<std::collections::VecDeque<_>>().into()
    }

    fn press(rt: &mut Runtime<Comet>, key: &str) {
        let (x, y) = rt.find(key).unwrap_or_else(|| panic!("{key} shows"));
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(1.0);
        rt.frame(1.0);
    }

    fn has(said: &[String], words: &str) -> bool {
        said.iter().any(|x| x == words)
    }

    fn loads(rt: &Runtime<Comet>) -> Vec<Value> {
        rt.state.sent().into_iter().filter(|x| x["type"] == "subagent.load").collect()
    }

    #[test]
    fn a_long_edit_of_a_subagent_scrolls_to_its_last_line() {
        let after = (0..3000).map(|i| format!("line {i}")).collect::<Vec<_>>().join("\n");
        let edit = json!({ "type": "tool", "id": "e", "name": "Edit", "summary": "a.rs", "label": "Edited a.rs", "kind": "edit", "file": "a.rs", "edits": [{ "before": "", "after": after }] });
        let (mut rt, _) = opened("t", json!({ "items": [edit] }));
        press(&mut rt, "step-head");
        assert!(has(&said(&rt), "line 0") && !has(&said(&rt), "line 2999"));
        let [x, y, _, h] = rt.elements().into_iter().find(|e| e.text.as_deref() == Some("line 1")).unwrap().rect;
        rt.pointer_move(x + 5.0, y + h / 2.0);
        rt.wheel(x + 5.0, y + h / 2.0, -h * 3000.0);
        for _ in 0..30 {
            rt.frame(1.0 / 60.0);
        }
        assert!(has(&said(&rt), "line 2999"));
    }

    #[test]
    fn a_deep_task_names_its_parent_and_a_link_or_a_row_shows_another_in_its_place() {
        let chain = [("t0", None), ("t1", Some("t0")), ("t2", Some("t1")), ("t3", Some("t2"))].map(|(id, parent)| subagent(id, json!({ "parentId": parent })));
        let mut rt = window(&chain, &[]);
        press(&mut rt, "subagent-t3");
        let expanded = |key: &str| rt.elements().into_iter().find(|e| e.key.as_deref() == Some(key)).unwrap().expanded;
        assert_eq!((expanded("subagent-t3"), expanded("subagent-t2")), (Some(true), Some(false)));
        assert!(has(&said(&rt), "…") && !has(&said(&rt), "Task t0") && !has(&said(&rt), "Subagents"), "{:?}", said(&rt));
        press(&mut rt, "detail-parent-t2");
        assert!(!has(&said(&rt), "…") && has(&said(&rt), "Task t0") && has(&said(&rt), "Subagents"), "{:?}", said(&rt));
        press(&mut rt, "detail-path-t0");
        assert_eq!(said(&rt).iter().filter(|x| *x == "This thread").count(), 2, "the path and who started it");
        press(&mut rt, "detail-subagent-t1");
        assert!(rt.find("detail-parent-t0").is_some());
        press(&mut rt, "subagent-t1");
        assert!(rt.find("subagent-detail").is_none());
    }

    #[test]
    fn the_facts_leave_out_what_the_core_does_not_say() {
        let (_, said) = opened("a", json!({ "agent": "gemini-cli" }));
        assert!(has(&said, "gemini-cli") && has(&said, "Done in 9 s") && has(&said, "No steps yet."), "{said:?}");
        for gone in ["Role", "Worktree", "Branch", "Task", "Subagents", "Changes"] {
            assert!(!has(&said, gone), "{gone} in {said:?}");
        }
        let (_, said) = opened("a", json!({ "agent": null, "type": "Explore" }));
        assert!(has(&said, "Claude Code's own subagent · Explore"), "{said:?}");
        let (_, said) = opened("a", json!({ "model": "GPT-6-Sol", "effort": "medium", "role": "review", "dir": "/w/safari", "branch": "safari", "prompt": "Do it." }));
        for words in ["Codex · GPT-6-Sol · Medium effort", "Review", "/w/safari", "safari", "Do it."] {
            assert!(has(&said, words), "{words} in {said:?}");
        }
    }

    #[test]
    fn the_status_says_how_long_only_when_it_is_known() {
        for (fields, words) in [
            (json!({ "status": "completed", "toolUses": 1284 }), "Done in 9 s · 1,284 tool uses"),
            (json!({ "status": "failed" }), "Failed after 9 s"),
            (json!({ "status": "stopped" }), "Stopped after 9 s"),
            (json!({ "status": "stopped", "endedAt": null }), "Stopped"),
            (json!({ "status": "running", "endedAt": null, "startedAt": 4e15 }), "Running for 0 s"),
            (json!({ "status": "running", "endedAt": null, "startedAt": 4e15, "asks": "Bash" }), "Waiting for your answer"),
        ] {
            let (_, said) = opened("a", fields);
            assert!(has(&said, words), "{words} in {said:?}");
        }
    }

    #[test]
    fn the_activity_ends_with_what_the_subagent_does_or_how_it_ended() {
        let words = json!({ "type": "text", "id": "1", "text": "All pass.", "done": true });
        let error = json!({ "type": "error", "id": "1", "message": "529 Overloaded" });
        for (fields, shown, gone) in [
            (json!({ "status": "running", "asks": "Which one?", "summary": "Reading" }), "Asks: Which one?", "Reading"),
            (json!({ "status": "running", "summary": "Reading" }), "Reading", "No steps yet."),
            (json!({ "status": "failed", "summary": "It broke" }), "It broke", "No steps yet."),
            (json!({ "status": "failed", "summary": "It broke", "items": [error] }), "529 Overloaded", "It broke"),
            (json!({ "summary": "All pa…", "items": [words] }), "All pass.", "All pa…"),
        ] {
            let (_, said) = opened("a", fields);
            assert!(has(&said, shown) && !has(&said, gone), "{shown} and not {gone} in {said:?}");
        }
        let (_, said) = opened("a", json!({ "items": [{ "type": "changes", "id": "1", "files": [{ "path": "src/login.ts", "status": "modified", "additions": 1200, "deletions": 3 }] }] }));
        assert!(has(&said, "Changes") && has(&said, "src/login.ts") && has(&said, "+1,200"), "{said:?}");
    }

    fn press_words(rt: &mut Runtime<Comet>, words: &str) {
        let [x, y, w, h] = rt.elements().into_iter().find(|e| e.text.as_deref() == Some(words)).unwrap_or_else(|| panic!("{words} shows")).rect;
        rt.pointer_down(x + w / 2.0, y + h / 2.0);
        rt.pointer_up(x + w / 2.0, y + h / 2.0);
        settle(rt);
    }

    fn command(id: &str, label: &str, output: &str, failed: bool) -> Value {
        json!({ "type": "tool", "id": id, "name": "Bash", "summary": format!("run {id}"), "label": label, "kind": "command", "result": { "output": output, "isError": failed } })
    }

    #[test]
    fn each_step_opens_on_its_own_as_it_does_in_a_thread() {
        let (mut rt, first) = opened("a", json!({ "items": [
            command("1", "Ran the tests", "812 pass", false),
            command("2", "Failed the build", "no such crate", true),
            { "type": "tool", "id": "3", "name": "Edit", "summary": "src/login.ts", "label": "Edited login.ts", "kind": "edit", "file": "src/login.ts", "edits": [{ "before": "a\nkept", "after": "b\nkept" }], "result": { "output": "ok", "isError": false } },
            { "type": "thinking", "id": "4", "label": "Weighing two ways", "text": "Weighing two ways. The second one is smaller.", "kind": "thought" },
            { "type": "thinking", "id": "5", "label": "Thinking", "kind": "thought" },
            { "type": "notice", "id": "6", "text": "The context was compacted.", "warning": false },
        ] }));
        assert!(has(&first, "The context was compacted.") && !has(&first, "812 pass"), "{first:?}");
        let button = |rt: &Runtime<Comet>, label: &str| {
            let all = rt.elements();
            let words = all.iter().find(|e| e.text.as_deref() == Some(label)).unwrap();
            all.iter().find(|e| e.role == "button" && words.path.starts_with(&format!("{}/", e.path))).and_then(|e| e.expanded)
        };
        assert_eq!(button(&rt, "Thinking"), None, "a thought with no text has nothing to open");
        for (label, inside) in [
            ("Ran the tests", vec!["$ run 1", "812 pass"]),
            ("Failed the build", vec!["$ run 2", "no such crate"]),
            ("Edited login.ts", vec!["src/login.ts", "a", "b", "kept"]),
            ("Weighing two ways", vec!["Weighing two ways. The second one is smaller."]),
        ] {
            assert_eq!(button(&rt, label), Some(false), "{label}");
            press_words(&mut rt, label);
            assert_eq!(button(&rt, label), Some(true), "{label}");
            for words in &inside {
                assert!(has(&said(&rt), words), "{words} in {:?}", said(&rt));
            }
            press_words(&mut rt, label);
            assert!(!has(&said(&rt), inside[0]), "{label} closes again");
        }
    }

    #[test]
    fn a_follow_up_a_report_and_a_turn_of_its_own_show_among_the_steps_with_nothing_to_rewind() {
        let (rt, said) = opened("a", json!({ "status": "running", "endedAt": null, "prompt": "Count them.", "items": [
            { "type": "text", "id": "x", "text": "Two.", "done": true },
            { "type": "user", "id": "u2", "text": "Skip the tests.", "steered": true },
            { "type": "user", "id": "u3", "text": "Comet: The Codex subagent “Look” finished.", "task": true },
            { "type": "user", "id": "u4", "text": "A command\nended", "selfStarted": true },
        ] }));
        for words in ["Two.", "Skip the tests.", "Steered", "Comet: The Codex subagent “Look” finished.", "A command ended"] {
            assert!(has(&said, words), "{words} in {said:?}");
        }
        let left = |words: &str| rt.elements().into_iter().find(|e| e.text.as_deref() == Some(words)).unwrap().rect[0];
        assert!(left("Skip the tests.") > left("Two."), "a message sits at the end of the line, as in a thread");
        assert!(rt.elements().iter().all(|e| e.label.as_deref().is_none_or(|l| !l.contains("Rewind") && !l.contains("Fork"))));
    }

    #[test]
    fn a_step_that_opens_at_the_end_stays_where_it_is() {
        let steps: Vec<Value> = (0..40).map(|i| command(&i.to_string(), &format!("Step {i}"), &"out\n".repeat(30), false)).collect();
        let (mut rt, _) = opened("a", json!({ "items": steps }));
        let at = |rt: &Runtime<Comet>| rt.elements().into_iter().find(|e| e.text.as_deref() == Some("Step 38")).map(|e| e.rect[1]);
        let before = at(&rt).expect("the last steps show");
        for open in [true, false] {
            press_words(&mut rt, "Step 38");
            assert_eq!(has(&said(&rt), "$ run 38"), open);
            assert!((at(&rt).unwrap() - before).abs() < 1.0, "it was at {before} and is at {:?}", at(&rt));
        }
    }

    #[test]
    fn a_long_task_opens_in_full_and_folds_again() {
        let (rt, _) = opened("a", json!({ "prompt": "One\nTwo\nThree" }));
        let width = |rt: &Runtime<Comet>| rt.elements().into_iter().find(|e| e.key.as_deref() == Some("detail-more")).map(|e| e.rect[2]);
        assert_eq!(width(&rt), Some(0.0), "three lines fit");
        let (mut rt, said_first) = opened("a", json!({ "prompt": "One\nTwo\nThree\nFour" }));
        assert!(has(&said_first, "Show all") && width(&rt) > Some(0.0));
        press(&mut rt, "detail-more");
        assert!(has(&said(&rt), "Show less"));
        press(&mut rt, "detail-more");
        assert!(has(&said(&rt), "Show all"));
    }

    #[test]
    fn stop_shows_only_for_a_running_subagent_that_can_be_stopped() {
        for (status, agent, features, stops) in [("running", Some("codex"), json!([]), true), ("running", None, json!(["stop-subagents"]), true), ("running", None, json!([]), false), ("completed", Some("codex"), json!([]), false)] {
            let mut rt = window(&[subagent("s", json!({ "status": status, "agent": agent }))], &[]);
            hear(&mut rt, json!({ "type": "agents", "agents": [{ "id": "claude", "name": "Claude Code", "state": "ready", "features": features, "models": [] }] }));
            press(&mut rt, "subagent-s");
            assert_eq!(rt.find("detail-stop").is_some(), stops, "{status}, {agent:?}, {features}");
            if stops {
                press(&mut rt, "detail-stop");
                assert!(rt.state.sent().iter().any(|x| x["type"] == "tasks.stop" && x["tabId"] == "a" && x["ids"] == json!(["s"])));
            }
        }
    }

    #[test]
    fn a_task_that_does_not_run_goes_on_in_a_new_tab_if_its_agent_can_fork() {
        let agents = json!({ "type": "agents", "agents": [
            { "id": "claude", "name": "Claude Code", "state": "ready", "models": [], "features": [] },
            { "id": "codex", "name": "Codex", "state": "ready", "models": [], "features": ["fork"] },
        ] });
        let offered = |fields: Value, core: crate::protocol::CoreInfo| {
            let mut rt = window(&[subagent("a", fields)], &[]);
            rt.update(|s, tx| s.receive_in(Event::Ready(core), tx));
            hear(&mut rt, agents.clone());
            press(&mut rt, "subagent-a");
            let shows = rt.find("detail-continue").is_some();
            (rt, shows)
        };
        let now = crate::shell::local_core;
        assert!(!offered(json!({ "status": "running" }), now()).1, "it still works");
        assert!(!offered(json!({ "agent": "claude" }), now()).1, "its agent cannot fork");
        assert!(!offered(json!({ "agent": null }), now()).1, "an agent's own subagent has no thread");
        assert!(!offered(json!({}), crate::protocol::CoreInfo { features: vec![], ..now() }).1, "an older core would fork the thread");
        let (mut rt, shows) = offered(json!({ "status": "failed" }), now());
        assert!(shows);
        press(&mut rt, "detail-continue");
        assert!(rt.state.detail.is_none());
        let sent = rt.state.sent().into_iter().find(|m| m["type"] == "thread.fork");
        assert_eq!(sent, Some(json!({ "type": "thread.fork", "tabId": "a", "subagentId": "a" })));
    }

    #[test]
    fn an_earlier_task_loads_its_steps_once_when_its_detail_opens_from_the_menu() {
        let mut rt = window(&[], &[subagent("e", json!({}))]);
        press(&mut rt, "lineage");
        press(&mut rt, "lineage-subagent-e");
        assert!(rt.find("lineage-menu").is_none(), "the menu makes way");
        assert!(has(&said(&rt), "Loading the steps…") && has(&said(&rt), "Done in 9 s"), "{:?}", said(&rt));
        event(&mut rt, json!({ "kind": "status", "busy": false }));
        let [load] = &loads(&rt)[..] else { panic!("one load") };
        assert_eq!((&load["tabId"], &load["id"]), (&json!("a"), &json!("e")));
        let whole = subagent("e", json!({ "prompt": "Do it.", "items": [{ "type": "text", "id": "1", "text": "All pass.", "done": true }] }));
        hear(&mut rt, json!({ "type": "subagent.loaded", "tabId": "a", "subagent": whole, "reqId": "stale" }));
        assert!(has(&said(&rt), "Loading the steps…"));
        hear(&mut rt, json!({ "type": "subagent.loaded", "tabId": "a", "subagent": whole, "reqId": load["reqId"] }));
        assert!(has(&said(&rt), "Do it.") && has(&said(&rt), "All pass.") && !has(&said(&rt), "Loading the steps…"), "{:?}", said(&rt));
    }

    #[test]
    fn a_task_the_core_cannot_find_closes_its_detail() {
        let mut rt = window(&[], &[subagent("e", json!({}))]);
        rt.update(|s, _| s.open_subagent("a", "e", super::From::Menu));
        hear(&mut rt, json!({ "type": "error", "message": "Something else", "reqId": "other" }));
        assert!(rt.state.detail.is_some());
        let req = loads(&rt)[0]["reqId"].clone();
        hear(&mut rt, json!({ "type": "error", "message": "Comet could not find that subagent in this thread.", "reqId": req }));
        assert!(rt.state.detail.is_none());
    }

    #[test]
    fn a_task_that_joins_the_record_while_its_detail_is_open_loads_and_one_that_goes_on_is_live_again() {
        let (mut rt, _) = opened("e", json!({}));
        assert!(loads(&rt).is_empty(), "a live one has its steps");
        let leave = |rt: &mut Runtime<Comet>| {
            event(rt, json!({ "kind": "subagents.drop", "ids": ["e"] }));
            event(rt, json!({ "kind": "subagents.earlier", "subagents": [subagent("e", json!({}))] }));
        };
        leave(&mut rt);
        assert_eq!(loads(&rt).len(), 1);
        assert!(has(&said(&rt), "Loading the steps…"), "it moves under the lineage button: {:?}", said(&rt));
        event(&mut rt, json!({ "kind": "subagent", "subagent": subagent("e", json!({ "status": "running" })) }));
        event(&mut rt, json!({ "kind": "subagents.earlier", "subagents": [] }));
        assert!(has(&said(&rt), "No steps yet."));
        leave(&mut rt);
        assert_eq!(loads(&rt).len(), 1, "its steps are not those of the run before");
    }

    #[test]
    fn a_new_connection_is_asked_again() {
        let mut rt = window(&[], &[subagent("e", json!({}))]);
        rt.update(|s, _| s.open_subagent("a", "e", super::From::Menu));
        rt.update(|s, _| s.forget_subagent_load());
        event(&mut rt, json!({ "kind": "status", "busy": false }));
        assert_eq!(loads(&rt).len(), 2);
    }
}
