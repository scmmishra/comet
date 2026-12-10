//! An agent's Markdown as Comet shows it: a single newline breaks
//! the line, as Claude Code shows it, inline code that names a file and a link to one open it, and each code block
//! has a header with its language and a Copy button.
//!
//! A file link draws as a chip in the accent, without its icon: rune-kit's Markdown puts
//! icons only before links to web pages.

use crate::shell::Comet;
use crate::theme;
use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd};
use rune::{LinkPaint, Span, Tx, col, row, text};
use rune_kit::{Kit, Markdown};
use std::cell::RefCell;
use std::path::PathBuf;

/// The scheme of a link `link_file_names` makes for a file, which the thread opens in the view pane.
const FILE_SCHEME: &str = "comet-file:";
/// What rune-kit reads Markdown with, so a code span here is one it draws.
const MARKDOWN: Options = Options::ENABLE_STRIKETHROUGH.union(Options::ENABLE_TABLES).union(Options::ENABLE_TASKLISTS);
/// The characters of a file's name that Markdown would read as marks.
const LABEL_MARKS: &str = "\\`*_[]<>&~!|";
/// What a number after a `:` follows besides a file's name.
const NUMBERED: [&str; 3] = ["tel", "sms", "localhost"];
/// The image extensions a file link opens as an image (`IMAGE_EXTENSIONS` in the core).
const IMAGE_EXTENSIONS: [&str; 7] = ["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico"];

/// A file a reply names, with the line it points at.
#[derive(Clone, Debug, PartialEq)]
pub struct FileReference {
    pub path: String,
    pub line: Option<u32>,
}

/// The file an inline code span names, or None when it is not a file path. The rules follow T3 Code's:
/// a file has a folder or a line, and an extension or a line.
pub fn file_reference(text: &str) -> Option<FileReference> {
    let candidate = text.trim();
    if candidate.is_empty() || candidate.contains(|c: char| c.is_whitespace() || "`<>\"'".contains(c)) || has_url_scheme(candidate) {
        return None;
    }
    let (path, line) = split_position(candidate);
    if path.is_empty() || path.ends_with('/') || elided(path) {
        return None;
    }
    if line.is_none() && !path.contains('/') {
        return None;
    }
    let explicit = path.starts_with("~/") || path.starts_with("./") || path.starts_with("../") || path.starts_with('/');
    if !explicit && (is_hostname(path.split('/').next().unwrap_or(path)) || has_version_suffix(basename(path))) {
        return None;
    }
    // Without an extension or a line, `/api` is a route and `~/code/comet` a folder, and Comet opens only files.
    if line.is_none() && !has_extension(basename(path)) {
        return None;
    }
    Some(FileReference { path: path.to_owned(), line })
}

/// "space.ts · L37": the file's name, then its line when it has one.
pub fn file_label(reference: &FileReference) -> String {
    let name = basename(&reference.path);
    match reference.line {
        Some(line) => format!("{name} · L{line}"),
        None => name.to_owned(),
    }
}

/// `path:line` or `path:line:column`, split into the path and the line.
fn split_position(candidate: &str) -> (&str, Option<u32>) {
    let mut parts = candidate.rsplitn(3, ':');
    let last = parts.next().unwrap_or("");
    let numbers = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    match (parts.next(), parts.next()) {
        (Some(line), Some(path)) if numbers(last) && numbers(line) => (path, line.parse().ok()),
        (Some(rest), _) if numbers(last) => (&candidate[..rest.len()], last.parse().ok()),
        _ => (candidate, None),
    }
}

fn basename(path: &str) -> &str {
    path.split('/').rfind(|s| !s.is_empty()).unwrap_or(path)
}

fn has_url_scheme(s: &str) -> bool {
    s.split_once("://").is_some_and(|(scheme, _)| scheme.starts_with(|c: char| c.is_ascii_alphabetic()) && scheme.chars().all(|c| c.is_ascii_alphanumeric() || "+.-".contains(c)))
}

fn elided(path: &str) -> bool {
    path.split('/').any(|segment| segment == "…" || (segment.len() >= 3 && segment.bytes().all(|b| b == b'.')))
}

