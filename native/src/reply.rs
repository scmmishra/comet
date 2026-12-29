use crate::shell::Comet;
use crate::theme;
use rune_markdown::{Event, Options, Parser, Tag, TagEnd};
use rune::{PillStyle, Tx, col, row, text};
use rune_kit::markdown::{InputEdit, InputTransform};
use rune_kit::{Kit, Markdown};

const FILE_SCHEME: &str = "comet-file:";
const MARKDOWN: Options = Options::ENABLE_STRIKETHROUGH.union(Options::ENABLE_TABLES).union(Options::ENABLE_TASKLISTS);
const LABEL_MARKS: &str = "\\`*_<>&~!|";
const NUMBERED: [&str; 3] = ["tel", "sms", "localhost"];
const IMAGE_EXTENSIONS: [&str; 7] = ["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico"];

#[derive(Clone, Debug, PartialEq)]
pub struct FileReference {
    pub path: String,
    pub line: Option<u32>,
}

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
    if line.is_none() && !has_extension(basename(path)) {
        return None;
    }
    Some(FileReference { path: path.to_owned(), line })
}

pub fn file_label(reference: &FileReference) -> String {
    let name = basename(&reference.path);
    match reference.line {
        Some(line) => format!("{name} · L{line}"),
        None => name.to_owned(),
    }
}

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

fn has_version_suffix(name: &str) -> bool {
    let b = name.as_bytes();
    (0..b.len().saturating_sub(2)).any(|i| b[i].is_ascii_digit() && b[i + 1] == b'.' && b[i + 2].is_ascii_digit() && !name[i + 2..].contains('.'))
}

