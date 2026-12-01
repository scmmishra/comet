//! The address or the file that the text under the pointer names. `token` and `address` are adapted from OpenCode's
//! terminal, `features/terminal-surface/src/links.rs` (MIT, see THIRD_PARTY_NOTICES.md).

use super::{Screen, Spot};
use crate::reply::{FileReference, file_reference, linked_file};
use alacritty_terminal::grid::Dimensions;
use alacritty_terminal::index::{Column, Line};
use alacritty_terminal::term::cell::Flags;

/// How an address starts.
const SCHEMES: [&str; 4] = ["https://", "http://", "file://", "mailto:"];
/// The schemes of a target that opens in the browser. No other target of a program's own opens, but a file's.
const BROWSED: [&str; 3] = ["http", "https", "mailto"];
/// What ends a sentence and not the address or the path before it.
const AFTER: [char; 6] = ['.', ',', ';', ':', '!', '?'];
/// The brackets an address may have of its own.
const PAIRS: [(char, char); 3] = [('(', ')'), ('[', ']'), ('{', '}')];

#[derive(Clone, Debug, PartialEq)]
pub enum Target {
    Address(String),
    File(FileReference),
}

/// Cells of one row on screen, from the first to the last.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Cells {
    pub row: usize,
    pub from: usize,
    pub to: usize,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Link {
    pub target: Target,
    /// The target as the program gave it, beside the text it shows (OSC 8).
    pub named: Option<String>,
    pub cells: Vec<Cells>,
}

/// A character of a line, with the row and the columns it has on screen.
struct Char {
    c: char,
    at: Cells,
}

impl Screen {
    /// The link under a spot: the program's own, else what is written there.
    pub fn link_at(&self, spot: Spot) -> Option<Link> {
        match self.named_link(spot) {
            Some(link) => link,
            None => self.written_link(spot),
        }
    }

    /// The program's own link under a spot, with all its cells on screen. `Some(None)` is one that does not open.
    fn named_link(&self, spot: Spot) -> Option<Option<Link>> {
        let (line, at) = self.line_at(spot)?;
        let grid = self.term.grid();
        let of = |x: &Char| grid[self.point(Spot { row: x.at.row, col: x.at.from, right: false }).0].hyperlink();
        let link = of(&line[at])?;
        let start = line[..at].iter().rposition(|x| of(x).as_ref() != Some(&link)).map_or(0, |before| before + 1);
        let cells = joined(line[start..].iter().take_while(|x| of(x).as_ref() == Some(&link)).map(|x| x.at));
        Some(opens(link.uri()).map(|target| Link { target, named: Some(link.uri().to_owned()), cells }))
    }

    /// The address or the path written under a spot. A line that the terminal wrapped is read as one, as far as it is
    /// on screen.
    pub fn written_link(&self, spot: Spot) -> Option<Link> {
        let (line, at) = self.line_at(spot)?;
        let (start, end) = token(&line, at)?;
        let word: String = line[start..end].iter().map(|x| x.c).collect();
        let (target, skipped, length) = match address(&word) {
            Some((skipped, address)) => (opens(address)?, skipped, address.chars().count()),
            None => {
                let path = word.trim_end_matches(AFTER).trim_end_matches([')', ']', '}']).trim_end_matches(AFTER);
                (Target::File(file_reference(path)?), 0, path.chars().count())
            }
        };
        let start = start + skipped;
        (start..start + length).contains(&at).then(|| Link { target, named: None, cells: joined(line[start..start + length].iter().map(|x| x.at)) })
    }

