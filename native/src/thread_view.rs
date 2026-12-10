//! A tab's thread: rows down the thread's lane, each kept
//! by `memo` while nothing it shows changes, and mounted only while on screen.

use crate::diff::{LineKind, line_diff};
use crate::format;
use crate::protocol::{HandoffEnd, StepKind, ThreadItem, ThreadRow, VisualPart};
use crate::shell::Comet;
use crate::theme;
use crate::cards::Lane;
use crate::threads::Thread;
use rune::{Color, El, GrowthSpec, Icon, Link, ScrollSpec, Span, Tx, col, el, icon, memo, row, text};
use rune_kit::{ButtonVariant, CopyButton, Highlight, IconButton, IconButtonVariant, Kit, Menu, MenuItem, Placement, Spinner};
use rune_theme_opencode::icons as ic;
use std::borrow::Cow;
use std::hash::{DefaultHasher, Hash, Hasher};

/// The thread's column, Comet's `--container-column`.
pub const COLUMN: f32 = 720.0;
/// The lane keeps this far from the session's sides, Comet's `--lane-edge`.
pub const LANE_EDGE: f32 = 16.0;
/// The lane's padding on each side, Comet's `px-6`.
const LANE_PADDING: f32 = 24.0;
/// The space between rows, Comet's `gap-3.5`.
const ROW_GAP: f32 = 14.0;
/// Above the first row, Comet's `pt-2.5`.
const LANE_TOP: f32 = 10.0;
/// A first guess at a row's height, before it is measured.
const ROW_ESTIMATE: f32 = 64.0;
/// A message's bubble takes at most this share of the row, `max-w-[80%]`.
const BUBBLE_SHARE: f32 = 0.8;
/// A message's bubble's padding on each side, `px-3.5`.
const BUBBLE_PAD_X: f32 = 14.0;
/// Rows of steps: `h-6`.
const STEP_HEIGHT: f32 = 24.0;
/// Icons beside steps, which ask for `size-[14px]` and draw at Comet's 15 points.
const STEP_ICON: f32 = crate::icons::SIZE;
/// The working head's spinner, `size-[14px]`. It is a Spinner, not an `<Icon>`, so its size class holds.
const SPINNER: f32 = 14.0;
/// A step's detail sits under its label, past the icon: `pl-[22px]`.
const DETAIL_INDENT: f32 = 22.0;
/// A step list scrolls past this height, `max-h-[min(18rem,50dvh)]`.
const STEP_LIST_MAX: f32 = 288.0;
/// Tool output scrolls past this height, `max-h-64`.
const OUTPUT_MAX: f32 = 256.0;
/// An edit's lines scroll past this height, `max-h-80`.
const EDIT_MAX: f32 = 320.0;
/// An image in a message fits this box, `max-w-[240px] max-h-48`.
const MESSAGE_IMAGE: [f32; 2] = [crate::images::ATTACHED_POINTS, 192.0];
/// The space between a visual's title and its parts.
const VISUAL_GAP: f32 = 10.0;
/// Boxes in the thread, `rounded-2xl`.
const BOX_RADIUS: f32 = 10.0;
/// A message's bubble, `rounded-3xl`.
const BUBBLE_RADIUS: f32 = 12.0;
/// The mark above a message sent into a running turn, once the agent took it in.
const STEERED: &str = "Steered";
/// The mark above a steered message the agent has not taken in yet, such as while a tool runs.
const STEER_WAITING: &str = "Waiting to steer";

const ICON_BY_KIND: [(StepKind, &Icon); 7] = [
    (StepKind::Thought, &ic::OUTLINE_BRAIN),
    (StepKind::Command, &ic::OUTLINE_CONSOLE),
    (StepKind::Edit, &ic::EDIT),
    (StepKind::Read, &ic::OUTLINE_EYE),
    (StepKind::Search, &ic::MAGNIFYING_GLASS),
    (StepKind::Web, &ic::GLOBE),
    (StepKind::Other, &ic::CODE_SLASH),
];

fn kind_icon(kind: StepKind) -> &'static Icon {
    ICON_BY_KIND.iter().find(|(k, _)| *k == kind).map_or(&ic::CODE_SLASH, |(_, i)| i)
}

/// What a row draws from: the window's state, the tab's thread and the theme.
struct Ctx<'a> {
    s: &'a Comet,
    tab: &'a str,
    thread: &'a Thread,
    k: &'a Kit,
    /// The thread's text size, from Appearance.
    size: f32,
    /// The widest a message's bubble grows: 80% of the row inside the lane, so a narrow session's bubble
    /// stays in its lane.
    bubble_max: f32,
    /// The wall clock, in milliseconds since the epoch, which says whether a message's time is today's.
    now: f64,
}

impl Ctx<'_> {
    fn open(&self, id: &str) -> bool {
        self.thread.open.contains(id)
    }

    fn toggle(&self, id: &str) -> impl Fn(&mut Comet, &mut rune::Tx) + 'static {
        let (tab, id) = (self.tab.to_owned(), id.to_owned());
        move |s: &mut Comet, _| s.threads.toggle(&tab, &id)
    }

    fn small(&self, words: impl Into<String>) -> El {
        text(words).font(crate::theme::text(13.0))
    }
}

/// The thread of `tab`, scrolling, and staying at the end while it grows unless the user scrolled up.
pub fn thread(s: &Comet, tab: &str, dark: bool, lane: Option<Lane>) -> El {
    let Some(thread) = s.threads.get(tab) else { return el().grow(1.0) };
    let list = col()
        .key("rows")
        .w_full()
        .pt(LANE_TOP)
        .growth(GrowthSpec::default())
        .selection_group(true)
        .virtual_rows(
            thread.rows.len(),
            ROW_ESTIMATE,
            |s: &Comet, i| Cow::Owned(active_thread(s).map_or_else(String::new, |t| t.rows[i].id().to_owned())),
            move |s: &Comet, i| lane_row(s, i, dark, lane),
        )
        .virtual_rows_version(thread.rows_version)
        // `rows_version` moves unless the rows only grow at the end, so a new row reads only its own key.
        .virtual_rows_append_only()
        // The minimap darkens the marks of the turns on screen. The view runs again only when those change.
        .on_visible_rows(|s: &mut Comet, rows| {
            let Some(tab) = s.workspace.active.clone().filter(|tab| s.threads.get(tab).is_some()) else { return false };
            let thread = s.threads.get_mut(&tab);
            thread.place.visible = thread.rows.get(rows.clone()).into_iter().flatten().map(|row| row.id().to_owned()).collect();
            s.minimap.shows(thread, rows)
        });
    let key = format!("thread-{tab}");
    let at_tab = tab.to_owned();
    let mount_tab = tab.to_owned();
    let k = theme::kit(dark);
    // The core makes the rows and knows no thread's name, so the line that names a fork's source sits above them.
    let forked = s.workspace.tab(tab).and_then(|info| crate::lineage::forked_line(s, info, k)).map(|line| in_lane(line.px(LANE_PADDING).pt(LANE_TOP), lane));
    let scroll = col().key(key.clone()).w_full().h_full().scroll(ScrollSpec { stick_bottom: true }).on_at_bottom(move |s: &mut Comet, at| s.threads.get_mut(&at_tab).away_from_end = !at)
        .drawn_rect_into(&thread.place.view)
        .on_mount(move |s: &mut Comet, tx: &mut Tx| land(s, &mount_tab, tx))
        .children(forked)
        .child(list);
    col().w_full().grow(1.0).min_h(0.0).child(scroll).children(thread.away_from_end.then(|| scroll_to_end(&key, k))).children(crate::thread_find::bar(s, tab, k).map(|bar| crate::thread_find::over_lane(bar, lane)))
}

/// Shows a thread where the user left it, as its tab comes to the front. It is drawn for the first time there.
fn land(s: &Comet, tab: &str, tx: &mut Tx) {
    match s.threads.get(tab).and_then(Thread::left_at) {
        Some((row, at)) => tx.scroll_key_to(row_key(tab, row), at),
        None => tx.live_only(),
    }
}

/// The key path of a row of `tab`'s thread, for a scroll to it.
pub fn row_key(tab: &str, row: &str) -> String {
    format!("thread-{tab}/rows/{row}")
}

/// A message the user sends brings the active thread to its end, even from far
/// up, and the thread follows the end again. True when it scrolled.
pub fn poll(s: &mut Comet, tx: &mut Tx) -> bool {
    let Some(tab) = s.workspace.active.clone() else { return false };
    let sent = s.threads.get(&tab).is_some() && s.threads.get_mut(&tab).take_sent();
    if sent {
        tx.scroll_to_bottom_instant(format!("thread-{tab}"));
    }
    s.thread_find_on() | sent
}

/// Keeps the thread's end on the composer as the composer grows, such as by a line or a queued message. Rune
/// would glide the end up after it, and the composer would cover the last row meanwhile. Room the composer
/// gives up stays for the row a sent message becomes, as Rune keeps it.
pub fn make_room(s: &mut Comet, tab: &str, height: f32, tx: &mut Tx) {
    let before = if s.threads.get(tab).is_some() { std::mem::replace(&mut s.threads.get_mut(tab).composer_height, height) } else { 0.0 };
    // A composer that just appeared has no room to make.
    if before > 0.0 && height > before { tx.follow_edge() } else { tx.live_only() }
}

/// After T3 Code: a pill above the composer once the end of the thread is out of view.
fn scroll_to_end(thread_key: &str, k: &Kit) -> El {
    let key = thread_key.to_owned();
    let pill = row()
        .key("scroll-to-end")
        .h(28.0)
        .gap(6.0)
        .items_center()
        .px(12.0)
        .radius(14.0)
        .fill(k.c.layer_01.alpha(0.9))
        .border(1.0, k.c.border_base)
        .role("button")
        .on_press_tx(move |_: &mut Comet, tx| tx.scroll_to_bottom(key.clone()))
        .child(icon(&ic::CHEVRON_DOWN, crate::icons::SIZE).color(k.c.text_muted))
        .child(text("Scroll to end").font(crate::theme::text(12.0)).color(k.c.text_muted));
    row().pin(Some(0.0), None, Some(0.0), Some(8.0)).justify_center().child(k.elevate(pill, &k.elevation.md))
}

