use crate::find::{CURRENT, FindKey, step};
use crate::protocol::{StepKind, ThreadItem, ThreadRow, VisualPart};
use crate::shell::Comet;
use crate::thread_view::{AREA, DETAIL, LINE_BLOCK, LINES, STEPS, command_line, edit_lines, row_key};
use rune::{El, KeyEvent, TextEdit, Tx};
use rune_kit::Kit;
use rune_kit::search::Fold;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::ops::Range;

const FIELD: &str = "find-in-thread";
const BAR: &str = "thread-find-bar";
const INSET: f32 = 8.0;

/// Which of the texts an item draws holds a match, in the order it draws them.
#[derive(Clone, Copy, Debug, Hash, PartialEq, Eq, PartialOrd, Ord)]
pub enum Part {
    Label,
    Words,
    Output,
    Row(usize),
}

type Match = (Part, Vec<Range<usize>>);
type ItemCache = HashMap<String, CachedItem>;

/// What the search worked out of an item. A new query drops the matches, and a new revision drops it all.
#[derive(Default)]
struct CachedItem {
    rev: u64,
    matches: Option<Vec<Match>>,
    edit_rows: Option<Vec<String>>,
}

pub struct ThreadFind {
    tab: String,
    edit: TextEdit,
    places: Vec<Place>,
    matches: Vec<Found>,
    by_item: HashMap<String, Range<usize>>,
    item_cache: ItemCache,
    cached_query: String,
    current: Option<usize>,
    /// The folds, groups and steps this search opened. A new search folds them again, since each letter is one.
    opened: Vec<String>,
    of: u64,
}

struct Place {
    item: String,
    path: Vec<String>,
    opens: Vec<String>,
}

struct Found {
    place: usize,
    part: Part,
    ranges: Vec<Range<usize>>,
}

/// The matches in one item.
#[derive(Default)]
pub struct Marks<'a> {
    found: &'a [Found],
    current: Option<usize>,
}

impl<'a> Marks<'a> {
    pub fn of(&self, part: Part) -> impl Iterator<Item = (&'a [Range<usize>], bool)> + 'a {
        let (found, current) = (self.found, self.current);
        let first = found.partition_point(|m| m.part < part);
        found[first..].iter().take_while(move |m| m.part == part).enumerate().map(move |(i, m)| (m.ranges.as_slice(), current == Some(first + i)))
    }
}

fn item_matches(item: &ThreadItem, query: &str, edit_rows: &mut Option<Vec<String>>) -> Vec<Match> {
    let plain = |part: Part, text: &str| -> Vec<Match> { Fold::default().find(text, query).into_iter().map(|r| (part, vec![r])).collect() };
    let prose = |part: Part, text: &str, done: bool| -> Vec<Match> { crate::reply::find(text, done, query).into_iter().map(|ranges| (part, ranges)).collect() };
    match item {
        ThreadItem::User { text, self_started: true, .. } => plain(Part::Words, &crate::format::one_line(text)),
        ThreadItem::User { text, .. } | ThreadItem::Error { message: text, .. } | ThreadItem::Notice { text, .. } => plain(Part::Words, text),
        ThreadItem::Text { text, done, .. } => prose(Part::Words, text, *done),
        ThreadItem::Thinking { text: Some(text), .. } => prose(Part::Words, text, true),
        ThreadItem::Thinking { label, .. } => plain(Part::Label, label),
        ThreadItem::Tool { file, edits: Some(edits), .. } if !edits.is_empty() => {
            let mut found = plain(Part::Words, file.as_deref().unwrap_or(""));
            // The lines take long to work out, and most edits hold no match.
            if edits.iter().any(|e| crate::search::contains(&e.before, query) || crate::search::contains(&e.after, query)) {
                let rows = edit_rows.get_or_insert_with(|| edit_lines(edits).into_iter().map(|(_, line)| line.to_owned()).collect());
                found.extend(rows.iter().enumerate().flat_map(|(i, line)| plain(Part::Row(i), line)));
            }
            found
        }
        ThreadItem::Tool { kind, label, summary, result, .. } => {
            let mut found = if *kind == StepKind::Command { plain(Part::Words, &command_line(summary)) } else { plain(Part::Label, label) };
            found.extend(result.iter().flat_map(|r| plain(Part::Output, &r.output)));
            found
        }
        ThreadItem::Changes { files, .. } => files.iter().enumerate().flat_map(|(i, file)| plain(Part::Row(i), &file.path)).collect(),
        ThreadItem::Visual { title, parts, .. } => {
            let mut found = plain(Part::Words, title.as_deref().unwrap_or(""));
            found.extend(parts.iter().enumerate().flat_map(|(i, part)| match part {
                VisualPart::Markdown { text } => prose(Part::Row(i), text, true),
                VisualPart::Actions { .. } => Vec::new(),
            }));
            found
        }
        ThreadItem::Permission { .. } | ThreadItem::Question { .. } | ThreadItem::Compaction { .. } | ThreadItem::Result { .. } | ThreadItem::Handoff { .. } => Vec::new(),
    }
}

/// What stands around an item: the folds and groups that open to show it, and the keys of its elements.
#[derive(Default)]
struct Around<'a> {
    opens: Vec<&'a str>,
    path: Vec<&'a str>,
}