    /// The line under a spot, and which of its characters is there.
    fn line_at(&self, spot: Spot) -> Option<(Vec<Char>, usize)> {
        let grid = self.term.grid();
        let line = |row: usize| &grid[Line(row as i32 - grid.display_offset() as i32)];
        let wraps = |row: usize| line(row)[grid.last_column()].flags.contains(Flags::WRAPLINE);
        if spot.row >= self.size.rows || spot.col >= self.size.cols {
            return None;
        }
        let first = (0..spot.row).rev().find(|&row| !wraps(row)).map_or(0, |row| row + 1);
        let last = (spot.row..self.size.rows - 1).find(|&row| !wraps(row)).unwrap_or(self.size.rows - 1);
        let (mut chars, mut at) = (Vec::new(), None);
        for row in first..=last {
            for col in 0..self.size.cols {
                let cell = &line(row)[Column(col)];
                if cell.flags.intersects(Flags::WIDE_CHAR_SPACER | Flags::LEADING_WIDE_CHAR_SPACER) {
                    continue;
                }
                let to = if cell.flags.contains(Flags::WIDE_CHAR) { col + 1 } else { col };
                if row == spot.row && (col..=to).contains(&spot.col) {
                    at = Some(chars.len());
                }
                chars.push(Char { c: cell.c, at: Cells { row, from: col, to } });
            }
        }
        Some((chars, at?))
    }
}

/// What an address opens, when it may open anything.
fn opens(address: &str) -> Option<Target> {
    let (scheme, rest) = address.split_once(':')?;
    let scheme = scheme.to_ascii_lowercase();
    if BROWSED.contains(&scheme.as_str()) {
        return Some(Target::Address(format!("{scheme}:{rest}")));
    }
    // A program that names the host in a file's address names its own, as `ls --hyperlink` does.
    let path = rest.strip_prefix("//").filter(|_| scheme == "file")?;
    let path = path.strip_prefix(hostname().as_str()).filter(|path| path.starts_with('/')).unwrap_or(path);
    linked_file(&format!("file://{path}")).map(Target::File)
}

/// This Mac's name, as programs read it.
fn hostname() -> String {
    let mut name = [0u8; 256];
    // SAFETY: the pointer and the length are the buffer's, and its last byte stays 0.
    unsafe { libc::gethostname(name.as_mut_ptr().cast(), name.len() - 1) };
    let end = name.iter().position(|byte| *byte == 0).unwrap_or(0);
    String::from_utf8_lossy(&name[..end]).into_owned()
}

/// Cells in order, as few runs.
fn joined(cells: impl Iterator<Item = Cells>) -> Vec<Cells> {
    let mut runs: Vec<Cells> = Vec::new();
    for cell in cells {
        match runs.last_mut() {
            Some(run) if run.row == cell.row && cell.from == run.to + 1 => run.to = cell.to,
            _ => runs.push(cell),
        }
    }
    runs
}

/// The run of characters around `at` without spaces and quotes, less the brackets that open it.
fn token(line: &[Char], at: usize) -> Option<(usize, usize)> {
    let stop = |x: &Char| x.c.is_whitespace() || x.c.is_control() || "\"'`<>|│".contains(x.c);
    if stop(&line[at]) {
        return None;
    }
    let mut start = line[..at].iter().rposition(stop).map_or(0, |before| before + 1);
    let end = line[at..].iter().position(stop).map_or(line.len(), |after| at + after);
    while start < at && PAIRS.iter().any(|(open, _)| *open == line[start].c) {
        start += 1;
    }
    Some((start, end))
}