fn is_hostname(segment: &str) -> bool {
    const TOP: [&str; 13] = ["com", "org", "net", "io", "dev", "app", "ai", "co", "sh", "me", "gg", "so", "edu"];
    let lower = segment.to_ascii_lowercase();
    lower.rsplit_once('.').is_some_and(|(name, top)| TOP.contains(&top) && !name.is_empty() && name.split('.').all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')))
}

pub fn image_path(source: &str) -> Option<String> {
    let path = linked_file(source)?.path;
    let extension = path.rsplit('/').next()?.rsplit_once('.')?.1.to_ascii_lowercase();
    ((path.starts_with('/') || path.starts_with("~/")) && IMAGE_EXTENSIONS.contains(&extension.as_str())).then_some(path)
}

pub fn linked_file(target: &str) -> Option<FileReference> {
    if let Some(named) = target.strip_prefix(FILE_SCHEME) {
        let (path, line) = split_position(named);
        return Some(FileReference { path: decoded(path), line });
    }
    let (local, path) = match target.strip_prefix("file://") {
        Some(rest) => (true, rest.strip_prefix("localhost").unwrap_or(rest)),
        None => (false, target),
    };
    let (path, fragment) = path.rsplit_once('#').filter(|(_, fragment)| !fragment.contains('/')).unwrap_or((path, ""));
    let (path, line) = split_position(without_range_end(path));
    let line = line.or_else(|| line_fragment(fragment));
    if path.is_empty() || path.starts_with("//") || (local && !path.starts_with('/')) || (!local && !is_path(path, line)) {
        return None;
    }
    Some(FileReference { path: decoded(path), line })
}

fn is_path(target: &str, line: Option<u32>) -> bool {
    let first = target.split('/').next().unwrap_or(target);
    if first.contains(':') || target.starts_with('?') {
        return false;
    }
    if target.contains('/') {
        return !is_hostname(first) && !target.ends_with('/');
    }
    let host = is_hostname(target) && !target.ends_with(".sh");
    !host && !target.contains('@') && !(line.is_some() && NUMBERED.contains(&target))
}

fn without_range_end(target: &str) -> &str {
    match target.rsplit_once('-') {
        Some((start, end)) if !end.is_empty() && end.bytes().all(|b| b.is_ascii_digit()) && split_position(start).1.is_some() => start,
        _ => target,
    }
}

fn line_fragment(fragment: &str) -> Option<u32> {
    let digits = fragment.strip_prefix('L')?;
    digits[..digits.find(|c: char| !c.is_ascii_digit()).unwrap_or(digits.len())].parse().ok()
}

fn decoded(target: &str) -> String {
    crate::opening::percent_decoded(target).unwrap_or_else(|| target.to_owned())
}

fn file_link(reference: &FileReference) -> String {
    let mut out = String::from("[");
    for c in file_label(reference).chars() {
        match c {
            // rune-kit reads `\[` as the start of math, so `\[id\]` would keep its backslashes.
            '[' => out.push_str("&#91;"),
            ']' => out.push_str("&#93;"),
            _ => {
                if LABEL_MARKS.contains(c) {
                    out.push('\\');
                }
                out.push(c);
            }
        }
    }
    out.push_str("](<");
    out.push_str(FILE_SCHEME);
    for c in reference.path.chars() {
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

/// Turns inline code that names a file into a link to it. In an `arriving` text, code in the last line that may
/// still become part of a link stays as it is.
fn file_links(arriving: bool) -> InputTransform {
    InputTransform::new(move |text| file_link_edits(text, arriving)).key(arriving)
}

fn file_link_edits(text: &str, arriving: bool) -> Vec<InputEdit> {
    let last_line_start = if arriving { text.rfind('\n').map_or(0, |at| at + 1) } else { text.len() };
    let last_line_has_bracket = text[last_line_start..].contains('[');
    let mut links = 0usize;
    let mut edits = Vec::new();
    for (event, range) in Parser::new_ext(text, MARKDOWN).into_offset_iter() {
        match event {
            Event::Start(Tag::Link { .. } | Tag::Image { .. }) => links += 1,
            Event::End(TagEnd::Link | TagEnd::Image) => links -= 1,
            Event::Code(code) if links == 0 && !(last_line_has_bracket && range.start >= last_line_start && may_become_link(text, &range)) => {
                edits.extend(file_reference(&code).map(|reference| InputEdit::new(range, file_link(&reference))));
            }
            _ => {}
        }
    }
    edits
}

fn may_become_link(text: &str, code: &std::ops::Range<usize>) -> bool {
    let after = &text[code.end..];
    let after = &after[after.find(['[', ']', '\n']).unwrap_or(after.len())..];
    let open = after.is_empty() || after == "]" || after.strip_prefix("](").is_some_and(|target| !target.contains([')', '\n']));
    let line = &text[text[..code.start].rfind('\n').map_or(0, |at| at + 1)..code.start];
    open && line.rfind('[').is_some_and(|at| !line[at..].contains(']'))
}

pub fn document(text: &str) -> Markdown {
    prose(text).input_transform(file_links(false))
}

pub fn arriving(text: &str) -> Markdown {
    prose(text).input_transform(file_links(true)).streaming(true)
}

pub fn find(text: &str, done: bool, query: &str) -> Vec<Vec<std::ops::Range<usize>>> {
    let dialect = rune_kit::markdown::Dialect::new().hard_breaks(true);
    Markdown::find_with_transform(text, query, rune_kit::markdown::Case::Folded(rune_kit::search::Fold::default()), dialect, &file_links(!done))
}

fn prose(text: &str) -> Markdown {
    Markdown::new(text).hard_breaks(true).scroll_wide(true)
}

pub fn outside(text: &str) -> Markdown {
    prose(text).on_link_tx(open_link)
}

pub fn copied_for<'a>(copied: Option<&'a str>, id: &str) -> Option<&'a str> {
    copied.filter(|k| k.strip_prefix(id).is_some_and(|rest| rest.is_empty() || rest.starts_with('#')))
}

/// Opens a link the user pressed. A server on this Mac opens in the pane, and any other address in the user's browser.
pub fn open_link(s: &mut Comet, url: &str, tx: &mut Tx) {
    match s.workspace.active.clone().filter(|_| crate::address::is_loopback(url)) {
        Some(tab) => s.open_address(&tab, url),
        None => open_outside(s, url, tx),
    }
}

pub fn open_outside(s: &mut Comet, url: &str, tx: &mut Tx) {
    if let Err(e) = tx.open_url(url) {
        s.toasts.show(e.to_string(), true);
    }
}

pub fn interactive(markdown: Markdown, tab: &str, id: &str, folder: Option<&str>, copied: Option<&str>, k: &Kit) -> Markdown {
    let link_key = (tab, folder);
    let (tab, folder) = (tab.to_owned(), folder.map(str::to_owned));
    let (id, copied) = (id.to_owned(), copied.map(str::to_owned));
    let ink = k.c.text_faint;
    let hover = k.c.hover;
    let text_base = k.c.text_base;
    let surface = theme::code_fill(k.dark);
    let accent = k.c.text_accent;
    let soft = theme::accent_soft(k.dark);
    let chip = PillStyle::new().fg(accent).bg(soft);
    markdown
        .link_pill(move |url| linked_file(url).map(|file| (chip, crate::icons::file_image(&file.path, accent))))
        .link_pill_key([accent, soft].map(|c| [c.r, c.g, c.b, c.a].map(f32::to_bits)))
        .link_help(|url| linked_file(url).map(|file| file.line.map_or_else(|| file.path.clone(), |line| format!("{}:{line}", file.path))))
        .on_link_tx(move |s: &mut Comet, url: &str, tx: &mut Tx| match linked_file(url) {
            Some(FileReference { path, line }) => match &folder {
                Some(folder) if !path.starts_with(['/', '~']) => s.open_named_file(&tab, &format!("{folder}/{path}"), line),
                _ => s.open_named_file(&tab, &path, line),
            },
            None => open_link(s, url, tx),
        })
        // Without a key, each word that arrives rebuilds every settled block with a link in it.
        .on_link_key(link_key)
        .link_help_key(())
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
                .on_press(move |s: &mut Comet, tx: &mut Tx| {
                    tx.copy(source.clone());
                    s.copied.copy(&copy_key, tx);
                })
                .child(text(if done { "Copied" } else { "Copy" }).font(theme::text(11.0)).color(if done { text_base } else { ink }))
                .group_color(text_base);
            let header = row().w_full().gap(8.0).items_center().pt(6.0).pr(6.0).pl(12.0).children(frame.language.map(|l| text(l.to_owned()).font(theme::text(11.0)).color(ink))).child(row().grow(1.0)).child(copy);
            col().key(key).w_full().radius(10.0).clip_rounded(10.0).fill(surface).child(header).child(card)
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use rune_kit::markdown::Block;

    #[test]
    fn a_replys_image_is_an_image_path_by_its_absolute_or_home_path_whether_or_not_it_is_here() {
        assert_eq!(image_path("/nowhere/shot%20one.PNG").as_deref(), Some("/nowhere/shot one.PNG"));
        assert_eq!(image_path("file:///nowhere/shot.png").as_deref(), Some("/nowhere/shot.png"));
        assert_eq!(image_path("~/Desktop/shot.webp").as_deref(), Some("~/Desktop/shot.webp"));
        for other in ["/nowhere/notes.txt", "/nowhere/png", "/nowhere.d/shot", "shot.png", "./shot.png", "src/shot.png", "https://example.com/a.png", "//example.com/a.png", "file://example.com/a.png"] {
            assert_eq!(image_path(other), None, "{other}");
        }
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
        drawn(&rune_kit::markdown::parse_with_transform(text, rune_kit::markdown::Dialect::default(), &file_links(false)))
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
        let fill = |rt: &mut rune::Runtime<Reply>| rt.elements().into_iter().find(|e| e.key.as_deref() == Some("r#code0")).expect("the block shows").fill;
        assert_eq!(says(&mut rt), ["Copy"]);
        let dark = fill(&mut rt);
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

    fn linked(text: &str, arriving: bool) -> String {
        let mut out = text.to_owned();
        for edit in file_link_edits(text, arriving).into_iter().rev() {
            out.replace_range(edit.range, &edit.replacement);
        }
        out
    }

    fn draws(parts: &[&str]) -> Vec<Vec<(Option<String>, Option<String>)>> {
        let view = |text: &String, _: &mut rune::Cx<String>| {
            let k = theme::kit(true);
            col().size(400.0, 2000.0).child(interactive(arriving(text), "t", "r", None, None, k).build(k))
        };
        let mut rt = rune::Runtime::new(String::new(), view, (400.0, 2000.0), rune::Env { system_dark: true, scale: 2.0 });
        let mut shown = Vec::new();
        for (at, part) in parts.iter().enumerate() {
            let part = part.to_string();
            rt.update(move |text, _| *text = part);
            rt.frame(at as f64);
            shown.push(rt.elements().into_iter().filter(|e| e.text.is_some() || e.role == "link").map(|e| (e.key, e.text)).collect());
        }
        shown
    }

    #[test]
    fn a_growing_reply_links_as_a_whole_one_does() {
        let text = "# See `a/b.ts`\n\nOne `c/d.ts:2` and\n`e/f.ts`.\n\n- ```js\n  `g/h.ts`\n  ```\n- `i/j.ts`\n\n  more `k/l.ts`\n\n> `m/n.ts`\n\n    `o/p.ts`\n\n| a |\n|---|\n| `q/r.ts` |\n\nEnd [`s/t.ts`][x].\n\n[x]: https://x.dev\n\nAfter `u/v.ts` **`w/x.ts`** ü.";
        let list = "Tests pass ✅\n- `y/z.ts` and `y/w.ts`";
        let defined_first = "[1]: https://example.com\n\nIntro paragraph.\n\nSee [`src/a.ts`][1] now.";
        for text in [text, list, defined_first] {
            let parts: Vec<&str> = (1..=text.len()).step_by(7).chain([text.len()]).filter_map(|end| text.get(..end)).collect();
            for (part, grown) in parts.iter().zip(draws(&parts)) {
                // Rune keeps what it parsed for each thread, so a new one parses the whole text.
                let whole = std::thread::scope(|scope| scope.spawn(|| draws(&[part]).remove(0)).join()).expect("it draws");
                assert_eq!(grown, whole, "{part:?}");
            }
        }
        assert!(linked(text, false).contains("[`s/t.ts`][x]"), "a link defined after it stays whole");
        assert!(linked(defined_first, true).contains("[`src/a.ts`][1]"), "and so does one defined before it");
    }

    #[test]
    fn a_link_that_arrives_shows_no_brackets_around_its_code() {
        for text in ["[`a/b.ts`", "[`a/b.ts` and", "[`a/b.ts`]", "[`a/b.ts`](src/a"] {
            assert_eq!(linked(text, true), text);
        }
        assert!(linked("[x] `a/b.ts`", true).contains(FILE_SCHEME), "the brackets before it are closed");
        assert!(linked("[`a/b.ts`] is", true).contains(FILE_SCHEME), "it is no link");
        assert!(linked("Done ✅\n`a/b.ts`", true).contains(FILE_SCHEME), "the line before it is no part of a link");
    }

    #[test]
    fn a_fence_closes_only_on_a_bare_run_as_long_as_its_opener() {
        let links = |text: &str| linked(text, false).matches(FILE_SCHEME).count();
        assert_eq!(links("````md\n```ruby\n`src/a.ts`\n```\n`src/b.ts`\n````\n`src/c.ts`"), 1);
        assert_eq!(links("```\n```ruby\n`src/a.ts`\n```\n`src/b.ts`"), 1);
        assert_eq!(links("~~~\n```\n`src/a.ts`\n~~~\n`src/b.ts`"), 1);
    }

    #[test]
    fn inline_code_naming_a_file_becomes_a_link() {
        assert_eq!(linked("See `src/login.ts:12` and `parse`.", false), "See [login.ts · L12](<comet-file:src/login.ts:12>) and `parse`.");
        assert_eq!(linked("```\n`src/a.ts`\n```", false), "```\n`src/a.ts`\n```");
    }
}