/// Places `content` in the thread's lane: where the session's width puts it, or centred before the width is known.
pub fn in_lane(content: El, lane: Option<Lane>) -> El {
    match lane {
        Some(lane) => row().w_full().child(content.w(lane.width).ml(lane.left)),
        None => col().w_full().items_center().px(LANE_EDGE).child(content.max_w(COLUMN)),
    }
}

fn active_thread(s: &Comet) -> Option<&Thread> {
    s.workspace.active.as_deref().and_then(|tab| s.threads.get(tab))
}

/// One row in the lane, rebuilt only when what it shows changes.
fn lane_row(s: &Comet, i: usize, dark: bool, lane: Option<Lane>) -> El {
    let (Some(tab), Some(thread)) = (s.workspace.active.as_deref(), active_thread(s)) else { return el() };
    let k = theme::kit(dark);
    let row_width = lane.map_or(COLUMN, |l| l.width.min(COLUMN)) - 2.0 * LANE_PADDING;
    let c = Ctx { s, tab, thread, k, size: s.account.text_size(), bubble_max: row_width.max(0.0) * BUBBLE_SHARE, now: format::now_ms() };
    let r = &thread.rows[i];
    let mut h = DefaultHasher::new();
    (version(&c, r), lane.map(|l| (l.left.to_bits(), l.width.to_bits()))).hash(&mut h);
    memo(r.id().to_owned(), h.finish(), || {
        let content = col().w_full().px(LANE_PADDING).pb(ROW_GAP).drawn_rect_into(&thread.place.row(r.id())).child(row_view(&c, r));
        in_lane(content, lane)
    })
}

/// What a row shows, hashed: its items' revisions, what is open, the working head's seconds and the look.
fn version(c: &Ctx, r: &ThreadRow) -> u64 {
    let mut h = DefaultHasher::new();
    theme::look_key(c.k, c.s.account.color_theme(), c.size).hash(&mut h);
    hash_row(c, r, &mut h);
    h.finish()
}

fn hash_row(c: &Ctx, r: &ThreadRow, h: &mut DefaultHasher) {
    let open = |id: &str, h: &mut DefaultHasher| {
        let open = c.open(id);
        open.hash(h);
        open
    };
    match r {
        ThreadRow::Item { id } => {
            c.thread.revision(id).hash(h);
            open(id, h);
            if let Some(item) = c.thread.item(id) {
                hash_item(c, item, h);
            }
        }
        ThreadRow::Group { id, steps, live, summary } => {
            (live, summary).hash(h);
            open(id, h);
            for step in steps {
                c.thread.revision(step).hash(h);
                open(step, h);
            }
        }
        ThreadRow::Fold { id, rows, duration_ms, stopped } => {
            (duration_ms.map(f64::to_bits), stopped).hash(h);
            if open(id, h) {
                for inner in rows {
                    hash_row(c, inner, h);
                }
            }
        }
        ThreadRow::Working { since, .. } => since.map(|since| working_seconds(c.s.now_ms, since)).hash(h),
    }
}

/// When a message was sent, in words, which move on as the day does.
fn message_time(c: &Ctx, id: &str) -> Option<String> {
    match c.thread.item(id) {
        Some(ThreadItem::User { at, .. } | ThreadItem::Text { at, .. }) => at.map(|at| format::message_time(at, c.now)),
        _ => None,
    }
}

fn working_seconds(now: f64, since: f64) -> u64 {
    ((now - since) / 1000.0).max(0.0) as u64
}

fn row_view(c: &Ctx, r: &ThreadRow) -> El {
    match r {
        ThreadRow::Item { id } => c.thread.item(id).map_or_else(el, |item| item_view(c, item)),
        ThreadRow::Group { id, steps, live, summary } => group_view(c, id, steps, *live, summary),
        ThreadRow::Fold { id, rows, duration_ms, stopped } => fold_view(c, id, rows, *duration_ms, *stopped),
        ThreadRow::Working { since, .. } => working_view(c, *since),
    }
}

/// Hashes every piece of external state `item_view` reads beyond the item's own revision, `open(id)`, and `LookKey`.
/// Exhaustive over `ThreadItem` so adding a new variant forces declaring its memo inputs alongside `item_view`.
fn hash_item(c: &Ctx, item: &ThreadItem, h: &mut DefaultHasher) {
    match item {
        ThreadItem::User { self_started: true, .. } => {}
        ThreadItem::User { id, at, images, self_started: false, .. } => {
            at.map(|at| format::message_time_key(at, c.now)).hash(h);
            // An image takes its shape once it decodes.
            for index in 0..images.len() {
                c.thread.pictures.size(id, index).hash(h);
            }
            (c.s.copied.key() == Some(id.as_str())).hash(h);
            // A message's Rewind and Fork follow the session, whether the agent works, and whether a handoff came after the message.
            (c.thread.busy, c.thread.session_id.is_some(), c.s.tab_can(c.tab, "rewind"), c.s.tab_can(c.tab, "fork"), c.thread.before_handoff(id)).hash(h);
            crate::thread_find::hash_marks(c.s, c.tab, id, h);
        }
        ThreadItem::Text { id, at, .. } => {
            at.map(|at| format::message_time_key(at, c.now)).hash(h);
            c.thread.pictures.files_landed(id).hash(h);
            crate::reply::copied_for(c.s.copied.key(), id).hash(h);
            crate::thread_find::hash_marks(c.s, c.tab, id, h);
        }
        ThreadItem::Visual { id, .. } => {
            c.thread.pictures.files_landed(id).hash(h);
            crate::reply::copied_for(c.s.copied.key(), id).hash(h);
        }
        ThreadItem::Changes { id, .. } => {
            (c.thread.latest_changes() == Some(id.as_str())).hash(h);
        }
        ThreadItem::Permission { request_id, .. } => {
            c.s.threads.approval_menu.as_ref().is_some_and(|(t, r)| t == c.tab && r == request_id).hash(h);
        }
        ThreadItem::Compaction { .. }
        | ThreadItem::Handoff { .. }
        | ThreadItem::Error { .. }
        | ThreadItem::Notice { .. }
        | ThreadItem::Thinking { .. }
        | ThreadItem::Tool { .. }
        | ThreadItem::Result { .. }
        | ThreadItem::Question { .. } => {}
    }
}


fn item_view(c: &Ctx, item: &ThreadItem) -> El {
    let k = c.k;
    match item {
        // A turn the agent started itself opens with a line that says why, not a bubble.
        ThreadItem::User { text: words, self_started: true, .. } => row()
            .gap(8.0)
            .items_center()
            .child(icon(&ic::OUTLINE_CONSOLE, STEP_ICON).color(k.c.text_faint))
            .child(c.small(crate::format::one_line(words)).color(k.c.text_faint).truncate()),
        ThreadItem::User { text: words, steered, waiting, images, .. } => {
            // A steered message the agent has not taken in yet says so, so it does not read as delivered.
            let mark = if *waiting { STEER_WAITING } else { STEERED };
            let steered = steered.then(|| {
                row().gap(4.0).items_center().child(icon(&ic::ARROW_UP_RIGHT, crate::icons::SIZE).color(k.c.text_faint)).child(text(mark).font(crate::theme::text(12.0)).color(k.c.text_faint))
            });
            // The text shrinks and wraps inside the bubble's cap, as `w-fit max-w-[80%]` lays it out.
            let bubble = el().max_w(c.bubble_max).min_w(0.0).fill(k.c.layer_02).radius(BUBBLE_RADIUS).px(BUBBLE_PAD_X).py(9.0).child(
                with_links(
                    text(words.clone())
                        .text_highlights(find_marks(c, item.id()).into_iter().flat_map(|(ranges, current)| ranges.into_iter().map(move |r| find_mark(k.find_highlight(r, current), current))))
                        .wrap_anywhere()
                        .shrink()
                        .min_w(0.0)
                        .font(theme::thread_text(k, c.size))
                        .color(k.c.text_base)
                        .selectable(true)
                        .selection_color(k.selection()),
                    words,
                    k.c.text_base,
                ),
            );
            let pictures = (!images.is_empty()).then(|| row().gap(8.0).wrap().justify_end().max_w(c.bubble_max).children(images.iter().enumerate().map(|(index, image)| message_image(c, item.id(), index, image))));
            col()
                .w_full()
                .items_end()
                .gap(4.0)
                .hover_group()
                .children(steered)
                .children(pictures)
                .children((!words.is_empty()).then_some(bubble))
                .child(message_meta(c, item.id(), words, message_actions(c, item.id(), words, images).into_iter().flatten()))
        }
        // Markdown makes its own selection group. Leaving it joins its texts to the thread's, so a drag crosses messages.
        ThreadItem::Text { text: words, done, interrupted, .. } => {
            let copied = c.s.copied.key();
            let document = if *done { crate::reply::document(words) } else { crate::reply::arriving(words) };
            let document = document.images(reply_images(c, item.id()));
            let marks = find_marks(c, item.id()).into_iter().map(|(ranges, current)| (ranges, if current { Highlight::current().key(crate::thread_find::CURRENT) } else { Highlight::new() }));
            let reply = crate::reply::interactive(document, c.tab, item.id(), None, copied, k).highlights(marks).style(theme::markdown(k, c.size)).selectable(true).build(k).selection_group(false);
            // A reply a steered message cut short says so, so it does not read as the whole answer.
            let cut = interrupted.then(|| text("Cut short by your message").font(crate::theme::text(12.0)).color(k.c.text_faint));
            // A reply still streaming has nothing final to copy.
            col().w_full().gap(4.0).hover_group().child(reply).children(cut).children(done.then(|| message_meta(c, item.id(), words, [])))
        }
        ThreadItem::Compaction { status, pre_tokens, post_tokens, error, .. } => compaction_view(c, status, *pre_tokens, *post_tokens, error.as_deref()),
        ThreadItem::Handoff { from, to, .. } => handoff_view(c, from, to),
        ThreadItem::Error { message, .. } => error_view(c, message),
        ThreadItem::Notice { text: words, warning, .. } => {
            let (mark, color) = if *warning { (&ic::WARNING, k.c.warning.fg) } else { (&ic::INFO, k.c.text_faint) };
            row().w_full().gap(6.0).items_start().child(icon(mark, crate::icons::SIZE).color(color).mt(2.0)).child(c.small(words.clone()).color(color).wrap().shrink().min_w(0.0).selectable(true))
        }
        ThreadItem::Changes { id, files } => changes_view(c, id, files),
        ThreadItem::Visual { id, title, parts } => visual_view(c, id, title.as_deref(), parts),
        ThreadItem::Permission { request_id, kind, detail, reason, .. } => permission_view(c, request_id, kind, detail, reason.as_deref()),
        ThreadItem::Thinking { .. } | ThreadItem::Tool { .. } => step_view(c, item),
        // Results end turns and questions show in the composer. Neither draws in the thread.
        ThreadItem::Result { .. } | ThreadItem::Question { .. } => el(),
    }
}

