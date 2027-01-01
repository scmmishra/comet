use crate::format;
use crate::icons;
use crate::motion;
use crate::protocol::SubagentMeta;
use crate::threads::Thread;
use rune::{Color, El, el, icon, text};
use rune_kit::{Kit, MenuItem};
use rune_theme_opencode::icons as ic;
use std::collections::{HashMap, HashSet};

/// The level the deepest rows show at.
const DEEPEST: usize = 3;
const INDENT: f32 = 16.0;
const JUST_STARTED_MS: f64 = 1000.0;
pub const ROW_HEIGHT: f32 = 33.5;

/// A subagent at its place in a tree. A root is at level 0.
pub struct Node<'a> {
    pub subagent: &'a SubagentMeta,
    pub level: usize,
}

/// The subagents under `parent`, or the whole tree: each one, then those it started, in the order of `list`. One whose parent is not in the list is a root.
pub fn tree<'a>(list: impl IntoIterator<Item = &'a SubagentMeta>, parent: Option<&str>) -> Vec<Node<'a>> {
    let list: Vec<_> = list.into_iter().collect();
    let ids: HashSet<&str> = list.iter().map(|x| x.id.as_str()).collect();
    let mut under: HashMap<Option<&str>, Vec<&'a SubagentMeta>> = HashMap::new();
    for x in list {
        under.entry(x.parent_id.as_deref().filter(|id| ids.contains(id))).or_default().push(x);
    }
    let mut nodes = Vec::new();
    grow(&under, parent, 0, &mut nodes);
    nodes
}

fn grow<'a>(under: &HashMap<Option<&str>, Vec<&'a SubagentMeta>>, parent: Option<&str>, level: usize, nodes: &mut Vec<Node<'a>>) {
    for &subagent in under.get(&parent).into_iter().flatten() {
        nodes.push(Node { subagent, level });
        grow(under, Some(&subagent.id), (level + 1).min(DEEPEST), nodes);
    }
}

/// This turn's subagents, the first started first.
pub fn this_turn(thread: &Thread) -> Vec<&SubagentMeta> {
    let mut list: Vec<_> = thread.subagents.iter().map(|x| &x.meta).collect();
    list.sort_by(|a, b| a.started_at.total_cmp(&b.started_at));
    list
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Status {
    NeedsYou,
    Running,
    Done,
    Failed,
    Stopped,
}

impl Status {
    pub fn of(subagent: &SubagentMeta) -> Status {
        match subagent.status.as_str() {
            _ if subagent.asks.is_some() => Status::NeedsYou,
            "running" => Status::Running,
            "completed" => Status::Done,
            "failed" => Status::Failed,
            _ => Status::Stopped,
        }
    }

    pub fn look(self, k: &Kit) -> (&'static str, Color) {
        match self {
            Status::NeedsYou => ("Needs you", k.c.warning.fg),
            Status::Running => ("Running", k.c.text_accent),
            Status::Done => ("Done", k.c.success.fg),
            Status::Failed => ("Failed", k.c.danger.fg),
            Status::Stopped => ("Stopped", k.c.text_faint),
        }
    }
}

/// What a delegated task does, and its branch if it has one of its own.
pub fn place(subagent: &SubagentMeta) -> String {
    let task = format::one_line(&subagent.description);
    subagent.branch.as_ref().map_or_else(|| task.clone(), |branch| format!("{task} · {branch}"))
}

/// How long it has run or ran. None for one that ended at a time the core does not know, as when Comet quit during its run.
pub fn elapsed(subagent: &SubagentMeta, now: f64) -> Option<String> {
    let end = subagent.ended_at.or((subagent.status == "running").then_some(now))?;
    Some(format::duration((end - subagent.started_at).max(0.0)))
}

/// How many need the user and how many run. None if none does either.
pub fn counts<'a>(list: impl IntoIterator<Item = &'a SubagentMeta>) -> Option<String> {
    let (mut asking, mut running) = (0, 0);
    for subagent in list {
        match Status::of(subagent) {
            Status::NeedsYou => asking += 1,
            Status::Running => running += 1,
            _ => {}
        }
    }
    let part = |n: usize, words: &str| (n > 0).then(|| format!("{} {words}", format::grouped(n as f64)));
    let parts: Vec<_> = [part(asking, if asking == 1 { "needs you" } else { "need you" }), part(running, "running")].into_iter().flatten().collect();
    (!parts.is_empty()).then(|| parts.join(" · "))
}

pub fn heading(title: &str, nodes: &[Node]) -> String {
    counts(nodes.iter().map(|x| x.subagent)).map_or_else(|| title.to_owned(), |counts| format!("{title} · {counts}"))
}

/// The agent's mark, with a dot in the status's colour in a hole at its corner.
pub fn mark(subagent: &SubagentMeta, thread_agent: &str, size: f32, live: bool, k: &Kit) -> El {
    let at = |sixteenths: f32| sixteenths * size / 16.0;
    let status = Status::of(subagent);
    let dot = el().key(format!("dot-{status:?}")).absolute(at(11.0), at(11.0)).size(at(7.0), at(7.0)).radius(at(3.5)).fill(status.look(k).1);
    let dot = match status {
        Status::NeedsYou if live => motion::breathe(dot),
        Status::Running if live => motion::pulse(dot),
        _ => dot,
    };
    el().size(size, size)
        .child(crate::agents::mark(subagent.agent.as_deref().unwrap_or(thread_agent), size, k).cutout_circle([at(14.5); 2], at(5.0), at(6.0)))
        .child(dot)
}