fn has_extension(name: &str) -> bool {
    name.rsplit_once('.').is_some_and(|(stem, ext)| !stem.is_empty() && !ext.is_empty() && ext.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'))
}

/// A name ending in a version, such as `v1.2.3`, is a release, not a file.
fn has_version_suffix(name: &str) -> bool {
    let b = name.as_bytes();
    (0..b.len().saturating_sub(2)).any(|i| b[i].is_ascii_digit() && b[i + 1] == b'.' && b[i + 2].is_ascii_digit() && !name[i + 2..].contains('.'))
}

/// A first segment such as `github.com` is a host, not a folder.
fn is_hostname(segment: &str) -> bool {
    const TOP: [&str; 13] = ["com", "org", "net", "io", "dev", "app", "ai", "co", "sh", "me", "gg", "so", "edu"];
    let lower = segment.to_ascii_lowercase();
    lower.rsplit_once('.').is_some_and(|(name, top)| TOP.contains(&top) && !name.is_empty() && name.split('.').all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')))
}

/// The image file a reply's `![alt](source)` shows. It is a file that a link with the same target opens, and its
/// path is absolute. The source comes from the model, so anything but a regular file is refused, as the core does.
pub fn image_file(source: &str) -> Option<PathBuf> {
    let path = PathBuf::from(linked_file(source)?.path);
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    (path.is_absolute() && IMAGE_EXTENSIONS.contains(&extension.as_str()) && path.is_file()).then_some(path)
}

/// The file a link's target names, or None when it is a web, mail or anchor link. A file is a path with no
/// scheme or a `file://` link. It may end in a line, as `:12`, `:12-20` or `#L12`.
pub fn linked_file(target: &str) -> Option<FileReference> {
    if let Some(named) = target.strip_prefix(FILE_SCHEME) {
        let (path, line) = split_position(named);
        return Some(FileReference { path: decoded(path), line });
    }
    let (local, path) = match target.strip_prefix("file://") {
        Some(rest) => (true, rest.strip_prefix("localhost").unwrap_or(rest)),
        None => (false, target),
    };
    // A `#` before a folder is part of the path, such as `c#/main.cs`.
    let (path, fragment) = path.rsplit_once('#').filter(|(_, fragment)| !fragment.contains('/')).unwrap_or((path, ""));
    let (path, line) = split_position(without_range_end(path));
    let line = line.or_else(|| line_fragment(fragment));
    if path.is_empty() || path.starts_with("//") || (local && !path.starts_with('/')) || (!local && !is_path(path, line)) {
        return None;
    }
    Some(FileReference { path: decoded(path), line })
}

/// Whether a link's target, less its line, is a path, not an address: it has no scheme, and it is not a host or a mail address.
fn is_path(target: &str, line: Option<u32>) -> bool {
    let first = target.split('/').next().unwrap_or(target);
    if first.contains(':') || target.starts_with('?') {
        return false;
    }
    if target.contains('/') {
        // Comet opens files, so a link to a folder names none.
        return !is_hostname(first) && !target.ends_with('/');
    }
    // A name alone, such as `README.md`. `tel:123` and `localhost:3000` read as a name and a line too.
    // A script ends as a host can, in `.sh`.
    let host = is_hostname(target) && !target.ends_with(".sh");
    !host && !target.contains('@') && !(line.is_some() && NUMBERED.contains(&target))
}

/// `src/a.ts:12-20` with only the first line of its range.
fn without_range_end(target: &str) -> &str {
    match target.rsplit_once('-') {
        Some((start, end)) if !end.is_empty() && end.bytes().all(|b| b.is_ascii_digit()) && split_position(start).1.is_some() => start,
        _ => target,
    }
}

/// The line `L12`, `L12-L20` or `L12C3` starts at.
fn line_fragment(fragment: &str) -> Option<u32> {
    let digits = fragment.strip_prefix('L')?;
    digits[..digits.find(|c: char| !c.is_ascii_digit()).unwrap_or(digits.len())].parse().ok()
}

/// A target with its `%20`-style escapes read. One with a broken escape is taken as written.
fn decoded(target: &str) -> String {
    crate::opening::percent_decoded(target).unwrap_or_else(|| target.to_owned())
}

/// A link to a file, labelled with its name and line, as Markdown. The label's marks are escaped, and the
/// target's, so `__init__.py` is not bold and a `<` does not end the target.
fn file_link(reference: &FileReference) -> String {
    let mut out = String::from("[");
    for c in file_label(reference).chars() {
        if c.is_ascii_punctuation() && LABEL_MARKS.contains(c) {
            out.push('\\');
        }
        out.push(c);
    }
    out.push_str("](<");
    out.push_str(FILE_SCHEME);
    for c in reference.path.chars() {
        // The `|` would end a table's cell, and a `_` in `<>` is no mark.
        if c.is_ascii() && !c.is_ascii_alphanumeric() && !"/._-~+@:".contains(c) {
            out.push_str(&format!("%{:02X}", c as u32));
        } else {
            out.push(c);
        }
    }
    if let Some(line) = reference.line {
        out.push_str(&format!(":{line}"));
    }
    out.push_str(">)");
    out
}

/// A text and what `link_file_names` made of it, up to where its last top-level block starts.
struct Linked {
    text: String,
    out: String,
    arriving: bool,
    /// Where the last top-level block starts, in `text` and in `out`.
    last_block: (usize, usize),
    /// Whether any block seen so far contained a Markdown link reference definition (`[label]: ...`).
    /// Once true, later blocks can reference earlier definitions, so streaming re-parses from 0.
    has_defs: bool,
}

thread_local! {
    /// The text that arrives, as linked last. It grows by a few words at a time, and only its last block can
    /// change, so the blocks before it are not parsed again. A whole text is parsed in full.
    static LINKED: RefCell<Option<Linked>> = const { RefCell::new(None) };
}

/// The text with each inline code span that names a file turned into a link to it, labelled with its name
/// and line. Code in a code block or in a link stays as written. `arriving` says the text still grows.
fn link_file_names(text: &str, arriving: bool) -> String {
    let fresh = || Linked { text: String::new(), out: String::new(), arriving, last_block: (0, 0), has_defs: false };
    if !arriving {
        return link_from(text, fresh()).out;
    }
    LINKED.with_borrow_mut(|last| {
        let linked = match last.take() {
            Some(l) if l.text == text => l,
            Some(l) if text.starts_with(&l.text) => link_from(text, l),
            _ => link_from(text, fresh()),
        };
        last.insert(linked).out.clone()
    })
}

/// Links `text` from the last block of `known`, which `text` starts with.
fn link_from(text: &str, known: Linked) -> Linked {
    let Linked { text: mut known_text, mut out, arriving, last_block: (mut start, mut start_out), has_defs } = known;
    // A link reference definition (`[label]: url` at the start of a line) in any earlier block or the
    // newly arrived tail can link code spans in another block, so re-parse from 0 whenever one exists.
    let has_defs = has_defs || has_link_ref_def(&text[start..]);
    if start > 0 && has_defs {
        start = 0;
        start_out = 0;
    }
    out.truncate(start_out);
    let mut last_block = (start, start_out);
    let mut copied = start;
    let mut depth = 0usize;
    // How many links and images the event is in.
    let mut links = 0usize;
    let last_line_start = if arriving { text.rfind('\n').map_or(0, |at| at + 1) } else { text.len() };
    let last_line_has_bracket = arriving && text[last_line_start..].contains('[');
    for (event, range) in Parser::new_ext(&text[start..], MARKDOWN).into_offset_iter() {
        let range = start + range.start..start + range.end;
        match event {
            Event::Start(tag) => {
                if depth == 0 {
                    let line = text[..range.start].rfind('\n').map_or(0, |at| at + 1).max(copied);
                    last_block = (line, out.len() + line - copied);
                }
                depth += 1;
                links += usize::from(matches!(tag, Tag::Link { .. } | Tag::Image { .. }));
            }
            Event::End(tag) => {
                depth -= 1;
                links -= usize::from(matches!(tag, TagEnd::Link | TagEnd::Image));
            }
            Event::Code(code) if links == 0 && !(last_line_has_bracket && range.start >= last_line_start && may_become_link(text, &range)) => {
                if let Some(reference) = file_reference(&code) {
                    out.push_str(&text[copied..range.start]);
                    out.push_str(&file_link(&reference));
                    copied = range.end;
                }
            }
            _ => {}
        }
    }
    out.push_str(&text[copied..]);
    known_text.push_str(&text[known_text.len()..]);
    if has_defs {
        last_block = (0, 0);
    }
    Linked { text: known_text, out, arriving, last_block, has_defs }
}

/// True when `text` has a line that looks like a Markdown link reference definition (`[label]: ...`).
/// Avoids false positives on `]:` inside Rust/TS/JSON code lines that don't start with `[`.
fn has_link_ref_def(text: &str) -> bool {
    text.contains("]:")
        && text.lines().any(|line| {
            let trimmed = line.trim_start_matches(' ');
            line.len() - trimmed.len() <= 3 && trimmed.strip_prefix('[').and_then(|rest| rest.find("]:")).is_some_and(|end| end > 0)
        })
}

/// Whether the code is in the text of a link that still arrives, as in "[`a/b.ts`](src". A link written there would show the outer link's brackets until it is whole.
fn may_become_link(text: &str, code: &std::ops::Range<usize>) -> bool {
    let after = &text[code.end..];
    let after = &after[after.find(['[', ']', '\n']).unwrap_or(after.len())..];
    let open = after.is_empty() || after == "]" || after.strip_prefix("](").is_some_and(|target| !target.contains([')', '\n']));
    let line = &text[text[..code.start].rfind('\n').map_or(0, |at| at + 1)..code.start];
    open && line.rfind('[').is_some_and(|at| !line[at..].contains(']'))
}

/// A reply, thought or question as plain Markdown, with the files it names linked.
pub fn document(text: &str) -> Markdown {
    prose(link_file_names(text, false))
}

/// `document` of a text that still arrives.
pub fn arriving(text: &str) -> Markdown {
    prose(link_file_names(text, true)).streaming(true)
}

/// The matches of `query` in a reply, as `document` or `arriving` draws it, by its Markdown's source ranges.
pub fn find(text: &str, done: bool, query: &str) -> Vec<Vec<std::ops::Range<usize>>> {
    let dialect = rune_kit::markdown::Dialect::new().hard_breaks(true);
    Markdown::find_with(&link_file_names(text, !done), query, rune_kit::markdown::Case::Folded(rune_kit::search::Fold::default()), dialect)
}

/// Markdown whose single newlines break the line, as Claude Code shows them, and whose long code lines
/// scroll sideways rather than wrapping.
fn prose(text: String) -> Markdown {
    Markdown::new(text).hard_breaks(true).scroll_wide(true)
}

/// Markdown that comes from outside an agent, such as a plugin's: a single newline breaks the line, as in
/// a reply, and a link opens in the browser. Inline code stays code, since it names no file of the tab's.
pub fn outside(text: &str) -> Markdown {
    prose(text.to_owned()).on_link_tx(open_link)
}

/// Allocation-free check for whether `copied` is `id` or one of its code blocks (`id#...`).
pub fn copied_for<'a>(copied: Option<&'a str>, id: &str) -> Option<&'a str> {
    copied.filter(|k| k.strip_prefix(id).is_some_and(|rest| rest.is_empty() || rest.starts_with('#')))
}