fn each_item<'a>(row: &'a ThreadRow, around: &mut Around<'a>, see: &mut dyn FnMut(&str, &Around)) {
    around.path.push(row.key());
    match row {
        ThreadRow::Item { id } => see(id, around),
        ThreadRow::Group { id, steps, .. } => {
            around.opens.push(id);
            around.path.push(STEPS);
            for step in steps {
                around.path.push(step);
                see(step, around);
                around.path.pop();
            }
            around.path.pop();
            around.opens.pop();
        }
        ThreadRow::Fold { id, rows, .. } => {
            around.opens.push(id);
            rows.iter().for_each(|inner| each_item(inner, around, see));
            around.opens.pop();
        }
        ThreadRow::Working { .. } => {}
    }
    around.path.pop();
}

#[derive(Default)]
struct Results {
    places: Vec<Place>,
    matches: Vec<Found>,
    by_item: HashMap<String, Range<usize>>,
}

fn search(s: &Comet, tab: &str, query: &str, cache: &mut ItemCache) -> Results {
    let mut all = Results::default();
    let Some(thread) = s.threads.get(tab).filter(|_| !query.is_empty()) else { return all };
    for row in &thread.rows {
        each_item(row, &mut Around::default(), &mut |id, Around { opens, path }| {
            let Some(item) = thread.item(id) else { return };
            let rev = thread.revision(id);
            if cache.get(id).is_none_or(|cached| cached.rev != rev) {
                cache.insert(id.to_owned(), CachedItem { rev, ..CachedItem::default() });
            }
            let CachedItem { matches, edit_rows, .. } = cache.get_mut(id).expect("it was just put there");
            let found = matches.get_or_insert_with(|| item_matches(item, query, edit_rows));
            if found.is_empty() {
                return;
            }
            let (place, first) = (all.places.len(), all.matches.len());
            let owned = |ids: &[&str]| ids.iter().map(|id| (*id).to_owned()).collect();
            all.places.push(Place { item: id.to_owned(), path: owned(path), opens: owned(opens) });
            all.matches.extend(found.iter().map(|(part, ranges)| Found { place, part: *part, ranges: ranges.clone() }));
            all.by_item.insert(id.to_owned(), first..all.matches.len());
        });
    }
    all
}

impl Comet {
    fn thread_find(&self, tab: &str) -> Option<&ThreadFind> {
        self.threads.find.as_ref().filter(|find| find.tab == tab)
    }

    fn open_thread_find(&mut self, tx: &mut Tx) {
        let Some(tab) = self.workspace.active.clone().filter(|tab| self.threads.shown(tab)) else { return };
        if self.thread_find(&tab).is_none() {
            self.threads.find = Some(ThreadFind {
                tab,
                edit: TextEdit::new(""),
                places: Vec::new(),
                matches: Vec::new(),
                by_item: HashMap::new(),
                item_cache: HashMap::new(),
                cached_query: String::new(),
                current: None,
                opened: Vec::new(),
                of: 0,
            });
        }
        tx.focus(FIELD, false);
        tx.select_all_text(FIELD);
    }