pub fn row(subagent: &SubagentMeta, thread_agent: &str, now: f64, live: bool, k: &Kit) -> El {
    let status = Status::of(subagent);
    let (word, ink) = status.look(k);
    let (words, ink) = if status == Status::NeedsYou { (Some(word.to_owned()), ink) } else { (elapsed(subagent, now), k.c.text_faint) };
    let row = if now - subagent.started_at < JUST_STARTED_MS { motion::drop_in(rune::row()) } else { rune::row() };
    row.w_full()
        .h(ROW_HEIGHT)
        .gap(10.0)
        .items_center()
        .px(8.0)
        .radius(7.0)
        .hover(k.c.bg_base)
        .role("button")
        .child(mark(subagent, thread_agent, 16.0, live, k))
        .child(text(format::one_line(&subagent.description)).font(crate::theme::text(13.0)).color(k.c.text_base).truncate().grow(1.0).help_when_truncated(subagent.description.clone()))
        .children(words.map(|words| text(words).font(crate::theme::figures(12.0)).color(ink)))
        .child(icon(&ic::CHEVRON_RIGHT, icons::SIZE).color(k.c.text_faint))
}

/// Sets a row in to its level, beside a guide under the mark of each subagent above it.
pub fn indented(row: El, level: usize, k: &Kit) -> El {
    let guides = (1..=level).map(|above| el().w(1.0).pin(Some(above as f32 * INDENT - 1.0), Some(0.0), None, Some(0.0)).fill(k.c.border_base));
    rune::row().w_full().pl(level as f32 * INDENT).children(guides.collect::<Vec<_>>()).child(row)
}

pub fn menu_item(node: &Node, thread_agent: &str, now: f64, live: bool, k: &Kit) -> MenuItem {
    let &Node { subagent, level } = node;
    let lead = rune::row().pl(level as f32 * INDENT).child(mark(subagent, thread_agent, 14.0, live, k));
    let item = MenuItem::new(format::one_line(&subagent.description)).lead(lead);
    match Status::of(subagent) {
        // rune-kit gives every badge one ink, so only the dot is amber.
        status @ (Status::NeedsYou | Status::Running) => item.badge(status.look(k).0),
        // rune-kit draws faint words at a row's end only as a shortcut.
        _ => match elapsed(subagent, now) {
            Some(time) => item.shortcut(time),
            None => item,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn list(of: &[(&str, Option<&str>)]) -> Vec<SubagentMeta> {
        of.iter().map(|(id, parent)| subagent(serde_json::json!({ "id": id, "parentId": parent }))).collect()
    }

    fn subagent(fields: serde_json::Value) -> SubagentMeta {
        let mut all = serde_json::json!({ "id": "s", "description": "Fix it", "status": "completed", "startedAt": 0.0 });
        all.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
        serde_json::from_value(all).unwrap()
    }

    fn levels<'a>(nodes: &[Node<'a>]) -> Vec<(&'a str, usize)> {
        nodes.iter().map(|x| (x.subagent.id.as_str(), x.level)).collect()
    }

    #[test]
    fn a_subagent_follows_its_parent_and_the_deepest_stay_at_the_third_level() {
        let list = list(&[("b1", Some("b")), ("a", None), ("b", None), ("c", Some("b1")), ("d", Some("c")), ("e", Some("d")), ("f", Some("e")), ("a1", Some("a")), ("a2", Some("a"))]);
        assert_eq!(levels(&tree(&list, None)), [("a", 0), ("a1", 1), ("a2", 1), ("b", 0), ("b1", 1), ("c", 2), ("d", 3), ("e", 3), ("f", 3)]);
    }

    #[test]
    fn a_subagent_whose_parent_is_not_in_the_list_is_a_root() {
        assert_eq!(levels(&tree(&list(&[("a", Some("gone")), ("a1", Some("a"))]), None)), [("a", 0), ("a1", 1)]);
    }

    #[test]
    fn the_heading_counts_who_needs_the_user_apart_from_who_runs() {
        let told = |asking: usize, running: usize| {
            let asks = std::iter::repeat_n(serde_json::json!({ "status": "running", "asks": "Which one?" }), asking);
            let runs = std::iter::repeat_n(serde_json::json!({ "status": "running" }), running);
            let list: Vec<_> = asks.chain(runs).chain([serde_json::json!({})]).map(subagent).collect();
            heading("Subagents", &tree(&list, None))
        };
        assert_eq!(told(0, 0), "Subagents");
        assert_eq!(told(1, 4), "Subagents · 1 needs you · 4 running");
        assert_eq!(told(2, 0), "Subagents · 2 need you");
        assert_eq!(told(0, 1200), "Subagents · 1,200 running");
    }

    #[test]
    fn a_status_has_its_word_and_a_time_that_stops_at_the_end() {
        for (fields, word) in [
            (serde_json::json!({ "status": "running" }), "Running"),
            (serde_json::json!({ "status": "running", "asks": "Bash" }), "Needs you"),
            (serde_json::json!({ "status": "completed" }), "Done"),
            (serde_json::json!({ "status": "failed" }), "Failed"),
            (serde_json::json!({ "status": "stopped" }), "Stopped"),
        ] {
            assert_eq!(Status::of(&subagent(fields)).look(crate::theme::kit(true)).0, word);
        }
        let elapsed = |fields| elapsed(&subagent(fields), 5_000.0);
        assert_eq!(elapsed(serde_json::json!({ "status": "running", "startedAt": 1_000.0 })).as_deref(), Some("4 s"));
        assert_eq!(elapsed(serde_json::json!({ "startedAt": 1_000.0, "endedAt": 3_000.0 })).as_deref(), Some("2 s"));
        assert_eq!(elapsed(serde_json::json!({ "status": "stopped", "startedAt": 1_000.0 })), None, "its end is not known");
    }
}