/// Opens a link in the browser, and says so in a toast if it cannot.
pub fn open_link(s: &mut Comet, url: &str, tx: &mut Tx) {
    if let Err(e) = tx.open_url(url) {
        s.toasts.show(e.to_string(), true);
    }
}

/// `document` with its links and code blocks working: a link to a file opens it in the tab's view pane,
/// another link opens in the browser, and each code block has a header with its language and a Copy
/// button. `id` names the reply, so a code block's copy is told apart from others'. `folder` is where a
/// relative path starts, when that is not the tab's project.
pub fn interactive(markdown: Markdown, tab: &str, id: &str, folder: Option<&str>, copied: Option<&str>, k: &Kit) -> Markdown {
    let tab = tab.to_owned();
    let folder = folder.map(str::to_owned);
    let (id, copied) = (id.to_owned(), copied.map(str::to_owned));
    let ink = k.c.text_faint;
    let hover = k.c.hover;
    let text_base = k.c.text_base;
    let surface = theme::code_fill(k.dark);
    let accent = k.c.text_accent;
    let soft = theme::accent_soft(k.dark);
    markdown
        // `.comet-file`: the accent at weight 500, on `accent-soft` under the pointer.
        .link_style(move |url| linked_file(url).map(|_| (Span::new(0, 0).color(accent).weight(500.0), LinkPaint::new().color(accent).bg(soft))))
        // The chip's title: the file's path and line, as the reply named it.
        .link_help(|url| linked_file(url).map(|file| file.line.map_or_else(|| file.path.clone(), |line| format!("{}:{line}", file.path))))
        .on_link_tx(move |s: &mut Comet, url: &str, tx: &mut Tx| match linked_file(url) {
            Some(FileReference { path, line }) => match &folder {
                Some(folder) if !path.starts_with(['/', '~']) => s.open_named_file(&tab, &format!("{folder}/{path}"), line),
                _ => s.open_named_file(&tab, &path, line),
            },
            None => open_link(s, url, tx),
        })
        // Markdown keeps a settled code block while the reply grows, until this key changes. So it holds
        // all the frame reads: the reply, which of its blocks was copied, and the colours.
        .code_frame_key((&id, copied.as_deref().filter(|key| key.starts_with(&format!("{id}#code"))), [ink, hover, text_base, surface].map(|c| [c.r, c.g, c.b, c.a].map(f32::to_bits))))
        .code_frame(move |card, frame| {
            let key = format!("{id}#code{}", frame.index);
            let done = copied.as_deref() == Some(key.as_str());
            let source = frame.source.to_owned();
            let copy_key = key.clone();
            let copy = row()
                .key("copy")
                .h(22.0)
                .px(8.0)
                .radius(6.0)
                .items_center()
                .hover(hover)
                .role("button")
                .label("Copy code")
                .on_press_tx(move |s: &mut Comet, tx: &mut Tx| {
                    tx.copy(source.clone());
                    s.copied.copy(&copy_key, tx);
                })
                .child(text(if done { "Copied" } else { "Copy" }).font(theme::text(11.0)).color(if done { text_base } else { ink }))
                .group_color(text_base);
            // `.comet-code-header`: the language and Copy on the block's own surface.
            let header = row().w_full().gap(8.0).items_center().pt(6.0).pr(6.0).pl(12.0).children(frame.language.map(|l| text(l.to_owned()).font(theme::text(11.0)).color(ink))).child(row().grow(1.0)).child(copy);
            // One surface, `.comet-code`, under the header and the code.
            col().key(key).w_full().radius(10.0).clip_rounded(10.0).fill(surface).child(header).child(card)
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use rune_kit::markdown::Block;

    #[test]
    fn a_replys_image_is_a_local_image_file_by_its_absolute_path() {
        let dir = std::env::temp_dir().join(format!("comet reply {}", std::process::id()));
        std::fs::create_dir_all(dir.join("folder.png")).unwrap();
        for name in ["shot one.PNG", "notes.txt"] {
            std::fs::write(dir.join(name), "x").unwrap();
        }
        let path = |name: &str| dir.join(name).to_str().unwrap().replace(' ', "%20");
        assert_eq!(image_file(&path("shot one.PNG")), Some(dir.join("shot one.PNG")));
        assert_eq!(image_file(&format!("file://{}", path("shot one.PNG"))), Some(dir.join("shot one.PNG")));
        for other in [path("notes.txt"), path("folder.png"), path("missing.png"), "shot.png".into(), "./shot.png".into(), "/dev/zero".into(), "https://example.com/a.png".into(), "//example.com/a.png".into(), "file://example.com/a.png".into()] {
            assert_eq!(image_file(&other), None, "{other}");
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    fn at(path: &str, line: Option<u32>) -> Option<FileReference> {
        Some(FileReference { path: path.into(), line })
    }

    #[test]
    fn recognises_repo_relative_paths_with_and_without_a_position() {
        assert_eq!(file_reference("core/src/space.ts"), at("core/src/space.ts", None));
        assert_eq!(file_reference("core/src/space.ts:37"), at("core/src/space.ts", Some(37)));
        assert_eq!(file_reference("app/main.tsx:12:5"), at("app/main.tsx", Some(12)));
        assert_eq!(file_reference("./README.md"), at("./README.md", None));
        assert_eq!(file_reference("README.md:4"), at("README.md", Some(4)));
        assert_eq!(file_reference("public/jquery-3.6.0.min.js"), at("public/jquery-3.6.0.min.js", None), "a version before the extension");
        assert_eq!(file_reference("docker/Dockerfile.dev-arm64"), at("docker/Dockerfile.dev-arm64", None));
    }

    #[test]
    fn a_path_from_home_root_or_here_is_a_file_even_when_its_name_ends_in_a_version() {
        for path in ["~/lib/libssl.so.1.1", "./lib/libssl.so.1.1", "../lib/libssl.so.1.1", "/usr/lib/libssl.so.1.1"] {
            assert_eq!(file_reference(path), at(path, None), "{path}");
        }
        assert_eq!(file_reference("lib/libssl.so.1.1"), None);
    }

    #[test]
    fn leaves_code_that_is_not_a_path_alone() {
        for text in ["parseChanges", "git status --short", "a/b", "src/", "https://example.com/a.ts", "github.com/owner/repo", "v1.2.3/x", "src/…/x.ts", "README.md", "/api", "/api/v1/accounts", "~/code/comet", "src/my file.ts", "src/:12", "github.com/owner/repo/README.md", "dist/app-v1.2.3", "tools/node-v20.11", "~/.config", "src/**/*.{ts,tsx}"] {
            assert_eq!(file_reference(text), None, "{text}");
        }
    }

    #[test]
    fn labels_a_file_by_name_and_line() {
        assert_eq!(file_label(&FileReference { path: "core/src/space.ts".into(), line: Some(37) }), "space.ts · L37");
        assert_eq!(file_label(&FileReference { path: "core/src/space.ts".into(), line: None }), "space.ts");
    }

    /// How tall Markdown lays out, 400 points wide.
    fn height(markdown: fn() -> Markdown) -> f32 {
        fn view(markdown: &fn() -> Markdown, _: &mut rune::Cx<fn() -> Markdown>) -> rune::El {
            col().size(400.0, 800.0).child(col().key("words").w_full().child(markdown().build(theme::kit(true))))
        }
        let mut rt = rune::Runtime::new(markdown, view, (400.0, 800.0), rune::Env { system_dark: true, scale: 2.0 });
        rt.frame(0.0);
        rt.presented("words").unwrap().0[3]
    }

    #[test]
    fn single_newlines_break_the_line() {
        let one = height(|| document("one two"));
        assert_eq!(height(|| document("one\ntwo")), 2.0 * one);
        assert_eq!(height(|| outside("one\ntwo")), 2.0 * one);
    }

    /// The text each block draws, with where its links go, as rune-kit reads the linked Markdown.
    fn drawn(blocks: &[Block]) -> Vec<(String, Vec<String>)> {
        blocks
            .iter()
            .flat_map(|block| match block {
                Block::Para(line) | Block::Heading(_, line) => vec![(line.text.clone(), line.links.iter().map(|l| l.2.clone()).collect())],
                Block::Code(code) => vec![(code.clone(), vec![])],
                Block::List { items, .. } => items.iter().flat_map(|item| drawn(item)).collect(),
                Block::Quote(inner) => drawn(inner),
                Block::Table(table) => table.rows.iter().flatten().map(|cell| (cell.text.clone(), cell.links.iter().map(|l| l.2.clone()).collect())).collect(),
                _ => vec![],
            })
            .collect()
    }

    fn reads(text: &str) -> Vec<(String, Vec<String>)> {
        drawn(&rune_kit::markdown::parse(&link_file_names(text, false)))
    }

    fn line(text: &str, links: &[&str]) -> (String, Vec<String>) {
        (text.into(), links.iter().map(|l| l.to_string()).collect())
    }

    #[test]
    fn code_in_a_link_keeps_the_link() {
        let read = reads("See [`src/foo.ts`](/abs/src/foo.ts:12) and [the `a/b.ts` file](https://x.dev).");
        assert_eq!(read[0].1, ["/abs/src/foo.ts:12", "https://x.dev"]);
        assert!(!read[0].0.contains(['[', ']']), "{:?}", read[0].0);
        let read = reads("![the `a/b.ts` file](x.png)");
        assert!(read.iter().all(|(_, links)| links.is_empty()), "nor in an image");
        assert_eq!(reads("See [the docs](https://x.dev), then `src/a.ts`.")[0].1, ["https://x.dev", "comet-file:src/a.ts"], "code after a link is no part of it");
    }

    #[test]
    fn a_file_s_name_shows_as_it_is_and_its_target_holds_whole() {
        assert_eq!(reads("`pkg/__init__.py`"), [line("__init__.py", &["comet-file:pkg/__init__.py"])]);
        assert_eq!(reads("`app/[id].tsx:3`"), [line("[id].tsx · L3", &["comet-file:app/%5Bid%5D.tsx:3"])]);
        assert_eq!(linked_file("comet-file:app/%5Bid%5D.tsx:3"), at("app/[id].tsx", Some(3)));
        for path in ["a/*b*.ts", "a/~~b~~.ts", "a/b&amp;c.ts", "a/b\\_c.ts", "a/100%25.ts", "a/b#1.ts"] {
            let (text, links) = reads(&format!("`{path}`")).remove(0);
            assert_eq!(text, basename(path));
            assert_eq!(linked_file(&links[0]), at(path, None));
        }
        assert_eq!(reads("| a |\n|---|\n| `x/a.ts` |"), [line("a.ts", &["comet-file:x/a.ts"])]);
    }

    #[test]
    fn code_blocks_stay_as_written_wherever_they_open() {
        for text in ["- ```js\n  `src/a.ts`\n  ```\n\n`src/b.ts`", "> ```js\n> `src/a.ts`\n> ```\n\n`src/b.ts`", "1. ```js\n   `src/a.ts`\n   ```\n\n`src/b.ts`", "    `src/a.ts`\n\n`src/b.ts`"] {
            assert_eq!(reads(text), [line("`src/a.ts`", &[]), line("b.ts", &["comet-file:src/b.ts"])], "{text}");
        }
        let crossing = "`one\n`` src/a.ts `` two` `src/b.ts`";
        assert_eq!(reads(crossing)[0].1, ["comet-file:src/b.ts"], "code that crosses a line stays whole");
    }

    #[test]
    fn a_link_to_a_file_opens_it_and_another_link_does_not() {
        for (target, path, line) in [
            ("src/foo.ts:12", "src/foo.ts", Some(12)),
            ("/abs/src/foo.ts", "/abs/src/foo.ts", None),
            ("src/foo.ts:12:5", "src/foo.ts", Some(12)),
            ("src/foo.ts:12-20", "src/foo.ts", Some(12)),
            ("src/foo.ts#L12", "src/foo.ts", Some(12)),
            ("src/foo.ts#L12-L20", "src/foo.ts", Some(12)),
            ("docs/a.md#the-end", "docs/a.md", None),
            ("my%20notes/%C3%BC.md", "my notes/ü.md", None),
            ("file:///abs/a%20b.ts#L3", "/abs/a b.ts", Some(3)),
            ("file://localhost/abs/a.ts", "/abs/a.ts", None),
            ("README.md", "README.md", None),
            ("foo.ts:12", "foo.ts", Some(12)),
            ("run.sh", "run.sh", None),
            ("c#/main.cs", "c#/main.cs", None),
            ("~/notes.md", "~/notes.md", None),
            ("a/100%.ts", "a/100%.ts", None),
            ("docs/my-notes.md", "docs/my-notes.md", None),
            ("backups/db-20240501", "backups/db-20240501", None),
            ("brand_logo.ai", "brand_logo.ai", None),
        ] {
            assert_eq!(linked_file(target), at(path, line), "{target}");
        }
        for target in ["https://x.dev/a.ts:12", "http://localhost:3000", "mailto:a@b.dev", "a@b.dev", "tel:123", "localhost:3000", "example.com", "www.example.com", "example.com:80", "#intro", "", "//x.dev/a", "github.com/a/b", "vscode://file/a:1", "comet://open?dir=a", "data:text/plain,a", "src/", "file://", "my-site.dev/docs/a.md"] {
            assert_eq!(linked_file(target), None, "{target}");
        }
    }

    /// Presses the element `key` names, and draws what follows.
    fn press(rt: &mut rune::Runtime<Comet>, key: &str) {
        let (x, y) = rt.find(key).expect("it shows");
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(1.0);
    }

    #[test]
    fn a_pressed_web_link_opens_in_the_browser_and_one_it_cannot_open_says_why() {
        fn view(_: &Comet, _: &mut rune::Cx<Comet>) -> rune::El {
            let k = theme::kit(true);
            col().size(400.0, 800.0).child(interactive(document("[site](https://x.dev) and [files](ftp://x.dev)"), "t", "r", None, None, k).build(k))
        }
        let mut rt = rune::Runtime::new(Comet::default(), view, (400.0, 800.0), rune::Env { system_dark: true, scale: 2.0 });
        rt.frame(0.0);
        press(&mut rt, "https://x.dev");
        assert_eq!(rt.take_url_requests(), ["https://x.dev"]);
        assert!(rt.state.toasts.messages().is_empty());
        press(&mut rt, "ftp://x.dev");
        assert!(rt.take_url_requests().is_empty());
        assert_eq!(rt.state.toasts.messages().len(), 1, "a toast says why");
    }

    #[test]
    fn only_the_code_block_just_copied_says_copied() {
        fn view(_: &Comet, _: &mut rune::Cx<Comet>) -> rune::El {
            let k = theme::kit(true);
            col().size(400.0, 800.0).child(interactive(document("```\none\n```\n\n```\ntwo\n```"), "t", "r", None, Some("r#code1"), k).build(k))
        }
        let mut rt = rune::Runtime::new(Comet::default(), view, (400.0, 800.0), rune::Env { system_dark: true, scale: 2.0 });
        rt.frame(0.0);
        let says: Vec<String> = rt.elements().into_iter().filter_map(|e| e.text).filter(|t| ["Copy", "Copied"].contains(&t.as_str())).collect();
        assert_eq!(says, ["Copy", "Copied"]);
    }

    #[test]
    fn a_settled_code_block_of_a_growing_reply_redraws_when_it_is_copied_or_the_theme_changes() {
        struct Reply {
            text: String,
            copied: Option<&'static str>,
            dark: bool,
        }
        fn view(r: &Reply, _: &mut rune::Cx<Reply>) -> rune::El {
            let k = theme::kit(r.dark);
            col().size(400.0, 800.0).child(interactive(arriving(&r.text), "t", "r", None, r.copied, k).build(k))
        }
        let mut rt = rune::Runtime::new(Reply { text: "```\none\n```\n\nMore".into(), copied: None, dark: true }, view, (400.0, 800.0), rune::Env { system_dark: true, scale: 2.0 });
        rt.frame(0.0);
        let says = |rt: &mut rune::Runtime<Reply>| rt.elements().into_iter().filter_map(|e| e.text).filter(|t| ["Copy", "Copied"].contains(&t.as_str())).collect::<Vec<_>>();
        // Markdown keys the frame by its block, `b0`.
        let fill = |rt: &mut rune::Runtime<Reply>| rt.elements().into_iter().find(|e| e.key.as_deref() == Some("b0")).expect("the block shows").fill;
        assert_eq!(says(&mut rt), ["Copy"]);
        let dark = fill(&mut rt);
        // Each change comes with more of the reply, so the block above the tail is one a cache would keep.
        rt.update(|r, _| {
            r.text.push_str(" words");
            r.copied = Some("r#code0");
        });
        rt.frame(1.0);
        assert_eq!(says(&mut rt), ["Copied"]);
        rt.update(|r, _| {
            r.text.push_str(" and more");
            r.dark = false;
        });
        rt.frame(1.0);
        assert_ne!(fill(&mut rt), dark, "the block takes the light theme's fill");
    }

    #[test]
    fn a_pressed_file_link_asks_for_the_file_and_not_the_browser() {
        fn view(_: &Comet, _: &mut rune::Cx<Comet>) -> rune::El {
            let k = theme::kit(true);
            let words = interactive(document("[here](src/my%20foo.ts#L4)"), "t", "r", None, None, k).build(k);
            let preview = interactive(Markdown::new("[beside](b.md) and [root](/abs/c.md)"), "t", "p", Some("/code/x/docs"), None, k).build(k);
            col().size(400.0, 800.0).child(words).child(preview)
        }
        let mut s = Comet::default();
        s.take_tabs(vec![crate::protocol::TabInfo::test("t", "/code/x")], Some("t".into()));
        let mut rt = rune::Runtime::new(s, view, (400.0, 800.0), rune::Env { system_dark: true, scale: 2.0 });
        rt.frame(0.0);
        for (link, path) in [("src/my%20foo.ts#L4", "src/my foo.ts"), ("b.md", "/code/x/docs/b.md"), ("/abs/c.md", "/abs/c.md")] {
            let _ = rt.state.sent();
            press(&mut rt, link);
            let asked: Vec<_> = rt.state.sent().into_iter().filter(|m| m["type"] == "file.find").map(|m| m["path"].clone()).collect();
            assert_eq!(asked, [path]);
        }
        assert!(rt.state.toasts.messages().is_empty());
    }

    #[test]
    fn a_growing_reply_links_as_a_whole_one_does() {
        let text = "# See `a/b.ts`\n\nOne `c/d.ts:2` and\n`e/f.ts`.\n\n- ```js\n  `g/h.ts`\n  ```\n- `i/j.ts`\n\n  more `k/l.ts`\n\n> `m/n.ts`\n\n    `o/p.ts`\n\n| a |\n|---|\n| `q/r.ts` |\n\nEnd [`s/t.ts`][x].\n\n[x]: https://x.dev\n\nAfter `u/v.ts` **`w/x.ts`** ü.";
        // A list may start right under a line, which here ends in a character of several bytes.
        let list = "Tests pass ✅\n- `y/z.ts` and `y/w.ts`";
        for (text, step) in [text, list].into_iter().flat_map(|text| [1, 7, 40].map(|step| (text, step))) {
            let parts: Vec<&str> = (1..=text.len()).step_by(step).filter_map(|end| text.get(..end)).collect();
            let grown: Vec<String> = parts.iter().map(|part| link_file_names(part, true)).collect();
            for (part, grown) in parts.iter().zip(grown) {
                LINKED.take();
                assert_eq!(grown, link_file_names(part, true), "{part:?}");
            }
            LINKED.take();
        }
        assert!(link_file_names(text, false).contains("[`s/t.ts`][x]"), "a link defined after it stays whole");
    }

    #[test]
    fn a_link_that_arrives_shows_no_brackets_around_its_code() {
        for text in ["[`a/b.ts`", "[`a/b.ts` and", "[`a/b.ts`]", "[`a/b.ts`](src/a"] {
            assert_eq!(link_file_names(text, true), text);
        }
        assert!(link_file_names("[x] `a/b.ts`", true).contains(FILE_SCHEME), "the brackets before it are closed");
        assert!(link_file_names("[`a/b.ts`] is", true).contains(FILE_SCHEME), "it is no link");
        assert!(link_file_names("Done ✅\n`a/b.ts`", true).contains(FILE_SCHEME), "the line before it is no part of a link");
    }

    #[test]
    fn a_growing_reply_parses_only_its_last_block_again() {
        LINKED.take();
        // Marks what was linked before, which a new parse would not show.
        let mark = || LINKED.with_borrow_mut(|last| last.as_mut().map(|l| l.out = l.out.to_uppercase()));
        link_file_names("One\n\nTwo", true);
        mark();
        assert_eq!(link_file_names("One\n\nTwo", true), "ONE\n\nTWO", "the same text is not parsed again");
        assert_eq!(link_file_names("One\n\nTwo more", true), "ONE\n\nTwo more");
        assert_eq!(link_file_names("One\n\nTwo more", false), "One\n\nTwo more", "a whole text is parsed in full");
        LINKED.take();
    }

    #[test]
    fn a_fence_closes_only_on_a_bare_run_as_long_as_its_opener() {
        let linked = |text: &str| link_file_names(text, false).matches("comet-file:").count();
        assert_eq!(linked("````md\n```ruby\n`src/a.ts`\n```\n`src/b.ts`\n````\n`src/c.ts`"), 1);
        assert_eq!(linked("```\n```ruby\n`src/a.ts`\n```\n`src/b.ts`"), 1);
        assert_eq!(linked("~~~\n```\n`src/a.ts`\n~~~\n`src/b.ts`"), 1);
    }

    #[test]
    fn a_growing_reply_keeps_references_to_earlier_link_definitions() {
        LINKED.take();
        let first = "[1]: https://example.com\n\nIntro paragraph.\n\n";
        let full = "[1]: https://example.com\n\nIntro paragraph.\n\nSee [`src/a.ts`][1] now.";
        let _ = link_file_names(first, true);
        let streamed = link_file_names(full, true);
        LINKED.take();
        assert_eq!(streamed, link_file_names(full, false));
        assert!(streamed.contains("[`src/a.ts`][1]"));
        assert!(!streamed.contains(FILE_SCHEME));
    }

    #[test]
    fn inline_code_naming_a_file_becomes_a_link() {
        assert_eq!(link_file_names("See `src/login.ts:12` and `parse`.", false), "See [login.ts · L12](<comet-file:src/login.ts:12>) and `parse`.");
        assert_eq!(link_file_names("```\n`src/a.ts`\n```", false), "```\n`src/a.ts`\n```");
    }
}