/// The find bar's matches in an item, each with whether it is the current one.
fn find_marks(c: &Ctx, id: &str) -> Vec<(Vec<std::ops::Range<usize>>, bool)> {
    crate::thread_find::marks(c.s, c.tab, id)
}

/// A match in a message, keyed when it is the current one, so a step scrolls to it.
fn find_mark(mark: rune::TextHighlight, current: bool) -> rune::TextHighlight {
    if current { mark.key(crate::thread_find::CURRENT) } else { mark }
}

/// Loads the image files a reply shows, which the thread keeps.
fn reply_images(c: &Ctx, id: &str) -> impl Fn(&str) -> Option<rune::Image> + 'static {
    c.s.images.reply_loader(c.thread.pictures.files(id))
}

/// An error, in the danger colours. It is plain text, since an error can hold a stack trace or a JSON
/// body that Markdown would mangle.
fn error_view(c: &Ctx, message: &str) -> El {
    let k = c.k;
    let ink = k.c.danger.fg;
    let words = text(message.to_owned()).wrap().shrink().min_w(0.0).font(theme::thread_text(k, c.size)).color(ink).selectable(true);
    el().w_full().fill(k.c.danger.bg).radius(BOX_RADIUS).px(12.0).py(8.0).child(with_links(words, message, ink))
}

/// Plain text `words` that draws `message` with its bare links underlined in `ink`. A link opens in the
/// browser, as a reply's does.
fn with_links(words: El, message: &str, ink: Color) -> El {
    let links = format::bare_links(message);
    let words = words.spans(links.iter().map(|r| Span::new(r.start, r.end).underline(ink)).collect::<Vec<_>>());
    links.into_iter().fold(words, |words, r| words.link(Link::new(r.clone(), &message[r]))).on_link(crate::reply::open_link)
}

/// A message's copy button, its other `actions` and its time, after T3 Code. They stay hidden until the
/// message is hovered, so the thread reads as text.
fn message_meta(c: &Ctx, id: &str, words: &str, actions: impl IntoIterator<Item = El>) -> El {
    let k = c.k;
    let time = message_time(c, id).map(|time| text(time).font(crate::theme::text(12.0)).color(k.c.text_faint));
    let copied = c.s.copied.key() == Some(id);
    let (id, words) = (id.to_owned(), words.to_owned());
    let copy = CopyButton::new(words)
        .label("Copy message")
        .help("Copy")
        .copied_help("Copied")
        // OpenCode's check, in the button's own muted ink rather than the kit's green.
        .copied_icon(&ic::CHECK)
        .copied_color(k.c.icon_muted)
        .copied(copied)
        .on_copy(move |s: &mut Comet, tx| s.copied.copy(&id, tx))
        .build(k);
    row().h(24.0).gap(6.0).items_center().group_opacity(0.0, 1.0).child(copy).children(actions).children(time)
}

/// Rewind and Fork for a message the user sent, after T3 Code. Both need the session the agent keeps, and
/// an agent that can do them. A thread can rewind only while the agent is not working. A message sent before a
/// handoff went to the session of another agent, so it has neither.
fn message_actions(c: &Ctx, id: &str, words: &str, images: &[crate::protocol::ImageAttachment]) -> Option<Vec<El>> {
    c.thread.session_id.as_ref()?;
    if c.thread.before_handoff(id) {
        return None;
    }
    let k = c.k;
    let (tab, message) = (c.tab.to_owned(), id.to_owned());
    let (rewind_tab, rewind_message, rewind_words, rewind_images) = (tab.clone(), message.clone(), words.to_owned(), images.to_vec());
    let rewind = IconButton::new(&ic::PENCIL_LINE)
        .variant(IconButtonVariant::GhostMuted)
        .label("Rewind to this message")
        .help(if c.thread.busy { format!("Stop {} to rewind", c.s.agent_name(c.s.tab_agent(c.tab))) } else { "Rewind and edit".to_owned() })
        .disabled(c.thread.busy)
        .on_press(move |s: &mut Comet| s.ask_rewind(&rewind_tab, &rewind_message, &rewind_words, &rewind_images))
        .build(k);
    let fork = IconButton::new(&ic::FORK)
        .variant(IconButtonVariant::GhostMuted)
        .label("Fork from this message")
        .help("Fork from here")
        .on_press(move |s: &mut Comet| s.fork_from(&tab, &message))
        .build(k);
    let can = |feature: &str| c.s.tab_can(c.tab, feature);
    Some([can("rewind").then_some(rewind), can("fork").then_some(fork)].into_iter().flatten().collect())
}

/// An image sent with a message, at most `MESSAGE_IMAGE` wide and tall, in its own proportions.
fn message_image(c: &Ctx, message: &str, index: usize, image: &crate::protocol::ImageAttachment) -> El {
    let k = c.k;
    let Some((decoded, [w, h])) = c.thread.pictures.load(&c.s.images, message, index, image).and_then(|picture| Some((picture.clone(), picture.size()?))) else {
        return el().key(format!("picture-{index}")).size(MESSAGE_IMAGE[0], MESSAGE_IMAGE[1]).radius(BOX_RADIUS).fill(k.c.layer_02);
    };
    let scale = (MESSAGE_IMAGE[0] / w as f32).min(MESSAGE_IMAGE[1] / h as f32).min(1.0);
    let [w, h] = [w as f32 * scale, h as f32 * scale];
    el().key(format!("picture-{index}")).size(w, h).radius(BOX_RADIUS).clip_rounded(BOX_RADIUS).border(1.0, k.c.border_base).pixels(decoded.pixels())
}

/// The head of a running turn: how long the agent has worked on it, counted each second.
fn working_view(c: &Ctx, since: Option<f64>) -> El {
    let label = match since {
        Some(since) => format!("Working for {}", format::duration(working_seconds(c.s.now_ms, since) as f64 * 1000.0)),
        None => "Working…".to_owned(),
    };
    row().gap(8.0).items_center().child(Spinner::new().size(SPINNER).build(c.k)).child(c.small(label).color(c.k.c.text_faint))
}

/// Where the agent compacted the context, as a line across the thread.
fn compaction_view(c: &Ctx, status: &str, pre: Option<f64>, post: Option<f64>, error: Option<&str>) -> El {
    let k = c.k;
    let failed = status == "failed";
    let label = match (status, pre, post) {
        ("done", Some(pre), Some(post)) => format!("Context compacted {} → {} tokens", format::tokens(pre), format::tokens(post)),
        ("done", ..) => "Context compacted".to_owned(),
        ("running", ..) => "Compacting context".to_owned(),
        ("failed", ..) => "Context compaction failed".to_owned(),
        _ => "Context compaction stopped".to_owned(),
    };
    let ink = if failed { k.c.danger.fg } else { k.c.text_faint };
    let line = || el().h(1.0).grow(1.0).fill(if failed { k.c.danger.fg.alpha(0.3) } else { k.c.border_base });
    let mark = icon(if failed { &ic::CIRCLE_EXCLAMATION } else { &ic::COLLAPSE }, crate::icons::SIZE).color(ink);
    let words = row().gap(6.0).items_center().shrink().min_w(0.0).child(mark).child(text(label.clone()).font(crate::theme::text(12.0)).color(ink)).children(
        error.map(|e| text(format!("· {}", format::one_line(e))).font(crate::theme::text(12.0)).color(ink.alpha(0.8)).truncate().shrink().min_w(0.0).help_when_truncated(e.to_owned())),
    );
    row().w_full().gap(12.0).items_center().py(4.0).role("separator").label(label).child(line()).child(words).child(line())
}

/// Where the thread was handed to another agent, as a line across the thread that names both, after T3 Code's handoff row.
fn handoff_view(c: &Ctx, from: &HandoffEnd, to: &HandoffEnd) -> El {
    let k = c.k;
    let ink = k.c.text_faint;
    let words = |end: &HandoffEnd| {
        let name = c.s.agent_name(&end.agent);
        match end.model.as_deref() {
            Some(model) => format!("{name} · {}", c.s.account.model(&end.agent, model).map_or(model, |option| option.label.as_str())),
            None => name.to_owned(),
        }
    };
    let side = |end: &HandoffEnd| row().gap(6.0).items_center().shrink().min_w(0.0).child(crate::agents::mark(&end.agent, crate::icons::SIZE, k)).child(text(words(end)).font(crate::theme::text(12.0)).color(ink).truncate().shrink().min_w(0.0));
    let line = || el().h(1.0).grow(1.0).fill(k.c.border_base);
    let ends = row().gap(8.0).items_center().shrink().min_w(0.0).child(side(from)).child(icon(&ic::ARROW_RIGHT, crate::icons::SIZE).color(ink)).child(side(to));
    row().w_full().gap(12.0).items_center().py(4.0).role("separator").label(format!("Handed off from {} to {}", words(from), words(to))).child(line()).child(ends).child(line())
}