    fn close_thread_find(&mut self, tx: &mut Tx) {
        self.threads.find = None;
        tx.focus(crate::keyboard::COMPOSER, false);
    }

    fn thread_find_words(&mut self, tx: &mut Tx) {
        self.refind();
        let Some(find) = &mut self.threads.find else { return };
        find.current = find.matches.len().checked_sub(1);
        let (tab, opened) = (find.tab.clone(), std::mem::take(&mut find.opened));
        self.threads.get_mut(&tab).open.retain(|id| !opened.contains(id));
        self.show_current(tx);
    }

    fn thread_find_step(&mut self, forward: bool, tx: &mut Tx) {
        let Some(find) = &mut self.threads.find else { return };
        find.current = step(find.current, find.matches.len(), forward);
        self.show_current(tx);
    }

    fn refind(&mut self) {
        let Some(find) = &mut self.threads.find else { return };
        let (tab, query) = (find.tab.clone(), find.edit.text.clone());
        let mut cache = std::mem::take(&mut find.item_cache);
        if find.cached_query != query {
            cache.values_mut().for_each(|cached| cached.matches = None);
        }
        let of = self.threads.get(&tab).map_or(0, |t| t.version());
        let Results { places, matches, by_item } = search(self, &tab, &query, &mut cache);
        let Some(find) = &mut self.threads.find else { return };
        find.current = find.current.and_then(|at| {
            let was = find.matches.get(at)?;
            let same = by_item.get(&find.places[was.place].item).and_then(|of| of.clone().find(|&i| (matches[i].part, &matches[i].ranges) == (was.part, &was.ranges)));
            same.or(Some(at).filter(|&at| at < matches.len()))
        });
        find.places = places;
        find.matches = matches;
        find.by_item = by_item;
        find.item_cache = cache;
        find.cached_query = query;
        find.of = of;
    }

    fn show_current(&mut self, tx: &mut Tx) {
        let Some(find) = &self.threads.find else { return };
        let Some(found) = find.current.and_then(|at| find.matches.get(at)) else { return };
        let Place { item, path, opens } = &find.places[found.place];
        let (tab, mut opens) = (find.tab.clone(), opens.clone());
        let Some(item) = self.threads.get(&tab).and_then(|t| t.item(item)) else { return };
        // A step shows its label folded too.
        if found.part != Part::Label && matches!(item, ThreadItem::Tool { .. } | ThreadItem::Thinking { .. }) {
            opens.push(item.id().to_owned());
        }
        let area = match (item, found.part) {
            (ThreadItem::Tool { edits: Some(edits), .. }, Part::Words) if !edits.is_empty() => None,
            (_, Part::Label) => None,
            (ThreadItem::Tool { .. }, _) => Some(format!("{DETAIL}/{AREA}")),
            (ThreadItem::Changes { .. }, _) => Some(AREA.to_owned()),
            _ => None,
        };
        if let (ThreadItem::Tool { .. }, Part::Row(line)) = (item, found.part) {
            // The line may not be built, and then the mark in it has no place yet. This builds it first.
            tx.scroll_center_highlight_in(format!("thread-{tab}"), format!("rows/{}/{DETAIL}/{AREA}/{LINES}/{}", path.join("/"), line / LINE_BLOCK), CURRENT);
        }
        // Rune centres a match only in the innermost area that scrolls, so each area around it is centred too.
        tx.scroll_center(format!("{}/{CURRENT}", row_key(&tab, &path[0])));
        if let Some(steps) = path.iter().position(|key| key == STEPS) {
            tx.scroll_center(row_key(&tab, &path[..=steps].join("/")));
        }
        if let Some(area) = area {
            tx.scroll_center(format!("{}/{area}", row_key(&tab, &path.join("/"))));
        }
        let open = &mut self.threads.get_mut(&tab).open;
        opens.retain(|id| open.insert(id.clone()));
        self.threads.find.as_mut().expect("the bar is open").opened.extend(opens);
    }

    pub fn thread_find_on(&mut self) -> bool {
        let moved = self.threads.find.as_ref().is_some_and(|find| {
            let rev = self.threads.get(&find.tab).map_or(0, |t| t.version());
            find.of != rev
        });
        if moved {
            self.refind();
        }
        moved
    }

