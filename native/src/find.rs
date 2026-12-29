use rune::{El, Key, KeyEvent, TextHighlight};
use rune_kit::{FindHighlightColors, Highlight};
use std::ops::Range;

/// The key of the match the search is at.
pub const CURRENT: &str = "find-current";

pub enum FindKey {
    Open,
    Step { forward: bool },
}

impl FindKey {
    pub fn of(event: &KeyEvent) -> Option<FindKey> {
        let mods = event.mods;
        match &event.key {
            _ if !mods.cmd || mods.ctrl || mods.alt => None,
            Key::Command('f') if !mods.shift => Some(FindKey::Open),
            Key::Command('g' | 'G') => Some(FindKey::Step { forward: !mods.shift }),
            _ => None,
        }
    }
}

pub fn step(current: Option<usize>, count: usize, forward: bool) -> Option<usize> {
    let last = count.checked_sub(1)?;
    Some(match (current, forward) {
        (None, true) => 0,
        (None, false) => last,
        (Some(at), true) => (at + 1) % count,
        (Some(at), false) => at.checked_sub(1).unwrap_or(last),
    })
}

pub fn prose_mark(current: bool) -> Highlight {
    if current { Highlight::current().key(CURRENT) } else { Highlight::new() }
}

pub fn mark(colors: FindHighlightColors, range: Range<usize>, current: bool) -> TextHighlight {
    let mark = colors.highlight(range, current);
    if current { mark.key(CURRENT) } else { mark }
}

/// Marks the matches in an element that draws only `piece` of the text they were found in.
pub fn marked(words: El, colors: FindHighlightColors, marks: impl IntoIterator<Item = (Range<usize>, bool)>, piece: Range<usize>) -> El {
    words.text_highlights(marks.into_iter().filter_map(move |(r, current)| {
        let shown = r.start.max(piece.start)..r.end.min(piece.end);
        (!shown.is_empty()).then(|| mark(colors, shown.start - piece.start..shown.end - piece.start, current))
    }))
}