/// A finished turn's work, folded into one row. It opens to the turn's groups and the text between them.
fn fold_view(c: &Ctx, id: &str, rows: &[ThreadRow], duration_ms: Option<f64>, stopped: bool) -> El {
    let k = c.k;
    let open = c.open(id);
    let label = match (stopped, duration_ms.map(format::duration)) {
        (true, Some(d)) => format!("You stopped after {d}"),
        (true, None) => "You stopped this response".to_owned(),
        (false, Some(d)) => format!("Worked for {d}"),
        (false, None) => "Worked".to_owned(),
    };
    let head = row()
        .key("fold-head")
        .gap(4.0)
        .items_center()
        .role("button")
        .expanded(open)
        .child(c.small(label).color(k.c.text_faint).group_color(k.c.text_muted))
        .child(crate::icons::chevron(k, open))
        .hover_group()
        .on_press_tx(c.toggle(id));
    col().w_full().gap(ROW_GAP).child(head).children(open.then(|| rows.iter().map(|inner| row_view(c, inner).key(inner.id().to_owned())).collect::<Vec<_>>()).into_iter().flatten())
}

/// The icon for a group: its kind's, or a general one when it mixes kinds.
fn group_icon(c: &Ctx, steps: &[String]) -> &'static Icon {
    let mut kinds = steps.iter().filter_map(|id| match c.thread.item(id) {
        Some(ThreadItem::Tool { kind, .. }) => Some(*kind),
        _ => None,
    });
    match kinds.next() {
        None => kind_icon(StepKind::Thought),
        Some(first) if kinds.all(|k| k == first) => kind_icon(first),
        Some(_) => &ic::CODE_SLASH,
    }
}

/// Steps in a row. A live group shows its latest step, with the latest thought above a tool call. A
/// finished group shows its summary. A group of one finished step is that step.
fn group_view(c: &Ctx, id: &str, steps: &[String], live: bool, summary: &str) -> El {
    let k = c.k;
    let items: Vec<&ThreadItem> = steps.iter().filter_map(|step| c.thread.item(step)).collect();
    let Some(latest) = items.last() else { return el() };
    if !live && items.len() == 1 {
        return step_view(c, latest);
    }
    let open = c.open(id);
    let head = if live {
        let (kind, label) = step_name(latest);
        row().gap(8.0).items_center().h(STEP_HEIGHT).child(icon(kind_icon(kind), STEP_ICON).color(k.c.text_faint)).child(c.small(label.to_owned()).color(k.c.text_muted).truncate())
    } else {
        row().gap(8.0).items_center().h(STEP_HEIGHT).child(icon(group_icon(c, steps), STEP_ICON).color(k.c.text_faint)).child(c.small(summary.to_owned()).color(k.c.text_muted).group_color(k.c.text_base).truncate())
    };
    let head = head.child(crate::icons::chevron(k, open)).key("group-head").role("button").expanded(open).hover_group().on_press_tx(c.toggle(id));
    // `w-fit max-w-full`: as wide as its label, which a long one cuts short at the lane's edge.
    let head = row().w_full().child(head.shrink());
    let thought = (live && !open && matches!(latest, ThreadItem::Tool { .. }))
        .then(|| items.iter().rev().find_map(|i| match i {
            ThreadItem::Thinking { text: Some(_), label, .. } => Some(label.clone()),
            _ => None,
        }))
        .flatten()
        .map(|label| {
            // `line-clamp-4`: the thought wraps in the lane, up to four lines.
            let words = c.small(label).color(k.c.text_faint).wrap().max_lines(4).shrink().min_w(0.0);
            row().w_full().gap(8.0).child(icon(kind_icon(StepKind::Thought), STEP_ICON).color(k.c.text_faint).mt(3.0)).child(words)
        });
    let list = open.then(|| {
        col()
            .key("steps")
            .w_full()
            .max_h(STEP_LIST_MAX)
            .ml(7.0)
            .pl(13.0)
            .border_sides([0.0, 0.0, 0.0, 1.0], k.c.border_base)
            .scroll(ScrollSpec { stick_bottom: true })
            .child(col().w_full().children(items.iter().map(|step| step_view(c, step).key(step.id().to_owned()))))
    });
    col().w_full().gap(6.0).children(thought).child(head).children(list)
}

fn step_name(item: &ThreadItem) -> (StepKind, &str) {
    match item {
        ThreadItem::Thinking { kind, label, .. } | ThreadItem::Tool { kind, label, .. } => (*kind, label),
        _ => (StepKind::Other, ""),
    }
}

/// One step: its icon and label. It opens to the thought in full, the edit's lines or the call's output.
fn step_view(c: &Ctx, item: &ThreadItem) -> El {
    let k = c.k;
    let id = item.id();
    let (kind, label) = step_name(item);
    // A call the user stopped did not fail, so it keeps the plain ink.
    let failed = matches!(item, ThreadItem::Tool { result: Some(r), .. } if r.is_error && !r.stopped);
    let has_detail = match item {
        ThreadItem::Thinking { text, .. } => text.is_some(),
        ThreadItem::Tool { edits, result, kind, .. } => *kind == StepKind::Command || edits.as_ref().is_some_and(|e| !e.is_empty()) || result.is_some(),
        _ => false,
    };
    let open = has_detail && c.open(id);
    let ink = if failed { k.c.danger.fg } else { k.c.text_muted };
    let mut head = row()
        .key("step-head")
        .gap(8.0)
        .items_center()
        .h(STEP_HEIGHT)
        .w_full()
        .child(icon(kind_icon(kind), STEP_ICON).color(k.c.text_faint))
        .child(c.small(label.to_owned()).color(ink).truncate());
    if has_detail {
        head = head.child(crate::icons::chevron(k, open)).role("button").expanded(open).hover_group().on_press_tx(c.toggle(id));
    }
    col().w_full().child(head).children(open.then(|| col().key("detail").w_full().pl(DETAIL_INDENT).mt(4.0).mb(8.0).child(step_detail(c, item))))
}

fn step_detail(c: &Ctx, item: &ThreadItem) -> El {
    let k = c.k;
    match item {
        ThreadItem::Thinking { text: Some(words), .. } => crate::reply::document(words).style(theme::markdown(k, 13.0).text(k.c.text_muted)).selectable(true).build(k).selection_group(false),
        ThreadItem::Tool { file, edits: Some(edits), .. } if !edits.is_empty() => edit_view(c, file.as_deref().unwrap_or(""), edits),
        ThreadItem::Tool { summary, kind, result, .. } => {
            // The label names only the program, so a command's detail starts with the command in full.
            let command = (*kind == StepKind::Command).then(|| text(format!("$ {summary}")).font(crate::theme::mono(12.0)).color(k.c.text_base).wrap_anywhere().selectable(true));
            let output = match result {
                Some(r) if r.output.is_empty() => "(no output)".to_owned(),
                Some(r) => r.output.clone(),
                None => "Running…".to_owned(),
            };
            col()
                .w_full()
                .max_h(OUTPUT_MAX)
                .radius(BOX_RADIUS)
                .fill(k.c.bg_deep)
                // An outline that takes no room, as a border in Rune does.
                .border(1.0, k.c.border_base)
                .px(12.0)
                .py(10.0)
                .scroll(ScrollSpec { stick_bottom: false })
                .children(command)
                .child(text(output).font(crate::theme::mono(12.0)).color(k.c.text_muted).wrap_anywhere().selectable(true))
        }
        _ => el(),
    }
}

/// An edit's lines: removed and added against what stayed, under the file's path and its counts.
fn edit_view(c: &Ctx, file: &str, edits: &[crate::protocol::TextEdit]) -> El {
    let k = c.k;
    let lines: Vec<(LineKind, &str)> = edits.iter().flat_map(|e| line_diff(&e.before, &e.after)).collect();
    let added = lines.iter().filter(|(kind, _)| *kind == LineKind::Add).count();
    let removed = lines.iter().filter(|(kind, _)| *kind == LineKind::Del).count();
    let head = row()
        .w_full()
        .gap(8.0)
        .items_center()
        .fill(k.c.layer_02)
        .px(12.0)
        .py(7.0)
        .child(icon(&ic::EDIT, 15.0).color(k.c.text_muted))
        .child(text(file.to_owned()).font(crate::theme::mono(12.0)).color(k.c.text_base).truncate().grow(1.0))
        .child(crate::ui::diff_changes(k, added as u32, removed as u32));
    let line_font = crate::theme::mono(12.0).lh(20.0);
    let body = col().w_full().max_h(EDIT_MAX).scroll(ScrollSpec { stick_bottom: false }).children(lines.iter().map(|(kind, line)| {
        let (mark, fill, ink) = match kind {
            LineKind::Add => ("+", Some(k.c.success.bg), k.c.success.fg),
            LineKind::Del => ("−", Some(k.c.danger.bg), k.c.danger.fg),
            LineKind::Same => (" ", None, k.c.text_muted),
        };
        // A long line wraps, and its row's fill covers all of it.
        let line_row = row().w_full().items_start().px(10.0).child(text(mark).font(line_font).color(ink).mr(8.0)).child(text((*line).to_owned()).font(line_font).color(k.c.text_base).wrap_anywhere().grow(1.0).shrink().min_w(0.0).selectable(true));
        match fill {
            Some(fill) => line_row.fill(fill),
            None => line_row,
        }
    }));
    // An outline that takes no room, as a border in Rune does.
    col().w_full().radius(BOX_RADIUS).clip_rounded(BOX_RADIUS).fill(k.c.bg_deep).border(1.0, k.c.border_base).child(head).child(body)
}