    pub fn thread_find_key(&mut self, event: &KeyEvent, tx: &mut Tx) -> bool {
        match FindKey::of(event) {
            Some(FindKey::Open) => self.open_thread_find(tx),
            Some(FindKey::Step { forward }) if self.workspace.active.as_deref().is_some_and(|tab| self.thread_find(tab).is_some()) => self.thread_find_step(forward, tx),
            _ => return false,
        }
        true
    }
}

pub fn marks<'a>(s: &'a Comet, tab: &str, id: &str) -> Marks<'a> {
    let Some((find, of)) = s.thread_find(tab).and_then(|find| Some((find, find.by_item.get(id)?.clone()))) else { return Marks::default() };
    Marks { current: find.current.filter(|at| of.contains(at)).map(|at| at - of.start), found: &find.matches[of] }
}

pub fn hash_marks(s: &Comet, tab: &str, id: &str, h: &mut impl Hasher) {
    let Marks { found, current } = marks(s, tab, id);
    (found.len(), current).hash(h);
    for Found { part, ranges, .. } in found {
        (part, ranges).hash(h);
    }
}

pub fn bar(s: &Comet, tab: &str, k: &Kit) -> Option<El> {
    let find = s.thread_find(tab)?;
    let total = find.matches.len();
    let bar = rune_kit::FindBar::new(&find.edit)
        .placeholder("Find")
        .label("Find in the thread")
        .input_key(FIELD)
        .autofocus()
        .matches(find.current, total)
        .on_edit(|s: &mut Comet| &mut s.threads.find.as_mut().expect("the bar is open").edit)
        .on_change(|s: &mut Comet, tx| s.thread_find_words(tx))
        .on_step(|s: &mut Comet, forward, tx| s.thread_find_step(forward, tx))
        .on_close(|s: &mut Comet, tx| s.close_thread_find(tx))
        .on_key(|s: &mut Comet, event: &KeyEvent, tx| s.thread_find_key(event, tx));
    Some(crate::keyboard::returning(bar.build(k)).key(BAR).hit())
}

pub fn over_lane(bar: El, lane: Option<crate::cards::Lane>) -> El {
    crate::thread_view::in_lane(rune::row().w_full().justify_end().child(bar), lane).key("thread-find").pin(Some(0.0), Some(INSET), Some(0.0), None)
}

#[cfg(test)]
mod tests {
    use crate::keyboard::tests::{click, get, message, press, settle, type_words, window};
    use crate::shell::Comet;
    use rune::{Key, KeyEvent, Mods, Runtime};
    use serde_json::json;

    fn find(rt: &mut Runtime<Comet>) {
        rt.key(KeyEvent { key: Key::Command('f'), mods: Mods { cmd: true, ..Mods::default() } });
        settle(rt);
    }

    fn found(rt: &Runtime<Comet>) -> String {
        rt.elements().into_iter().find(|e| e.role == "status" && e.path.contains(super::BAR)).and_then(|e| e.label).unwrap_or_default()
    }

    fn in_view(rt: &Runtime<Comet>) -> bool {
        let Some((_, y)) = rt.find(super::CURRENT) else { return false };
        let ([_, top, _, height], _) = rt.presented("thread-t").expect("the thread shows");
        (top..top + height).contains(&y)
    }

    fn long_thread(rt: &mut Runtime<Comet>) {
        let mut items = Vec::new();
        let mut rows = Vec::new();
        for turn in 0..40 {
            items.push(json!({ "type": "user", "id": format!("u{turn}"), "text": format!("Question {turn}") }));
            let words = if turn == 0 { "The **needle** is in the first turn.".to_owned() } else { format!("Answer {turn}, with no match.") };
            items.push(json!({ "type": "text", "id": format!("a{turn}"), "text": words, "done": true }));
            rows.push(json!({ "type": "item", "id": format!("u{turn}") }));
            if turn == 0 {
                items.push(json!({ "type": "text", "id": "end0", "text": "Done.", "done": true }));
                rows.push(json!({ "type": "fold", "id": "fold:u0", "rows": [{ "type": "item", "id": "a0" }], "durationMs": 1000.0, "stopped": false }));
                rows.push(json!({ "type": "item", "id": "end0" }));
            } else {
                rows.push(json!({ "type": "item", "id": format!("a{turn}") }));
            }
        }
        items.push(json!({ "type": "user", "id": "last", "text": "Where is the needle?" }));
        rows.push(json!({ "type": "item", "id": "last" }));
        get(rt, message(json!({ "type": "session.history", "tabId": "t", "items": items })));
        get(rt, message(json!({ "type": "session.rows", "tabId": "t", "rows": rows })));
    }