/// The address in a word, after the characters it skips. A closing bracket is part of it only when it opens there too.
fn address(word: &str) -> Option<(usize, &str)> {
    let start = SCHEMES.iter().filter_map(|scheme| word.find(scheme)).min()?;
    let mut address = &word[start..];
    loop {
        let mut trimmed = address.trim_end_matches(AFTER);
        if let Some((open, close)) = PAIRS.iter().find(|(_, close)| trimmed.ends_with(*close))
            && trimmed.matches(*open).count() < trimmed.matches(*close).count()
        {
            trimmed = &trimmed[..trimmed.len() - 1];
        }
        if trimmed.len() == address.len() {
            break;
        }
        address = trimmed;
    }
    let bare = SCHEMES.iter().any(|scheme| scheme.starts_with(address));
    (!bare).then(|| (word[..start].chars().count(), address))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::terminal::Size;

    fn link(output: &str, col: usize, row: usize) -> Option<Link> {
        let mut screen = Screen::new(Size { cols: 20, rows: 5 });
        screen.feed(output.as_bytes());
        screen.written_link(Spot { col, row, right: false })
    }

    fn target(output: &str, col: usize) -> Option<Target> {
        link(output, col, 0).map(|link| link.target)
    }

    #[test]
    fn an_address_is_read_without_what_surrounds_it() {
        let url = |url: &str| Some(Target::Address(url.into()));
        assert_eq!(target("see https://a.b/c?d=1.", 8), url("https://a.b/c?d=1"));
        assert_eq!(target("(http://a/b_(c))", 8), url("http://a/b_(c)"));
        assert_eq!(target("x=http://a/b, then", 5), url("http://a/b"));
        assert_eq!(target("x=http://a/b, then", 0), None, "not before it");
        assert_eq!(target("see http://", 6), None);
        assert_eq!(target("see mailto:a@b.c", 6), url("mailto:a@b.c"));
        assert_eq!(target("see https://a.b/c", 1), None);
    }

    #[test]
    fn a_path_is_read_with_its_line() {
        let file = |path: &str, line| Some(Target::File(FileReference { path: path.into(), line }));
        assert_eq!(target("src/a.rs:12:5: oops", 3), file("src/a.rs", Some(12)));
        assert_eq!(target("(see a.rs:3).", 6), file("a.rs", Some(3)));
        assert_eq!(target("in ./b/c.ts, or", 5), file("./b/c.ts", None));
        assert_eq!(target("a v1.2.3 word", 4), None);
        assert_eq!(target("a v1.2.3 word", 10), None);
    }

    #[test]
    fn a_link_runs_over_the_rows_the_terminal_wrapped() {
        let of = link("\u{65e5} https://example.com/a/b", 3, 1).expect("a link");
        assert_eq!(of.target, Target::Address("https://example.com/a/b".into()));
        assert_eq!(of.cells, [Cells { row: 0, from: 3, to: 19 }, Cells { row: 1, from: 0, to: 5 }]);
        assert_eq!(link("https://example.com/\r\nnext", 1, 1), None, "a new line is another");
    }

    #[test]
    fn a_program_s_own_link_opens_only_what_is_safe_to_open() {
        let of = |uri: &str| {
            let mut screen = Screen::new(Size { cols: 20, rows: 5 });
            screen.feed(format!("a \x1b]8;;{uri}\x1b\\docs here\x1b]8;;\x1b\\ b").as_bytes());
            screen.link_at(Spot { col: 4, row: 0, right: false })
        };
        let web = of("https://a.b/c").expect("a link");
        assert_eq!(web.target, Target::Address("https://a.b/c".into()));
        assert_eq!((web.named.as_deref(), web.cells), (Some("https://a.b/c"), vec![Cells { row: 0, from: 2, to: 10 }]));
        assert_eq!(of("MAILTO:a@b.c").map(|l| l.target), Some(Target::Address("mailto:a@b.c".into())));
        let file = Some(Target::File(FileReference { path: "/a b.rs".into(), line: Some(3) }));
        for uri in ["file:///a%20b.rs#L3".to_owned(), "FILE://localhost/a%20b.rs:3".to_owned(), format!("file://{}/a%20b.rs:3", hostname())] {
            assert_eq!(of(&uri).map(|l| l.target), file, "{uri}");
        }
        for uri in ["comet://open?dir=/", "comet-file:/a.rs", "javascript:alert(1)", "file://elsewhere/a.rs", "file:a.rs", "./a.rs"] {
            assert_eq!(of(uri), None, "{uri}");
        }
    }
}