/// The files a turn changed, under its answer: one quiet box with a count, the line totals and the files.
/// What the agent showed with Comet's `show` tool: its title, then its parts in order. A table, a chart
/// and a diagram arrive as Markdown, so they draw as a reply's do, with links that open. An action is a
/// button, and a press sends its option as the user's next message.
fn visual_view(c: &Ctx, id: &str, title: Option<&str>, parts: &[VisualPart]) -> El {
    let k = c.k;
    let title = title.map(|words| text(words.to_owned()).font(crate::theme::medium(c.size)).color(k.c.text_base).wrap());
    let copied = c.s.copied.key();
    col().w_full().gap(VISUAL_GAP).children(title).children(parts.iter().enumerate().map(|(index, part)| match part {
        VisualPart::Markdown { text: words } => crate::reply::interactive(crate::reply::document(words).images(reply_images(c, id)), c.tab, &format!("{id}#{index}"), None, copied, k).style(theme::markdown(k, c.size)).selectable(true).build(k).selection_group(false),
        VisualPart::Actions { options } => row().w_full().gap(6.0).flex_wrap().children(options.iter().map(|option| {
            let (tab, words) = (c.tab.to_owned(), option.clone());
            crate::theme::small_button(option.clone()).on_press(move |s: &mut Comet| s.send_message(&tab, words.clone(), Vec::new(), false)).build(k)
        })),
    }))
}

fn changes_view(c: &Ctx, id: &str, files: &[crate::protocol::ChangedFile]) -> El {
    let k = c.k;
    let (added, removed) = files.iter().fold((0, 0), |(a, d), f| (a + f.additions, d + f.deletions));
    let head = row()
        .gap(12.0)
        .items_center()
        .px(12.0)
        .pt(8.0)
        .pb(4.0)
        .child(text(format::plural(files.len(), "changed file")).font(crate::theme::medium(12.0)).color(k.c.text_base))
        .child(crate::ui::diff_changes(k, added, removed))
        .children((c.thread.latest_changes() == Some(id)).then(|| {
            let tab = c.tab.to_owned();
            row().grow(1.0).justify_end().child(crate::theme::small_button("Open diff").variant(ButtonVariant::GhostMuted).icon(&ic::REVIEW).on_press(move |s: &mut Comet| s.open_review(&tab, "turn")).build(k))
        }));
    // A long list scrolls inside the box.
    let list = col().w_full().max_h(240.0).scroll(ScrollSpec { stick_bottom: false }).px(6.0).pb(6.0).children(files.iter().map(|f| {
        let (dir, name) = f.path.rsplit_once('/').map_or(("", f.path.as_str()), |(d, n)| (d, n));
        let (tab, path) = (c.tab.to_owned(), f.path.clone());
        row()
            .key(f.path.clone())
            .w_full()
            .gap(8.0)
            .items_center()
            .px(6.0)
            .py(4.0)
            .radius(7.0)
            .hover(k.c.hover)
            .role("button")
            .on_press(move |s: &mut Comet| s.open_file(&tab, &path, None))
            .child(icon(crate::icons::file_icon(&f.path), 13.0))
            .child(
                row()
                    .grow(1.0)
                    .min_w(0.0)
                    .gap(6.0)
                    .child(text(name.to_owned()).font(crate::theme::text(12.0)).color(k.c.text_base))
                    .children((!dir.is_empty()).then(|| text(dir.to_owned()).font(crate::theme::text(12.0)).color(k.c.text_faint).truncate())),
            )
            .child(crate::ui::diff_changes(k, f.additions, f.deletions))
    }));
    col().w_full().radius(BOX_RADIUS).fill(theme::well(k.dark)).child(head).child(list)
}

/// A tool call waiting for approval, as a work row after T3 Code: what the agent would run or touch, why,
/// and the answers. The rarer answers sit in a More menu, which the session draws over the thread, since
/// rows built in `memo` have no overlay layer.
fn approval_menu_key(request_id: &str) -> String {
    format!("approval-{request_id}")
}

/// The open More menu of an approval request in `tab`: always allowing the tool this session, if it can, or stopping the turn.
pub fn approval_menu(s: &Comet, tab: &str, k: &Kit, layer: &mut Vec<El>) {
    let Some((menu_tab, request)) = &s.threads.approval_menu else { return };
    let Some(thread) = s.threads.get(tab).filter(|_| menu_tab == tab) else { return };
    let Some(allow_session) = thread.items.iter().find_map(|item| match item {
        ThreadItem::Permission { request_id, allow_session, .. } if request_id == request => Some(*allow_session),
        _ => None,
    }) else {
        return;
    };
    let answer = |label: &str, value: &'static str| {
        let (tab, request) = (tab.to_owned(), request.clone());
        MenuItem::new(label).on_select(move |s: &mut Comet| {
            s.threads.approval_menu = None;
            s.answer_permission(&tab, &request, value);
        })
    };
    let mut menu = Menu::new(approval_menu_key(request)).open(true).placement(Placement::BottomStart).gutter(2.0).min_width(176.0).on_close(|s: &mut Comet| s.threads.approval_menu = None);
    if allow_session {
        menu = menu.item(answer("Always allow this session", "allow-session"));
    }
    // Only the menu draws here. Its trigger is the More button in the thread's row, which has the same key.
    let _ = menu.item(answer("Cancel and stop the turn", "cancel")).build(k, layer);
}

fn permission_view(c: &Ctx, request_id: &str, kind: &str, detail: &str, reason: Option<&str>) -> El {
    let k = c.k;
    let mark = match kind {
        "command" => kind_icon(StepKind::Command),
        "file-change" => kind_icon(StepKind::Edit),
        "file-read" => kind_icon(StepKind::Read),
        _ => &ic::LOCK,
    };
    let answer = |label: &str, value: &'static str, variant: ButtonVariant| {
        let (tab, request) = (c.tab.to_owned(), request_id.to_owned());
        crate::theme::small_button(label).variant(variant).on_press(move |s: &mut Comet| s.answer_permission(&tab, &request, value)).build(k).key(value)
    };
    // The rarer answers sit in a menu, which the session draws over the thread: rows built in `memo` have no overlay layer.
    let open = c.s.threads.approval_menu.as_ref().is_some_and(|(_, r)| r == request_id);
    let (tab, request) = (c.tab.to_owned(), request_id.to_owned());
    let more = crate::theme::small_button("More")
        .variant(ButtonVariant::GhostMuted)
        .expanded(open)
        .on_press(move |s: &mut Comet| s.threads.approval_menu = if open { None } else { Some((tab.clone(), request.clone())) })
        .build(k)
        .label("More approval options");
    let waiting = row().gap(4.0).items_center().child(icon(&ic::LOCK, crate::icons::SIZE).color(k.c.warning.fg)).child(text("Waiting for approval").font(crate::theme::text(12.0)).color(k.c.warning.fg));
    let answers = row()
        .gap(6.0)
        .items_center()
        .wrap()
        .child(waiting)
        .child(text("·").font(crate::theme::text(12.0)).color(k.c.text_faint))
        .child(answer("Decline", "decline", ButtonVariant::GhostMuted))
        .child(answer("Approve", "allow", ButtonVariant::Contrast))
        .child(row().key(format!("{}-trigger", approval_menu_key(request_id))).child(more));
    crate::keyboard::returning(col())
        .w_full()
        .gap(4.0)
        .role("group")
        // The command wraps in the lane: a row grows to its text unless it is held to the lane and the text may shrink.
        // A long command scrolls in its own box. A height cap on the text alone does not clip it, so it drew over the answers.
        .child(
            row().w_full().gap(8.0).child(row().h(20.0).items_center().child(icon(mark, STEP_ICON).color(k.c.text_faint))).child(
                col()
                    .grow(1.0)
                    .min_w(0.0)
                    .max_h(160.0)
                    .scroll(rune::ScrollSpec { stick_bottom: false })
                    .child(text(detail.to_owned()).font(crate::theme::mono(12.0).lh(20.0)).color(k.c.text_base).wrap_anywhere().selectable(true).w_full()),
            ),
        )
        .child(col().pl(DETAIL_INDENT).gap(4.0).children(reason.map(|r| text(r.to_owned()).font(crate::theme::text(12.0)).color(k.c.text_faint).wrap_anywhere().selectable(true))).child(answers))
}

#[cfg(test)]
mod tests {
    use crate::Comet;
    use crate::core::Event;
    use crate::protocol::CoreMessage;
    use crate::shell::{CoreState, view};
    use rune::{Env, Runtime};
    use serde_json::{Value, json};

    const THREAD: &str = "thread-a";

    fn send(rt: &mut Runtime<Comet>, message: Value) {
        let message = serde_json::from_value::<CoreMessage>(message).unwrap();
        rt.update(move |s, tx| s.receive_in(Event::Message(message), tx));
    }

    fn settle(rt: &mut Runtime<Comet>) {
        for _ in 0..30 {
            rt.frame(1.0 / 60.0);
        }
    }

    fn text(id: &str) -> Value {
        json!({ "type": "text", "id": id, "text": format!("Reply {id}, long enough to wrap the lane once or twice so each row has some height to it."), "done": true })
    }

    /// Sends text `id` and the rows `x0` to `x{count - 1}` that follow it.
    fn add(rt: &mut Runtime<Comet>, count: usize) {
        let id = format!("x{}", count - 1);
        send(rt, json!({ "type": "session.event", "tabId": "a", "event": { "kind": "item", "item": text(&id) } }));
        let rows: Vec<Value> = (0..count).map(|i| json!({ "type": "item", "id": format!("x{i}") })).collect();
        send(rt, json!({ "type": "session.rows", "tabId": "a", "rows": rows }));
        settle(rt);
    }

    fn runtime(count: usize) -> Runtime<Comet> {
        let mut comet = Comet::default();
        comet.status = CoreState::Ready;
        let mut rt = Runtime::new(comet, view, (1280.0, 820.0), Env { system_dark: true, scale: 2.0 });
        send(&mut rt, json!({ "type": "tabs", "active": "a", "tabs": [{ "id": "a", "title": "A", "project": "/code/a", "terminals": [], "agent": "claude", "model": "default", "permissionMode": "auto" }] }));
        let items: Vec<Value> = (0..count).map(|i| text(&format!("x{i}"))).collect();
        send(&mut rt, json!({ "type": "session.history", "tabId": "a", "items": items }));
        let rows: Vec<Value> = (0..count).map(|i| json!({ "type": "item", "id": format!("x{i}") })).collect();
        send(&mut rt, json!({ "type": "session.rows", "tabId": "a", "rows": rows }));
        rt.frame(0.0);
        settle(&mut rt);
        rt
    }