    #[test]
    fn the_bar_finds_steps_through_folds_and_gives_the_keyboard_back() {
        let mut rt = window();
        long_thread(&mut rt);
        find(&mut rt);
        assert!(rt.state.threads.find.as_ref().unwrap().edit.focused);
        type_words(&mut rt, "NEEDLE");
        assert_eq!(found(&rt), "2 of 2", "the newest match first, in any case");
        assert!(in_view(&rt), "the current match is marked and in view");
        press(&mut rt, Key::Enter);
        assert_eq!(found(&rt), "1 of 2", "around the end");
        assert!(rt.state.threads.get("t").unwrap().open.contains("fold:u0"), "the turn that folds it opens");
        assert!(in_view(&rt), "the match in the first turn scrolled into view");
        rt.key(KeyEvent { key: Key::Enter, mods: Mods { shift: true, ..Mods::default() } });
        settle(&mut rt);
        assert_eq!(found(&rt), "2 of 2");
        press(&mut rt, Key::Escape);
        assert!(rt.find(super::BAR).is_none());
        assert!(rt.find(super::CURRENT).is_none(), "the marks go with the bar");
        assert_eq!(rt.presented_focus_key(), Some(crate::keyboard::COMPOSER));
    }

    fn next(rt: &mut Runtime<Comet>, shift: bool) {
        rt.key(KeyEvent { key: Key::Command('g'), mods: Mods { cmd: true, shift, ..Mods::default() } });
        settle(rt);
    }

    #[test]
    fn command_g_steps_from_the_bar_the_thread_and_the_composer_while_the_bar_is_open() {
        let mut rt = window();
        long_thread(&mut rt);
        next(&mut rt, false);
        assert!(rt.find(super::BAR).is_none(), "with no search there is nothing to step through");
        find(&mut rt);
        type_words(&mut rt, "question");
        assert_eq!(found(&rt), "40 of 40");
        next(&mut rt, false);
        assert_eq!(found(&rt), "1 of 40", "around the end");
        next(&mut rt, true);
        assert_eq!(found(&rt), "40 of 40");
        for (from, wanted) in [("thread-t", "39 of 40"), (crate::keyboard::COMPOSER, "38 of 40")] {
            click(&mut rt, from);
            next(&mut rt, true);
            assert_eq!(found(&rt), wanted, "after a click in {from}");
            assert!(in_view(&rt));
        }
        rt.update(|s, _| s.edit(|w| w.active = Some("u".into())));
        next(&mut rt, true);
        rt.update(|s, _| s.edit(|w| w.active = Some("t".into())));
        settle(&mut rt);
        assert_eq!(found(&rt), "38 of 40", "another tab's thread is not the one it searches");
    }

    fn search(rt: &mut Runtime<Comet>, words: &str) {
        find(rt);
        type_words(rt, words);
    }

    fn command(id: &str, label: &str, summary: &str, output: &str) -> serde_json::Value {
        json!({ "type": "tool", "id": id, "name": "Bash", "summary": summary, "label": label, "kind": "command", "result": { "output": output, "isError": false } })
    }

    /// Whether the current match shows in every area around the text that holds it.
    fn shows_in_every_area(rt: &Runtime<Comet>, words: &str) -> bool {
        let Some((_, y)) = rt.find(super::CURRENT) else { return false };
        let all = rt.elements();
        let around = |text: &rune::ElementInfo| all.iter().filter(|e| format!("{}/", text.path).starts_with(&format!("{}/", e.path))).all(|e| (e.rect[1]..e.rect[1] + e.rect[3]).contains(&y));
        all.iter().any(|e| e.text.as_deref().is_some_and(|t| t.contains(words)) && around(e))
    }

