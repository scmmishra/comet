//! Text typed after a trigger, which the composer offers to complete: `@` lists files, and `/` lists commands.

use rune::TextEdit;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum TriggerKind {
    File,
    Command,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Trigger {
    pub kind: TriggerKind,
    /// Where the trigger character is, in bytes.
    pub start: usize,
    /// What follows it, up to the caret.
    pub query: String,
}

impl Trigger {
    /// Whether the trigger opens the message. Only there does a command of Comet's own run.
    pub fn starts_message(&self) -> bool {
        self.start == 0
    }
}

/// The trigger the caret is in. A command or a file mention starts the message or follows a space. A
/// word that holds another `/`, such as `/usr/bin`, is a path, not a command.
pub fn trigger_at(text: &str, caret: usize) -> Option<Trigger> {
    let before = text.get(..caret)?;
    let word = before.rfind(char::is_whitespace).map_or(0, |at| at + before[at..].chars().next().map_or(1, char::len_utf8));
    if let Some(query) = before[word..].strip_prefix('/')
        && !query.contains('/')
    {
        return Some(Trigger { kind: TriggerKind::Command, start: word, query: query.to_owned() });
    }
    let at = before.rfind('@')?;
    let query = &before[at + 1..];
    let starts_word = before[..at].chars().next_back().is_none_or(char::is_whitespace);
    (starts_word && !query.chars().any(|c| c.is_whitespace() || c == '@')).then(|| Trigger { kind: TriggerKind::File, start: at, query: query.to_owned() })
}

/// Puts `words` and a space in place of the trigger at `start`, as a step the user can undo.
pub fn complete(edit: &mut TextEdit, start: usize, words: &str) {
    let caret = edit.range().1;
    let space = edit.text[caret..].chars().next().filter(|c| c.is_whitespace()).map_or(0, char::len_utf8);
    edit.set_selection(start, caret + space);
    edit.insert(&format!("{words} "));
}

/// A mention of a file in the project. Claude Code reads a path with spaces only in quotes. Codex and Antigravity are
/// given the words as they are, where quotes say where the path ends.
pub fn mention(path: &str) -> String {
    format!("@{}", quoted(path))
}

/// A path as a message holds it: in quotes when it has spaces.
pub fn quoted(path: &str) -> String {
    if path.contains(char::is_whitespace) { format!("\"{path}\"") } else { path.to_owned() }
}

/// Whether `path` is among the files the core finds for `query`: it holds the query's letters in order, which every
/// better match does too.
pub fn matches_path(path: &str, query: &str) -> bool {
    let path = path.to_lowercase();
    let mut letters = path.chars();
    query.trim().to_lowercase().chars().all(|wanted| letters.any(|letter| letter == wanted))
}

/// The commands that match what was typed after `/`, after T3 Code: names that start with it, then names
/// that hold it, then descriptions that hold it, each in the list's own order. A command whose name an
/// earlier one already took is left out, so Comet's own /model and /clear win over Claude Code's.
pub fn match_commands<'a, T>(commands: &'a [T], query: &str, name: impl Fn(&T) -> &str, description: impl Fn(&T) -> &str) -> Vec<&'a T> {
    let mut seen = std::collections::HashSet::new();
    let mut found: Vec<(u8, usize, &T)> = commands
        .iter()
        .enumerate()
        .filter(|(_, c)| seen.insert(name(c).to_owned()))
        .filter_map(|(i, c)| {
            let n = name(c);
            let rank = if crate::search::starts_with(n, query) {
                0
            } else if crate::search::contains(n, query) {
                1
            } else if crate::search::contains(description(c), query) {
                2
            } else {
                return None;
            };
            Some((rank, i, c))
        })
        .collect();
    found.sort_by_key(|(rank, i, _)| (*rank, *i));
    found.into_iter().map(|(_, _, c)| c).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_trigger_the_caret_is_in() {
        assert_eq!(trigger_at("/com", 4), Some(Trigger { kind: TriggerKind::Command, start: 0, query: "com".into() }));
        assert_eq!(trigger_at("/compact now", 12), None);
        assert_eq!(trigger_at("fix it with /rev", 16), Some(Trigger { kind: TriggerKind::Command, start: 12, query: "rev".into() }), "a command may follow a space");
        assert_eq!(trigger_at("open /usr/bin", 13), None, "a path is not a command");
        assert_eq!(trigger_at("and/or", 6), None, "a / inside a word is not a command");
        assert_eq!(trigger_at("look at @src/ma", 15), Some(Trigger { kind: TriggerKind::File, start: 8, query: "src/ma".into() }));
        assert_eq!(trigger_at("mail me@home", 12), None, "an @ inside a word is not a mention");
        assert_eq!(trigger_at("see @main.rs now", 16), None, "a space ends a mention");
        assert_eq!(trigger_at("@", 1), Some(Trigger { kind: TriggerKind::File, start: 0, query: String::new() }));
    }

    #[test]
    fn completes_in_place_with_one_space() {
        for (text, start, caret, words, completed, after) in [("see @ma please", 4, 7, "@main.rs", "see @main.rs please", 13), ("/com", 0, 4, "/compact", "/compact ", 9)] {
            let mut edit = TextEdit::new(text);
            edit.set_caret(caret);
            complete(&mut edit, start, words);
            assert_eq!((edit.text.as_str(), edit.range()), (completed, (after, after)));
        }
    }

    #[test]
    fn ranks_name_starts_then_names_then_descriptions_and_drops_later_duplicates() {
        let commands = [("model", "Switch the model"), ("clear", "Start fresh"), ("pdf", "Read a model card"), ("remodel", "x"), ("model", "Claude Code's own")];
        let found: Vec<&str> = match_commands(&commands, "mod", |c| c.0, |c| c.1).into_iter().map(|c| c.0).collect();
        assert_eq!(found, ["model", "remodel", "pdf"]);
    }

    #[test]
    fn ignores_accents_and_full_width_letters() {
        let commands = [("résumé", "Pick up where it stopped"), ("clear", "Start fresh")];
        let names = |query: &str| -> Vec<&str> { match_commands(&commands, query, |c| c.0, |c| c.1).into_iter().map(|c| c.0).collect() };
        assert_eq!(names("resume"), ["résumé"], "a plain query finds an accented name");
        assert_eq!(names("ｃｌｅ"), ["clear"], "a full-width query finds a plain name");
        assert_eq!(names(""), ["résumé", "clear"], "an empty query lists every command");
    }
}