    #[test]
    fn a_message_s_copy_button_says_it_copied() {
        let mut rt = runtime(1);
        let label = |rt: &Runtime<Comet>| rt.elements().into_iter().find(|e| e.role == "button" && e.help.as_deref().is_some_and(|h| h.starts_with("Cop"))).and_then(|e| e.label);
        let r = rt.elements().into_iter().find(|e| e.label.as_deref() == Some("Copy message")).expect("the copy button").rect;
        let (x, y) = (r[0] + r[2] / 2.0, r[1] + r[3] / 2.0);
        rt.pointer_move(x, y);
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(0.0);
        assert_eq!(rt.state.copied.key(), Some("x0"));
        assert_eq!(label(&rt).as_deref(), Some("Copied"));
    }

    #[test]
    fn an_error_links_its_bare_link() {
        let mut rt = runtime(1);
        let url = "https://accounts.google.com/v3/signin/continue?plt=fixture";
        let error = json!({ "type": "error", "id": "e1", "message": format!("Google asks you to verify your Google account. Verify it, then send again.\n{url}") });
        send(&mut rt, json!({ "type": "session.event", "tabId": "a", "event": { "kind": "item", "item": error } }));
        send(&mut rt, json!({ "type": "session.rows", "tabId": "a", "rows": [{ "type": "item", "id": "x0" }, { "type": "item", "id": "e1" }] }));
        settle(&mut rt);
        assert!(rt.find(url).is_some(), "the link shows as a link of its own");
    }

    #[test]
    fn a_handoff_names_both_agents_and_only_a_message_since_can_rewind() {
        let mut rt = runtime(0);
        let agent = |id: &str, name: &str| json!({ "id": id, "name": name, "state": "ready", "features": ["rewind"], "models": [{ "value": "gpt-6", "label": "GPT-6", "description": "", "efforts": [], "fast": false, "permissionModes": ["default"] }] });
        send(&mut rt, json!({ "type": "agents", "agents": [agent("claude", "Claude Code"), agent("codex", "Codex")] }));
        send(&mut rt, json!({ "type": "thread.session", "tabId": "a", "sessionId": "s1", "agent": "claude" }));
        let items = json!([
            { "type": "user", "id": "u0", "text": "Before" },
            { "type": "handoff", "id": "h", "from": { "agent": "codex", "model": "gpt-6" }, "to": { "agent": "claude" } },
            { "type": "user", "id": "u1", "text": "After" },
        ]);
        send(&mut rt, json!({ "type": "session.history", "tabId": "a", "items": items }));
        send(&mut rt, json!({ "type": "session.rows", "tabId": "a", "rows": [{ "type": "item", "id": "u0" }, { "type": "item", "id": "h" }, { "type": "item", "id": "u1" }] }));
        settle(&mut rt);
        let elements = rt.elements();
        assert!(elements.iter().any(|e| e.role == "separator" && e.label.as_deref() == Some("Handed off from Codex · GPT-6 to Claude Code")));
        assert_eq!(elements.iter().filter(|e| e.label.as_deref() == Some("Rewind to this message")).count(), 1, "a message sent before the handoff went to Codex");
    }

    /// The version of row `i` at a moment, which says whether the row is built again.
    fn version_at(s: &Comet, i: usize, now: f64) -> u64 {
        let thread = s.threads.get("a").unwrap();
        let c = super::Ctx { s, tab: "a", thread, k: crate::theme::kit(true), size: s.account.text_size(), bubble_max: 500.0, now };
        super::version(&c, &thread.rows[i])
    }

    /// Two tabs, `a` with a long thread and `b` with a short one, and `a` in front.
    fn two_tabs() -> Runtime<Comet> {
        let mut rt = runtime(60);
        rt.poll = Some(crate::shell::poll);
        let tab = |id: &str| json!({ "id": id, "title": id, "project": "/code/a", "terminals": [], "agent": "claude", "model": "default", "permissionMode": "auto" });
        send(&mut rt, json!({ "type": "tabs", "active": "a", "tabs": [tab("a"), tab("b")] }));
        send(&mut rt, json!({ "type": "session.history", "tabId": "b", "items": [text("y0")] }));
        send(&mut rt, json!({ "type": "session.rows", "tabId": "b", "rows": [{ "type": "item", "id": "y0" }] }));
        settle(&mut rt);
        rt
    }

    fn show(rt: &mut Runtime<Comet>, tab: &'static str) {
        rt.update(move |s, _| s.edit(|w| w.show_tab(tab)));
    }

    #[test]
    fn scrolling_runs_the_view_only_when_the_marks_on_screen_change() {
        let mut rt = runtime(0);
        let items: Vec<Value> = (0..60).map(|i| if [5, 59].contains(&i) { json!({ "type": "user", "id": format!("x{i}"), "text": "A message" }) } else { text(&format!("x{i}")) }).collect();
        let rows: Vec<Value> = (0..60).map(|i| json!({ "type": "item", "id": format!("x{i}") })).collect();
        send(&mut rt, json!({ "type": "session.history", "tabId": "a", "items": items }));
        send(&mut rt, json!({ "type": "session.rows", "tabId": "a", "rows": rows }));
        settle(&mut rt);
        let shows = |rt: &mut Runtime<Comet>, rows: std::ops::Range<usize>| {
            let mut changed = false;
            rt.update_if(|s, _| {
                changed = s.minimap.shows(s.threads.get("a").unwrap(), rows);
                changed
            });
            changed
        };
        assert!(shows(&mut rt, 10..20), "the message at the end left");
        assert!(!shows(&mut rt, 11..21) && !shows(&mut rt, 8..18));
        assert!(shows(&mut rt, 5..15), "the first message shows");
        assert!(!shows(&mut rt, 4..14));
    }

    /// Scrolls `a` up and gives the row at its top, with where it is.
    fn scroll_up(rt: &mut Runtime<Comet>) -> (String, [f32; 4]) {
        let (x, y) = rt.find(THREAD).unwrap();
        rt.wheel(x, y, 1503.0);
        settle(rt);
        let row = rt.state.threads.get("a").unwrap().place.visible[1].clone();
        let (rect, _) = rt.presented(&row).unwrap();
        (row, rect)
    }

    /// Shows `a` and checks every frame from the first: `row` is at `y`, with the pill showing.
    fn comes_back_to(rt: &mut Runtime<Comet>, row: &str, y: f32) {
        show(rt, "a");
        for frame in 0..20 {
            rt.frame(1.0 / 60.0);
            let (rect, _) = rt.presented(row).unwrap_or_else(|| panic!("{row} shows in frame {frame}"));
            assert!((rect[1] - y).abs() < 1.0, "{row} is at {} and not {y} in frame {frame}", rect[1]);
            let thread = rt.state.threads.get("a").unwrap();
            assert!(thread.away_from_end && rt.presented("scroll-to-end").is_some(), "the pill shows in frame {frame}");
            assert!(thread.place.visible.iter().any(|id| id == row), "the rows on screen are {:?} in frame {frame}", thread.place.visible);
        }
    }

    #[test]
    fn a_thread_comes_back_where_the_user_left_it() {
        let mut rt = two_tabs();
        let (row, at) = scroll_up(&mut rt);
        show(&mut rt, "b");
        settle(&mut rt);
        comes_back_to(&mut rt, &row, at[1]);
        // With no frame between the two, and output meanwhile.
        show(&mut rt, "b");
        add(&mut rt, 61);
        comes_back_to(&mut rt, &row, at[1]);
        show(&mut rt, "b");
        show(&mut rt, "a");
        comes_back_to(&mut rt, &row, at[1]);
    }

    #[test]
    fn a_thread_at_its_end_comes_back_at_its_end() {
        let mut rt = two_tabs();
        show(&mut rt, "b");
        settle(&mut rt);
        add(&mut rt, 64);
        show(&mut rt, "a");
        rt.frame(0.0);
        assert!(rt.presented("x63").is_some() && rt.presented("scroll-to-end").is_none());
        settle(&mut rt);
        assert_eq!(rt.scroll_at_bottom(THREAD), Some(true));
    }

    #[test]
    fn a_thread_comes_back_after_its_rows_changed() {
        let mut rt = two_tabs();
        let (row, at) = scroll_up(&mut rt);
        show(&mut rt, "b");
        settle(&mut rt);
        // Rows above go and come, and those below go.
        let index: usize = row[1..].parse().unwrap();
        let rows: Vec<Value> = std::iter::once("x59".to_owned()).chain((3..index + 12).map(|i| format!("x{i}"))).map(|id| json!({ "type": "item", "id": id })).collect();
        send(&mut rt, json!({ "type": "session.rows", "tabId": "a", "rows": rows }));
        comes_back_to(&mut rt, &row, at[1]);
    }

    #[test]
    fn a_thread_comes_back_inside_an_open_fold_in_a_resized_window() {
        let mut rt = two_tabs();
        let rows: Vec<Value> = (0..20).map(|i| json!({ "type": "item", "id": format!("x{i}") })).collect();
        let fold = json!({ "type": "fold", "id": "fold:x", "rows": (20..50).map(|i| json!({ "type": "item", "id": format!("x{i}") })).collect::<Vec<_>>(), "stopped": false });
        let rows: Vec<Value> = rows.into_iter().chain([fold]).chain((50..60).map(|i| json!({ "type": "item", "id": format!("x{i}") }))).collect();
        send(&mut rt, json!({ "type": "session.rows", "tabId": "a", "rows": rows }));
        rt.update(|s, _| s.threads.toggle("a", "fold:x"));
        settle(&mut rt);
        let (x, y) = rt.find(THREAD).unwrap();
        // The fold measures as it comes into view, so the way there is up to its head and back down.
        for by in [700.0, -700.0] {
            rt.wheel(x, y, by);
            settle(&mut rt);
        }
        let left = |rt: &Runtime<Comet>| {
            let thread = rt.state.threads.get("a").unwrap();
            thread.place.view.get()[1] + thread.left_at().unwrap().1
        };
        assert_eq!(rt.state.threads.get("a").unwrap().place.visible, ["fold:x"], "the fold fills the thread");
        let row = (20..50).map(|i| format!("x{i}")).find(|id| rt.presented(id).is_some_and(|(rect, _)| rect[1] > 100.0)).unwrap();
        let at = rt.presented(&row).unwrap().0[1];
        show(&mut rt, "b");
        settle(&mut rt);
        let y = left(&rt);
        comes_back_to(&mut rt, "fold:x", y);
        assert!((rt.presented(&row).unwrap().0[1] - at).abs() < 1.0);
        show(&mut rt, "b");
        settle(&mut rt);
        rt.set_viewport((1100.0, 700.0), 2.0);
        settle(&mut rt);
        let y = left(&rt);
        comes_back_to(&mut rt, "fold:x", y);
    }