    #[test]
    fn the_search_reads_everything_the_thread_draws_and_opens_what_hides_it() {
        let items = json!([
            { "type": "user", "id": "u", "text": "Fix it" },
            { "type": "thinking", "id": "thought", "label": "Weighing apples", "text": "Weighing apples against pears.", "kind": "thought" },
            command("run", "Ran a check", "grep mango list.txt", "no kiwi here"),
            { "type": "tool", "id": "read", "name": "Read", "summary": "/code/x/orange.ts", "label": "Read orange.ts", "kind": "read", "result": { "output": "peel()", "isError": false } },
            { "type": "tool", "id": "edit", "name": "Edit", "summary": "melon.ts", "label": "Edited melon.ts", "kind": "edit", "file": "src/melon.ts", "edits": [{ "before": "same line\nold plum", "after": "same line\nnew fig" }], "result": { "output": "ok", "isError": false } },
            { "type": "text", "id": "reply", "text": "Done.", "done": true },
            command("alone", "Ran it again", "make", "one cherry"),
            { "type": "user", "id": "self", "text": "A command ended: lychee", "selfStarted": true },
            { "type": "user", "id": "report", "text": "The subagent “Pick quince” finished.", "task": true },
            { "type": "notice", "id": "notice", "text": "The context lost its guava.", "warning": true },
            { "type": "error", "id": "error", "message": "The papaya server said no." },
            { "type": "changes", "id": "changes", "files": [{ "path": "src/fruit/apricot.ts", "status": "modified", "additions": 1, "deletions": 0 }] },
            { "type": "visual", "id": "visual", "title": "Harvest", "parts": [{ "type": "markdown", "text": "A **raisin** and a date." }] },
        ]);
        let rows = json!([
            { "type": "item", "id": "u" },
            { "type": "fold", "id": "fold:u", "durationMs": 1000.0, "stopped": false, "rows": [{ "type": "group", "id": "group:run", "steps": ["thought", "run", "read", "edit"], "live": false, "summary": "Ran a check" }] },
            { "type": "item", "id": "reply" },
            { "type": "item", "id": "alone" },
            { "type": "item", "id": "self" }, { "type": "item", "id": "report" }, { "type": "item", "id": "notice" }, { "type": "item", "id": "error" }, { "type": "item", "id": "changes" }, { "type": "item", "id": "visual" },
        ]);
        for (words, opens) in [
            ("weighing apples", &["fold:u", "group:run", "thought"][..]),
            ("$ grep mango", &["fold:u", "group:run", "run"]),
            ("kiwi", &["fold:u", "group:run", "run"]),
            ("orange.ts", &["fold:u", "group:run"]),
            ("peel()", &["fold:u", "group:run", "read"]),
            ("src/melon", &["fold:u", "group:run", "edit"]),
            ("same line", &["fold:u", "group:run", "edit"]),
            ("new fig", &["fold:u", "group:run", "edit"]),
            ("cherry", &["alone"]),
            ("lychee", &[]),
            ("quince", &[]),
            ("guava", &[]),
            ("papaya", &[]),
            ("apricot", &[]),
            ("src/fruit/apr", &[]),
            ("harvest", &[]),
            ("raisin", &[]),
        ] {
            let mut rt = window();
            get(&mut rt, message(json!({ "type": "session.history", "tabId": "t", "items": items })));
            get(&mut rt, message(json!({ "type": "session.rows", "tabId": "t", "rows": rows })));
            search(&mut rt, words);
            assert_eq!(found(&rt), "1 of 1", "{words}");
            assert!(in_view(&rt), "{words} is marked and in view");
            let mut open: Vec<&str> = rt.state.threads.get("t").unwrap().open.iter().map(String::as_str).collect();
            let mut opens = opens.to_vec();
            open.sort_unstable();
            opens.sort_unstable();
            assert_eq!(open, opens, "{words}");
        }
    }