    #[test]
    fn settings_and_the_pane_keep_the_place_for_a_switch() {
        let mut rt = two_tabs();
        let (row, at) = scroll_up(&mut rt);
        rt.update(|s, _| s.open_settings("appearance"));
        settle(&mut rt);
        rt.update(|s, _| s.close_settings());
        settle(&mut rt);
        rt.update(|s, _| s.toggle_panel());
        settle(&mut rt);
        rt.update(|s, _| s.toggle_panel());
        settle(&mut rt);
        assert_eq!(rt.presented(&row).unwrap().0[1], at[1]);
        show(&mut rt, "b");
        settle(&mut rt);
        comes_back_to(&mut rt, &row, at[1]);
    }

    /// The thread with one step in it, open.
    fn open_step(step: Value) -> Runtime<Comet> {
        let mut rt = runtime(1);
        rt.state.threads.toggle("a", "s1");
        send(&mut rt, json!({ "type": "session.event", "tabId": "a", "event": { "kind": "item", "item": step } }));
        send(&mut rt, json!({ "type": "session.rows", "tabId": "a", "rows": [{ "type": "item", "id": "s1" }] }));
        settle(&mut rt);
        rt
    }

    #[test]
    fn a_long_line_of_an_edit_wraps_in_its_row() {
        let line = "let value = some_function(argument);".repeat(12);
        let rt = open_step(json!({ "type": "tool", "id": "s1", "name": "Edit", "summary": "a.rs", "label": "Edited a.rs", "kind": "edit", "file": "a.rs", "edits": [{ "before": "", "after": line }], "result": { "output": "", "isError": false } }));
        let (detail, _) = rt.presented("detail").unwrap();
        let elements = rt.elements();
        let text = elements.iter().find(|e| e.text.as_deref() == Some(line.as_str())).expect("the line");
        assert!(text.rect[0] + text.rect[2] <= detail[0] + detail[2], "the line ends at {} in a box that ends at {}", text.rect[0] + text.rect[2], detail[0] + detail[2]);
        assert!(text.rect[3] > 40.0, "it wraps");
    }

    #[test]
    fn a_command_can_be_selected() {
        let mut rt = open_step(json!({ "type": "tool", "id": "s1", "name": "Bash", "summary": "ls -la", "label": "Ran ls", "kind": "command", "result": { "output": "total 0", "isError": false } }));
        let elements = rt.elements();
        let [x, y, w, h] = elements.iter().find(|e| e.text.as_deref() == Some("$ ls -la")).expect("the command").rect;
        rt.pointer_down(x + 1.0, y + h / 2.0);
        rt.pointer_move(x + w - 1.0, y + h / 2.0);
        rt.pointer_up(x + w - 1.0, y + h / 2.0);
        assert!(rt.selected_text().is_some_and(|words| words.contains("ls -l")), "{:?}", rt.selected_text());
    }

    /// The heights of the texts that start with these words.
    fn heights(rt: &Runtime<Comet>, words: &str) -> Vec<f32> {
        rt.elements().iter().filter(|e| e.text.as_deref().is_some_and(|text| text.trim_start_matches("· ").starts_with(words))).map(|e| e.rect[3]).collect()
    }

    #[test]
    fn a_text_with_line_breaks_stays_on_one_line_where_one_shows() {
        let mut rt = runtime(1);
        let event = |event: Value| json!({ "type": "session.event", "tabId": "a", "event": event });
        let item = |item: Value| event(json!({ "kind": "item", "item": item }));
        send(&mut rt, item(json!({ "type": "compaction", "id": "c1", "status": "failed", "error": "Compaction broke\n\nat two\nplaces, and the error goes on for longer than the thread's column is wide, so that its end is cut short at the edge" })));
        send(&mut rt, item(json!({ "type": "question", "id": "q1", "requestId": "rq", "answered": false, "questions": [{ "question": "Question one\nline two", "header": "Pick", "multiSelect": false, "options": [] }] })));
        send(&mut rt, json!({ "type": "session.rows", "tabId": "a", "rows": [{ "type": "item", "id": "c1" }] }));
        send(&mut rt, event(json!({ "kind": "retry", "attempt": 1, "maxRetries": 2, "delayMs": 0, "error": "Request failed\nwith a\nbody" })));
        send(&mut rt, event(json!({ "kind": "subagent", "subagent": { "id": "s1", "description": "Look into\nboth\nparts", "status": "running", "startedAt": 0.0, "toolUses": 0, "items": [] } })));
        settle(&mut rt);
        for key in ["question-fold", "subagent-s1"] {
            let (x, y) = rt.find(key).unwrap();
            rt.pointer_down(x, y);
            rt.pointer_up(x, y);
            settle(&mut rt);
        }
        // The subagent shows in its card's row and at the head of its detail.
        for (words, count) in [("Compaction broke", 1), ("Question one", 1), ("Request failed", 1), ("Look into", 2)] {
            let heights = heights(&rt, words);
            assert_eq!(heights.len(), count, "{words}");
            assert!(heights.iter().all(|h| *h < 24.0), "{words} is {heights:?} tall");
        }
        let lane = rt.presented("composer").unwrap().0;
        let error = rt.elements().into_iter().find(|e| e.text.as_deref().is_some_and(|t| t.contains("Compaction broke"))).unwrap();
        assert!(error.rect[0] + error.rect[2] <= lane[0] + lane[2] && error.rect[0] >= lane[0], "the error keeps to the lane: {:?}", error.rect);
    }

    #[test]
    fn a_jump_on_the_minimap_puts_the_message_at_the_top() {
        let mut rt = runtime(0);
        let items: Vec<Value> = (0..60).map(|i| if i % 10 == 0 { json!({ "type": "user", "id": format!("x{i}"), "text": "A message" }) } else { text(&format!("x{i}")) }).collect();
        let rows: Vec<Value> = (0..60).map(|i| json!({ "type": "item", "id": format!("x{i}") })).collect();
        send(&mut rt, json!({ "type": "session.history", "tabId": "a", "items": items }));
        send(&mut rt, json!({ "type": "session.rows", "tabId": "a", "rows": rows }));
        settle(&mut rt);
        let top = rt.presented(THREAD).unwrap().0[1];
        let ([x, y, _, height], _) = rt.presented("minimap-rail").unwrap();
        // Up, then down, each to a message with a screen of the thread under it.
        for mark in [0usize, 3, 1] {
            let at = y + height * mark as f32 / 5.0;
            rt.pointer_move(x + 4.0, at);
            rt.pointer_down(x + 4.0, at);
            rt.pointer_up(x + 4.0, at);
            settle(&mut rt);
            let (rect, _) = rt.presented(&format!("x{}", mark * 10)).unwrap();
            let head = if mark == 0 { super::LANE_TOP } else { 0.0 };
            assert!((rect[1] - top).abs() <= head + 1.0, "mark {mark} is {} under the top", rect[1] - top);
        }
    }

    #[test]
    fn a_thread_comes_back_to_the_fold_that_took_its_row() {
        let mut rt = two_tabs();
        let (row, _) = scroll_up(&mut rt);
        let top = rt.presented(THREAD).unwrap().0[1];
        show(&mut rt, "b");
        settle(&mut rt);
        let index: usize = row[1..].parse().unwrap();
        let item = |i: usize| json!({ "type": "item", "id": format!("x{i}") });
        let fold = json!({ "type": "fold", "id": "fold:x", "rows": (index - 4..index + 4).map(item).collect::<Vec<_>>(), "stopped": false });
        let rows: Vec<Value> = (0..index - 4).map(item).chain([fold]).chain((index + 4..60).map(item)).collect();
        send(&mut rt, json!({ "type": "session.rows", "tabId": "a", "rows": rows }));
        comes_back_to(&mut rt, "fold:x", top);
    }

    #[test]
    fn a_thread_whose_place_is_gone_shows_its_end() {
        let mut rt = two_tabs();
        scroll_up(&mut rt);
        show(&mut rt, "b");
        settle(&mut rt);
        send(&mut rt, json!({ "type": "session.rows", "tabId": "a", "rows": (0..20).map(|i| json!({ "type": "item", "id": format!("x{i}") })).collect::<Vec<_>>() }));
        show(&mut rt, "a");
        settle(&mut rt);
        assert_eq!(rt.scroll_at_bottom(THREAD), Some(true));
        assert!(!rt.state.threads.get("a").unwrap().away_from_end);
    }

    #[test]
    fn a_message_sent_meanwhile_shows_the_end() {
        let mut rt = two_tabs();
        scroll_up(&mut rt);
        show(&mut rt, "b");
        settle(&mut rt);
        send(&mut rt, json!({ "type": "session.event", "tabId": "a", "event": { "kind": "item", "item": { "type": "user", "id": "u1", "text": "From elsewhere" } } }));
        send(&mut rt, json!({ "type": "session.rows", "tabId": "a", "rows": (0..60).map(|i| format!("x{i}")).chain(["u1".into()]).map(|id| json!({ "type": "item", "id": id })).collect::<Vec<_>>() }));
        show(&mut rt, "a");
        rt.frame(0.0);
        assert!(rt.presented("u1").is_some());
        settle(&mut rt);
        assert_eq!(rt.scroll_at_bottom(THREAD), Some(true));
        assert!(!rt.state.threads.get("a").unwrap().away_from_end);
    }

    #[test]
    fn a_row_redraws_when_the_colour_theme_changes() {
        let mut rt = runtime(1);
        let settings = |theme: &str| json!({ "type": "settings", "settings": { "appearance": { "theme": "dark", "colorTheme": theme, "fontSize": 14 }, "threads": { "agent": "claude", "followUp": "steer" }, "agents": {}, "projects": {} } });
        send(&mut rt, settings("comet"));
        let before = version_at(&rt.state, 0, 0.0);
        send(&mut rt, settings("dracula"));
        assert_ne!(version_at(&rt.state, 0, 0.0), before);
    }

    #[test]
    fn a_row_redraws_when_its_time_reads_otherwise() {
        const DAY: f64 = crate::format::DAY_MS;
        let mut rt = runtime(1);
        let at = 1_780_000_000_000.0;
        for (id, item) in [("u1", json!({ "type": "user", "id": "u1", "text": "Hi", "at": at })), ("x1", json!({ "type": "text", "id": "x1", "text": "Hi", "done": true, "at": at }))] {
            send(&mut rt, json!({ "type": "session.event", "tabId": "a", "event": { "kind": "item", "item": item } }));
            send(&mut rt, json!({ "type": "session.rows", "tabId": "a", "rows": [{ "type": "item", "id": id }] }));
            assert_eq!(version_at(&rt.state, 0, at), version_at(&rt.state, 0, at + 1.0), "{id} later the same day");
            assert_ne!(version_at(&rt.state, 0, at), version_at(&rt.state, 0, at + DAY), "{id} the next day");
        }
    }

    /// A message with an image, as the core sends it, alone in the thread.
    fn message_with(image: &crate::protocol::ImageAttachment) -> [Value; 2] {
        let item = json!({ "type": "user", "id": "u1", "text": "Look", "images": [image] });
        [json!({ "type": "session.event", "tabId": "a", "event": { "kind": "item", "item": item } }), json!({ "type": "session.rows", "tabId": "a", "rows": [{ "type": "item", "id": "u1" }] })]
    }

    fn picture_size(rt: &Runtime<Comet>) -> [f32; 2] {
        let (rect, _) = rt.presented("picture-0").expect("the image's box");
        [rect[2], rect[3]]
    }

    #[test]
    fn a_restored_image_takes_its_shape_as_it_decodes() {
        let mut rt = runtime(1);
        rt.poll = Some(crate::shell::poll);
        rt.state.images.setup(std::sync::Arc::new(|| {}));
        let image = crate::images::tests::bitmap(900, 900);
        let [item, rows] = message_with(&image);
        send(&mut rt, item);
        send(&mut rt, rows);
        settle(&mut rt);
        let pictures = &rt.state.threads.get("a").unwrap().pictures;
        pictures.load(&rt.state.images, "u1", 0, &image).unwrap().wait().unwrap();
        settle(&mut rt);
        assert_eq!(picture_size(&rt), [192.0, 192.0]);
    }

    /// Sends an image from the composer, `queued` first or not, and checks the message's first frame.
    fn sent_image_shows_at_once(width: u32, queued: bool) {
        let mut rt = runtime(1);
        rt.poll = Some(crate::shell::poll);
        rt.state.images.setup(std::sync::Arc::new(|| {}));
        let image = crate::images::tests::bitmap(width, 2 * width);
        rt.update(|s, _| s.drafts.put_after("a", "Look", std::slice::from_ref(&image)));
        settle(&mut rt);
        let picture = rt.state.drafts.attached("a")[0].picture(&rt.state.images).unwrap();
        picture.wait().unwrap();
        let sent = crate::images::tests::load_id(picture);
        let (x, y) = rt.find("composer-input").unwrap();
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.key(rune::KeyEvent { key: rune::Key::Enter, mods: Default::default() });
        // Long enough for anything that fades to be gone.
        (0..4).for_each(|_| settle(&mut rt));
        assert!(rt.state.drafts.attached("a").is_empty(), "the message went");
        // It may wait in the queue before it runs.
        let waiting = [json!([{ "id": "q1", "text": "Look", "images": [&image] }]), json!([])];
        for messages in waiting.into_iter().filter(|_| queued) {
            send(&mut rt, json!({ "type": "queue", "tabId": "a", "held": false, "messages": messages }));
            settle(&mut rt);
        }
        let [item, rows] = message_with(&image);
        send(&mut rt, item);
        send(&mut rt, rows);
        rt.frame(0.0);
        assert_eq!(picture_size(&rt), [96.0, 192.0], "its first frame has its shape");
        let shown = rt.state.threads.get("a").unwrap().pictures.load(&rt.state.images, "u1", 0, &image).unwrap();
        assert_eq!(crate::images::tests::load_id(&shown), sent, "it was not decoded again");
        drop(shown);
        rt.update(|s, _| s.edit(|w| { w.tabs.clear(); w.active = None; }));
        assert!(rt.state.threads.get("a").is_none(), "its pictures went with its thread");
    }

    #[test]
    fn a_reply_shows_a_local_image_once_it_decodes() {
        let mut rt = runtime(1);
        rt.poll = Some(crate::shell::poll);
        rt.state.images.setup(std::sync::Arc::new(|| {}));
        let png = concat!(env!("CARGO_MANIFEST_DIR"), "/assets/Comet.icon/Assets/logo.png");
        let reply = json!({ "type": "text", "id": "x0", "text": format!("![Logo]({png})"), "done": true });
        send(&mut rt, json!({ "type": "session.event", "tabId": "a", "event": { "kind": "item", "item": reply } }));
        settle(&mut rt);
        let pictures = &rt.state.threads.get("a").unwrap().pictures;
        pictures.files("x0").borrow().values().next().expect("the reply loads it").wait().unwrap();
        settle(&mut rt);
        let image = rt.elements().into_iter().find(|e| e.label.as_deref() == Some("Logo")).expect("the image");
        assert!(image.rect[3] > 100.0, "it draws the picture, not the broken mark: {:?}", image.rect);
    }

    #[test]
    fn a_sent_image_shows_at_once() {
        sent_image_shows_at_once(400, false);
        sent_image_shows_at_once(402, true);
    }

    #[test]
    fn rows_added_at_the_end_keep_a_thread_at_its_end() {
        let mut rt = runtime(40);
        assert_eq!(rt.scroll_at_bottom(THREAD), Some(true));
        let version = rt.state.threads.get("a").unwrap().rows_version;
        add(&mut rt, 41);
        assert_eq!(rt.state.threads.get("a").unwrap().rows_version, version, "an added row keeps the version");
        assert_eq!(rt.scroll_at_bottom(THREAD), Some(true), "the thread follows its end");
        assert!(rt.find("x40").is_some(), "the new row shows");
        send(&mut rt, json!({ "type": "session.rows", "tabId": "a", "rows": [{ "type": "item", "id": "x5" }, { "type": "item", "id": "x40" }] }));
        settle(&mut rt);
        assert_ne!(rt.state.threads.get("a").unwrap().rows_version, version, "a changed row moves the version");
        assert!(rt.find("x5").is_some() && rt.find("x39").is_none(), "the list reads the new rows");
    }

    #[test]
    fn rows_added_at_the_end_keep_a_scrolled_up_thread_in_place() {
        let mut rt = runtime(40);
        let (x, y) = rt.find(THREAD).unwrap();
        rt.wheel(x, y, 1500.0);
        settle(&mut rt);
        assert_eq!(rt.scroll_at_bottom(THREAD), Some(false), "the wheel scrolled up");
        let row = rt.state.threads.get("a").unwrap().place.visible[1].clone();
        let before = rt.find(&row).expect("a row in view");
        add(&mut rt, 41);
        assert_eq!(rt.scroll_at_bottom(THREAD), Some(false));
        assert_eq!(rt.find(&row), Some(before), "the rows in view stay put");
    }

    /// Runs the frames of a change, and says whether the last row stayed clear of what `edge` names.
    fn stays_clear(rt: &mut Runtime<Comet>, last: &str, edge: &str) -> bool {
        (0..60).all(|_| {
            rt.frame(1.0 / 60.0);
            let (row, _) = rt.presented(last).unwrap();
            let (below, _) = rt.presented(edge).unwrap();
            row[1] + row[3] <= below[1]
        })
    }

    #[test]
    fn the_last_row_stays_clear_of_the_composer_as_it_grows() {
        use rune::{Key, KeyEvent, Mods};
        let mut rt = runtime(40);
        rt.poll = Some(crate::shell::poll);
        let (x, y) = rt.find("composer-input").unwrap();
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        settle(&mut rt);
        for _ in 0..2 {
            rt.key(KeyEvent { key: Key::Enter, mods: Mods { shift: true, ..Default::default() } });
            rt.key(KeyEvent { key: Key::Text("a".into()), mods: Default::default() });
        }
        assert!(stays_clear(&mut rt, "x39", "composer"), "a line typed");
        let queue = |count: usize| json!({ "type": "queue", "tabId": "a", "held": false, "messages": (0..count).map(|i| json!({ "id": format!("q{i}"), "text": "Then add a test" })).collect::<Vec<_>>() });
        send(&mut rt, queue(1));
        assert!(stays_clear(&mut rt, "x39", "queue"), "a queued message");
        send(&mut rt, queue(2));
        assert!(stays_clear(&mut rt, "x39", "queue"), "another");
        send(&mut rt, queue(0));
        assert!(stays_clear(&mut rt, "x39", "composer"), "the queue gone");
        send(&mut rt, json!({ "type": "session.event", "tabId": "a", "event": { "kind": "stopping", "since": 1.0, "unresponsive": false } }));
        assert!(stays_clear(&mut rt, "x39", "stop-notice"), "a stop that waits");
        assert_eq!(rt.scroll_at_bottom(THREAD), Some(true));
    }
}