    #[test]
    fn a_match_deep_in_an_output_an_edit_or_a_list_of_files_scrolls_into_view_through_every_area_around_it() {
        for (at, name) in [(0, "a.ts"), (200, "a.ts"), (299, "a.ts"), (150, "needle.ts")] {
            let deep = (0..300).map(|i| if i == at { "line with needle".to_owned() } else { format!("line {i}") }).collect::<Vec<_>>().join("\n");
            let mut items = vec![json!({ "type": "user", "id": "u", "text": "Go" })];
            let mut steps = Vec::new();
            for i in 0..30 {
                items.push(match i {
                    10 => command("s10", "Ran ten", "ten", &deep),
                    20 => json!({ "type": "tool", "id": "s20", "name": "Edit", "summary": name, "label": "Edited a file", "kind": "edit", "file": name, "edits": [{ "before": "", "after": if at == 200 { deep.replace("line with needle", &format!("{} needle", "a tall line ".repeat(500))) } else { deep.clone() } }], "result": { "output": "ok", "isError": false } }),
                    _ => command(&format!("s{i}"), &format!("Ran {i}"), "true", ""),
                });
                steps.push(format!("s{i}"));
            }
            let files: Vec<_> = (0..60).map(|i| json!({ "path": if i == at / 5 { "src/needle.ts".to_owned() } else { format!("src/{i}.ts") }, "status": "modified", "additions": 1, "deletions": 0 })).collect();
            items.push(json!({ "type": "changes", "id": "c", "files": files }));
            let mut rows = vec![
                json!({ "type": "item", "id": "u" }),
                json!({ "type": "fold", "id": "fold:u", "durationMs": 1000.0, "stopped": false, "rows": [{ "type": "group", "id": "g", "steps": steps, "live": false, "summary": "Ran 30 commands" }] }),
                json!({ "type": "item", "id": "c" }),
            ];
            for i in 0..40 {
                items.push(json!({ "type": "text", "id": format!("r{i}"), "text": format!("Reply {i}."), "done": true }));
                rows.push(json!({ "type": "item", "id": format!("r{i}") }));
            }
            let mut rt = window();
            get(&mut rt, message(json!({ "type": "session.history", "tabId": "t", "items": items })));
            get(&mut rt, message(json!({ "type": "session.rows", "tabId": "t", "rows": rows })));
            search(&mut rt, "needle");
            let count = if name == "needle.ts" { 4 } else { 3 };
            for back in [true, false] {
                for _ in 0..count {
                    assert!(shows_in_every_area(&rt, "needle"), "{} with the words at line {at}, back: {back}", found(&rt));
                    next(&mut rt, back);
                }
            }
            assert_eq!(found(&rt), format!("{count} of {count}"));
        }
    }

    #[test]
    fn an_edit_that_changes_while_the_search_is_open_is_read_again() {
        let edit = |after: &str| json!({ "type": "tool", "id": "e", "name": "Edit", "summary": "a.ts", "label": "Edited a.ts", "kind": "edit", "file": "a.ts", "edits": [{ "before": "one", "after": after }] });
        let mut rt = window();
        get(&mut rt, message(json!({ "type": "session.history", "tabId": "t", "items": [edit("a fig")] })));
        get(&mut rt, message(json!({ "type": "session.rows", "tabId": "t", "rows": [{ "type": "item", "id": "e" }] })));
        search(&mut rt, "fi");
        assert_eq!(found(&rt), "1 of 1");
        get(&mut rt, message(json!({ "type": "session.event", "tabId": "t", "event": { "kind": "item", "item": edit("a fig\na figure") } })));
        assert_eq!(found(&rt), "1 of 2");
        type_words(&mut rt, "gu");
        assert_eq!(found(&rt), "1 of 1");
    }

    #[test]
    fn a_reply_that_arrives_counts_at_once() {
        let mut rt = window();
        find(&mut rt);
        type_words(&mut rt, "reply");
        assert_eq!(found(&rt), "1 of 1");
        get(&mut rt, message(json!({ "type": "session.event", "tabId": "t", "event": { "kind": "item", "item": { "type": "text", "id": "b", "text": "Another reply.", "done": true } } })));
        get(&mut rt, message(json!({ "type": "session.rows", "tabId": "t", "rows": [{ "type": "item", "id": "u" }, { "type": "item", "id": "a" }, { "type": "item", "id": "b" }] })));
        assert_eq!(found(&rt), "1 of 2");
    }
}
