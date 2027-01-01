use crate::diff::{LineKind, line_diff};
use crate::format;
use crate::motion;
use crate::protocol::{HandoffEnd, StepKind, TextEdit, ThreadItem, ThreadRow, VisualPart};
use crate::shell::Comet;
use crate::theme;
use crate::cards::Lane;
use crate::thread_find::{Marks, Part};
use crate::threads::Thread;
use rune::{Color, El, GrowthSpec, Icon, Link, ScrollSpec, Span, Transition, Tx, col, el, icon, memo, row, text};
use rune_kit::{ButtonVariant, CopyButton, Highlight, IconButton, IconButtonVariant, Kit, Spinner};
use rune_theme_opencode::icons as ic;
use std::borrow::Cow;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::ops::Range;

pub const COLUMN: f32 = 720.0;
pub const LANE_EDGE: f32 = 16.0;
const LANE_PADDING: f32 = 24.0;
const ROW_GAP: f32 = 14.0;
const LANE_TOP: f32 = 10.0;
const ROW_ESTIMATE: f32 = 64.0;
pub const BUBBLE_SHARE: f32 = 0.8;
const BUBBLE_PAD_X: f32 = 14.0;
const SCROLL_TO_END: &str = "Scroll to end";
const STEP_HEIGHT: f32 = 24.0;
const STEP_ICON: f32 = crate::icons::SIZE;
const SPINNER: f32 = 14.0;
const DETAIL_INDENT: f32 = 22.0;
const STEP_LIST_MAX: f32 = 288.0;
const OUTPUT_MAX: f32 = 256.0;
// No taller than the list of steps. Else the find could not show all of an edit in it.
const EDIT_MAX: f32 = STEP_LIST_MAX;
const MESSAGE_IMAGE: [f32; 2] = [crate::images::ATTACHED_POINTS, 192.0];
const VISUAL_GAP: f32 = 10.0;
const BOX_RADIUS: f32 = 10.0;
const BUBBLE_RADIUS: f32 = 12.0;
/// The keys of the elements a match in the thread can sit in.
pub const STEPS: &str = "steps";
pub const DETAIL: &str = "detail";
pub const AREA: &str = "area";
const CUT_WORDS: &str = "Goes back to here";
const CUT_LINE: f32 = 16.0;
const CUT_OPACITY: f32 = 0.28;
const WASH: f32 = 0.14;
const PILL: f32 = 28.0;
const PILL_PAD: f32 = 12.0;
const PILL_MARK: f32 = 14.0;
const STEERED: &str = "Steered";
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

struct Ctx<'a> {
    s: &'a Comet,
    tab: &'a str,
    thread: &'a Thread,
    k: &'a Kit,
    size: f32,
    bubble_max: f32,
    now: f64,
    /// The message a rewind goes back to, while the user considers one.
    cut: Option<&'a str>,
}

impl Ctx<'_> {
    fn open(&self, id: &str) -> bool {
        self.thread.open.contains(id)
    }

    fn toggle(&self, id: &str) -> impl Fn(&mut Comet, &mut Tx) + 'static {
        let (tab, id) = (self.tab.to_owned(), id.to_owned());
        move |s: &mut Comet, tx: &mut Tx| {
            tx.motion_curve(motion::SWAP);
            s.threads.toggle(&tab, &id);
        }
    }
}

fn small(words: impl rune::IntoTextStr) -> El {
    text(words).font(crate::theme::text(13.0))
}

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
            |s: &Comet, i| Cow::Owned(active_thread(s).map_or_else(String::new, |t| t.rows[i].key().to_owned())),
            move |s: &Comet, i| lane_row(s, i, dark, lane),
        )
        .virtual_rows_version(thread.rows_version)
        .virtual_rows_append_only()
        .on_visible_rows(|s: &mut Comet, rows| {
            let Some(tab) = s.workspace.active.clone().filter(|tab| s.threads.get(tab).is_some()) else { return false };
            let thread = s.threads.get_mut(&tab);
            thread.place.visible = thread.rows.get(rows.clone()).into_iter().flatten().map(|row| row.key().to_owned()).collect();
            s.minimap.shows(thread, rows)
        });
    let key = format!("thread-{tab}");
    let at_tab = tab.to_owned();
    let mount_tab = tab.to_owned();
    let k = theme::kit(dark);
    let forked = s.workspace.tab(tab).and_then(|info| crate::lineage::forked_line(s, info, k)).map(|line| in_lane(line.px(LANE_PADDING).pt(LANE_TOP), lane));
    let scroll = col().key(key.clone()).w_full().h_full().scroll(ScrollSpec { stick_bottom: true }).on_at_bottom(move |s: &mut Comet, at| s.threads.get_mut(&at_tab).away_from_end = !at)
        .drawn_rect_into(&thread.place.view)
        .on_mount(move |s: &mut Comet, tx: &mut Tx| land(s, &mount_tab, tx))
        .children(forked)
        .child(list);
    let live = s.status == crate::shell::CoreState::Ready;
    col().w_full().grow(1.0).min_h(0.0).child(scroll).children(thread.away_from_end.then(|| scroll_to_end(&key, thread, lane, live, k))).children(crate::thread_find::bar(s, tab, k).map(|bar| crate::thread_find::over_lane(bar, lane)))
}

fn land(s: &Comet, tab: &str, tx: &mut Tx) {
    match s.threads.get(tab).and_then(Thread::left_at) {
        Some((row, at)) => tx.scroll_key_to(row_key(tab, row), at),
        None => tx.live_only(),
    }
}

pub fn row_key(tab: &str, row: &str) -> String {
    format!("thread-{tab}/rows/{row}")
}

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
    if before > 0.0 && height > before { tx.follow_edge() } else { tx.live_only() }
}

/// What goes on past the end of what shows, else where a press leads.
fn below(thread: &Thread, live: bool, k: &Kit) -> (&'static str, El) {
    let dot = |color| el().size(PILL_MARK, PILL_MARK).center().child(el().size(7.0, 7.0).radius(3.5).fill(color));
    let asks = || el().size(PILL_MARK, PILL_MARK).center().child(if live { motion::breathe(el().size(7.0, 7.0).radius(3.5).fill(k.c.warning.fg)) } else { el().size(7.0, 7.0).radius(3.5).fill(k.c.warning.fg) });
    if thread.approvals().next().is_some() {
        ("Needs approval", asks())
    } else if thread.pending_question().is_some() {
        ("Needs an answer", asks())
    } else if thread.busy {
        ("Working", if live { Spinner::new().size(PILL_MARK).build(k) } else { dot(k.c.text_muted) })
    } else {
        (SCROLL_TO_END, icon(&ic::CHEVRON_DOWN, crate::icons::SIZE).color(k.c.text_muted))
    }
}

fn scroll_to_end(thread_key: &str, thread: &Thread, lane: Option<Lane>, live: bool, k: &Kit) -> El {
    const FACE: &str = "scroll-to-end-face";
    let key = thread_key.to_owned();
    let (words, mark) = below(thread, live, k);
    let face = row().key(words).gap(6.0).items_center().child(mark).child(text(words).font(crate::theme::text(12.0)).color(k.c.text_muted));
    let face = row().key(FACE).child(motion::drop_in(face));
    let pill = row()
        .key("scroll-to-end")
        .h(PILL)
        .center()
        .radius(PILL / 2.0)
        .clip_rounded(PILL / 2.0)
        .label(if words == SCROLL_TO_END { words.to_owned() } else { format!("{words}. {SCROLL_TO_END}") })
        .fill(k.c.layer_01)
        .border(1.0, k.c.border_base)
        .role("button")
        .on_press(move |_: &mut Comet, tx: &mut Tx| tx.scroll_to_bottom(key.clone()))
        .child(face);
    let pill = match memo::layout_size(FACE) {
        Some([width, _]) => pill.animated_width(width + 2.0 * PILL_PAD, motion::SWAP),
        None => pill.px(PILL_PAD),
    };
    let rises = Transition::offset(0.0, 8.0).combined(Transition::opacity());
    let place = in_lane(row().w_full().justify_center().child(k.elevate(pill, &k.elevation.md)), lane);
    row().key("scroll-to-end-place").pin(Some(0.0), None, Some(0.0), Some(8.0)).transition(rises).transition_motion(motion::SWAP, motion::SWAP).child(place)
}

pub fn in_lane(content: El, lane: Option<Lane>) -> El {
    match lane {
        Some(lane) => row().w_full().child(content.w(lane.width).ml(lane.left)),
        None => col().w_full().items_center().px(LANE_EDGE).child(content.max_w(COLUMN)),
    }
}

fn active_thread(s: &Comet) -> Option<&Thread> {
    s.workspace.active.as_deref().and_then(|tab| s.threads.get(tab))
}

fn lane_row(s: &Comet, i: usize, dark: bool, lane: Option<Lane>) -> El {
    let (Some(tab), Some(thread)) = (s.workspace.active.as_deref(), active_thread(s)) else { return el() };
    let k = theme::kit(dark);
    let row_width = lane.map_or(COLUMN, |l| l.width.min(COLUMN)) - 2.0 * LANE_PADDING;
    let c = Ctx { s, tab, thread, k, size: s.account.text_size(), bubble_max: row_width.max(0.0) * BUBBLE_SHARE, now: format::now_ms(), cut: s.rewind.cut(s, tab) };
    let r = &thread.rows[i];
    let mut h = DefaultHasher::new();
    let gone = past_cut(&c, &thread.rows, i);
    let arrival = thread.arrived_at(r.key());
    (version(&c, r), gone, arrival.map(motion::Moment::id), lane.map(|l| (l.left.to_bits(), l.width.to_bits()))).hash(&mut h);
    memo(r.key().to_owned(), h.finish(), || {
        let wash = arrival.map(|at| motion::glow(el().key(format!("arrival-{}", at.id())).pin(Some(LANE_PADDING / 2.0), Some(-LANE_PADDING / 4.0), Some(LANE_PADDING / 2.0), Some(ROW_GAP / 2.0)).radius(BUBBLE_RADIUS).fill(k.c.text_accent.alpha(WASH)).inert()));
        let content = col().w_full().px(LANE_PADDING).pb(ROW_GAP).drawn_rect_into(&thread.place.row(r.key())).child(faded(row_view(&c, r), gone)).children(wash);
        in_lane(content, lane)
    })
}

fn holds(r: &ThreadRow, id: &str) -> bool {
    r.key() == id || matches!(r, ThreadRow::Fold { rows, .. } if rows.iter().any(|inner| inner.key() == id))
}

/// Whether a rewind takes row `i` of `rows` away, as it does each one after the message it goes back to.
fn past_cut(c: &Ctx, rows: &[ThreadRow], i: usize) -> bool {
    c.cut.and_then(|cut| rows.iter().position(|r| holds(r, cut))).is_some_and(|at| i > at)
}

fn faded(content: El, gone: bool) -> El {
    content.opacity(if gone { CUT_OPACITY } else { 1.0 }).opacity_motion(motion::SWAP)
}

fn cut_line(k: &Kit) -> El {
    let ink = k.c.warning.fg;
    let line = |inner: f32| motion::grow(el().h(1.0).grow(1.0).fill(ink).origin(inner, 0.5));
    row().key("cut").pin(Some(0.0), Some(-(ROW_GAP + CUT_LINE) / 2.0), Some(0.0), None).h(CUT_LINE).gap(8.0).items_center().inert().child(line(1.0)).child(text(CUT_WORDS).font(crate::theme::text(11.0)).color(ink)).child(line(0.0))
}

fn version(c: &Ctx, r: &ThreadRow) -> u64 {
    let mut h = DefaultHasher::new();
    c.cut.filter(|cut| holds(r, cut)).hash(&mut h);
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
        ThreadRow::Group { id, steps, live, summary, kind } => {
            (live, summary, kind).hash(h);
            open(id, h);
            for step in steps {
                c.thread.revision(step).hash(h);
                open(step, h);
                crate::thread_find::hash_marks(c.s, c.tab, step, h);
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
        ThreadRow::Working { since, .. } => (since.map(|since| working_seconds(c.s.now_ms, since)), c.s.status == crate::shell::CoreState::Ready).hash(h),
    }
}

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
        ThreadRow::Group { id, steps, live, summary, kind } => group_view(c, id, steps, *live, summary, *kind),
        ThreadRow::Fold { id, rows, duration_ms, stopped } => fold_view(c, id, rows, *duration_ms, *stopped),
        ThreadRow::Working { since, .. } => working_view(c, *since),
    }
}

fn hash_item(c: &Ctx, item: &ThreadItem, h: &mut DefaultHasher) {
    crate::thread_find::hash_marks(c.s, c.tab, item.id(), h);
    match item {
        ThreadItem::User { id, at, images, .. } if item.is_message() => {
            at.map(|at| format::message_time_key(at, c.now)).hash(h);
            for index in 0..images.len() {
                c.thread.pictures.size(id, index).hash(h);
            }
            (c.s.copied.key() == Some(id.as_str())).hash(h);
            (c.thread.busy, c.thread.can_stop(), c.thread.session_id.is_some(), c.s.tab_can(c.tab, "rewind"), c.s.tab_can(c.tab, "fork"), c.thread.before_handoff(id)).hash(h);
            c.thread.landed_as(id).map(|landed| landed.at.id()).hash(h);
        }
        ThreadItem::Text { id, at, .. } => {
            at.map(|at| format::message_time_key(at, c.now)).hash(h);
            (c.thread.pictures.files_landed(id), c.s.images.version()).hash(h);
            crate::reply::copied_for(c.s.copied.key(), id).hash(h);
        }
        ThreadItem::Visual { id, .. } => {
            (c.thread.pictures.files_landed(id), c.s.images.version()).hash(h);
            crate::reply::copied_for(c.s.copied.key(), id).hash(h);
        }
        ThreadItem::Changes { id, .. } => {
            (c.thread.latest_changes() == Some(id.as_str())).hash(h);
        }
        ThreadItem::Handoff { id, .. } => c.thread.handed_off_at(id).map(motion::Moment::id).hash(h),
        ThreadItem::User { .. }
        | ThreadItem::Compaction { .. }
        | ThreadItem::Error { .. }
        | ThreadItem::Notice { .. }
        | ThreadItem::Thinking { .. }
        | ThreadItem::Tool { .. }
        | ThreadItem::Result { .. }
        | ThreadItem::Permission { .. }
        | ThreadItem::Question { .. } => {}
    }
}


fn item_view(c: &Ctx, item: &ThreadItem) -> El {
    let k = c.k;
    let marks = crate::thread_find::marks(c.s, c.tab, item.id());
    match item {
        ThreadItem::User { text: words, self_started: true, .. } => self_started_view(k, words, &marks),
        ThreadItem::User { text: words, task: true, .. } => notice_view(k, words, false, &marks),
        ThreadItem::User { text: words, steered, waiting, images, .. } => {
            let pictures = (!images.is_empty()).then(|| row().gap(8.0).flex_wrap().justify_end().max_w(c.bubble_max).children(images.iter().enumerate().map(|(index, image)| message_image(c, item.id(), index, image))));
            let said = (!words.is_empty()).then(|| {
                let bubble = bubble(k, c.size, c.bubble_max, words, &marks);
                match c.thread.landed_as(item.id()) {
                    Some(landed) => bubble.matched(crate::composer::queued_flight(&landed.queued)),
                    None => bubble,
                }
            });
            let cut = c.cut == Some(item.id());
            let message = col().w_full().items_end().gap(4.0).children(steered.then(|| steer_mark(k, *waiting))).children(pictures).children(said);
            col()
                .w_full()
                .items_end()
                .gap(4.0)
                .hover_group()
                // Its buttons stay bright, since the pointer is on one of them.
                .child(faded(message, cut))
                .child(message_meta(c, item.id(), words, message_actions(c, item.id(), words, images).into_iter().flatten()))
                .children(cut.then(|| cut_line(k)))
        }
        ThreadItem::Text { text: words, done, interrupted, interrupted_reason, .. } => {
            let copied = c.s.copied.key();
            let document = if *done { crate::reply::document(words) } else { crate::reply::arriving(words) };
            let tab = c.tab.to_owned();
            let document = document.images(reply_images(c, item.id())).image_frame(move |image, frame| {
                let Some(path) = crate::reply::image_path(frame.src) else { return image };
                let (tab, small) = (tab.clone(), frame.image.clone());
                image.role("button").on_press(move |s: &mut Comet| s.view_reply_image(&tab, path.clone(), small.clone()))
            });
            let reply = crate::reply::interactive(document, c.tab, item.id(), None, copied, k).highlights(prose_marks(&marks, Part::Words)).style(theme::markdown(k, c.size)).selectable(true).build(k).selection_group(false);
            let cut = interrupted.then(|| text(cut_words(interrupted_reason.as_deref())).font(crate::theme::text(12.0)).color(k.c.text_faint));
            col().w_full().gap(4.0).hover_group().child(reply).children(cut).children(done.then(|| message_meta(c, item.id(), words, [])))
        }
        ThreadItem::Compaction { status, pre_tokens, post_tokens, error, .. } => compaction_view(c, status, *pre_tokens, *post_tokens, error.as_deref()),
        ThreadItem::Handoff { id, from, to } => handoff_view(c, id, from, to),
        ThreadItem::Error { message, .. } => error_view(k, c.size, message, &marks),
        ThreadItem::Notice { text: words, warning, .. } => notice_view(k, words, *warning, &marks),
        ThreadItem::Changes { id, files } => changes_view(c, id, files, &marks),
        ThreadItem::Visual { id, title, parts } => visual_view(c, id, title.as_deref(), parts, &marks),
        ThreadItem::Thinking { .. } | ThreadItem::Tool { .. } => step_in_thread(c, item),
        ThreadItem::Result { .. } | ThreadItem::Permission { .. } | ThreadItem::Question { .. } => el(),
    }
}

pub fn self_started_view(k: &Kit, words: &str, marks: &Marks) -> El {
    row()
        .gap(8.0)
        .items_center()
        .child(icon(&ic::OUTLINE_CONSOLE, STEP_ICON).color(k.c.text_faint))
        .child(marked(small(crate::format::one_line(words)).color(k.c.text_faint).truncate(), k, marks, Part::Words))
}

pub fn steer_mark(k: &Kit, waiting: bool) -> El {
    let words = if waiting { STEER_WAITING } else { STEERED };
    row().gap(4.0).items_center().child(icon(&ic::ARROW_UP_RIGHT, crate::icons::SIZE).color(k.c.text_faint)).child(text(words).font(crate::theme::text(12.0)).color(k.c.text_faint))
}

pub fn bubble(k: &Kit, size: f32, max_w: f32, words: &str, marks: &Marks) -> El {
    let ink = k.c.text_base;
    let said = marked(text(words.to_owned()), k, marks, Part::Words).wrap_anywhere().shrink().min_w(0.0).font(theme::thread_text(k, size)).color(ink).selectable(true).selection_color(k.selection());
    el().max_w(max_w).min_w(0.0).fill(k.c.layer_02).radius(BUBBLE_RADIUS).px(BUBBLE_PAD_X).py(9.0).child(with_links(said, words, ink))
}

fn cut_words(reason: Option<&str>) -> &'static str {
    match reason {
        Some("stopped") => "Stopped",
        Some("failed") => "Cut short by an error",
        _ => "Cut short by your message",
    }
}

pub fn notice_view(k: &Kit, words: &str, warning: bool, marks: &Marks) -> El {
    let (mark, color) = if warning { (&ic::WARNING, k.c.warning.fg) } else { (&ic::INFO, k.c.text_faint) };
    row().w_full().gap(6.0).items_start().child(icon(mark, crate::icons::SIZE).color(color).mt(2.0)).child(marked(small(words.to_owned()), k, marks, Part::Words).color(color).wrap().shrink().min_w(0.0).selectable(true))
}

fn marked(words: El, k: &Kit, marks: &Marks, part: Part) -> El {
    marked_piece(words, k, marks, part, 0..usize::MAX)
}

fn marked_piece(words: El, k: &Kit, marks: &Marks, part: Part, piece: Range<usize>) -> El {
    let marks = marks.of(part).flat_map(|(ranges, current)| ranges.iter().map(move |r| (r.clone(), current)));
    crate::find::marked(words, k.find_highlight_colors(), marks, piece)
}

fn prose_marks(marks: &Marks, part: Part) -> impl Iterator<Item = (Vec<Range<usize>>, Highlight)> {
    marks.of(part).map(|(ranges, current)| (ranges.to_vec(), crate::find::prose_mark(current)))
}

fn reply_images(c: &Ctx, id: &str) -> impl Fn(&str) -> Option<rune::Image> + 'static {
    let project = c.s.workspace.tab(c.tab).map(|t| t.project.clone());
    c.s.images.reply_loader(project, c.thread.pictures.files(id))
}

pub fn error_view(k: &Kit, size: f32, message: &str, marks: &Marks) -> El {
    let ink = k.c.danger.fg;
    let words = marked(text(message.to_owned()), k, marks, Part::Words).wrap().shrink().min_w(0.0).font(theme::thread_text(k, size)).color(ink).selectable(true);
    el().w_full().fill(k.c.danger.bg).radius(BOX_RADIUS).px(12.0).py(8.0).child(with_links(words, message, ink))
}

fn with_links(words: El, message: &str, ink: Color) -> El {
    let links = format::bare_links(message);
    let words = words.spans(links.iter().map(|r| Span::new(r.start, r.end).underline(ink)).collect::<Vec<_>>());
    links.into_iter().fold(words, |words, r| words.link(Link::new(r.clone(), &message[r]))).on_link(crate::reply::open_link)
}

fn message_meta(c: &Ctx, id: &str, words: &str, actions: impl IntoIterator<Item = El>) -> El {
    let k = c.k;
    let time = message_time(c, id).map(|time| text(time).font(crate::theme::text(12.0)).color(k.c.text_faint));
    let copied = c.s.copied.key() == Some(id);
    let (id, words) = (id.to_owned(), words.to_owned());
    let copy = CopyButton::new(words)
        .label("Copy message")
        .help("Copy")
        .copied_help("Copied")
        .copied_icon(&ic::CHECK)
        .copied_color(k.c.icon_muted)
        .copied(copied)
        .on_copy(move |s: &mut Comet, tx| s.copied.copy(&id, tx))
        .build(k);
    row().h(24.0).gap(6.0).items_center().group_opacity(0.0, 1.0).child(copy).children(actions).children(time)
}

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
        .help(if c.thread.can_stop() { format!("Stop {} to rewind", c.s.what_stops(c.tab)) } else { "Rewind and edit".to_owned() })
        .disabled(c.thread.can_stop())
        .on_press(move |s: &mut Comet, tx: &mut Tx| {
            s.ask_rewind(&rewind_tab, &rewind_message, &rewind_words, &rewind_images);
            tx.focus(crate::rewind::CONFIRM, false);
        })
        .build(k);
    let rewind = if c.thread.can_stop() {
        rewind
    } else {
        let (tab, message) = (tab.clone(), message.clone());
        rewind.on_hover_change(move |s: &mut Comet, over, _| s.rewind.preview(&tab, &message, over))
    };
    let fork = IconButton::new(&ic::FORK)
        .variant(IconButtonVariant::GhostMuted)
        .label("Fork from this message")
        .help("Fork from here")
        .on_press(move |s: &mut Comet| s.fork_from(&tab, &message))
        .build(k);
    let can = |feature: &str| c.s.tab_can(c.tab, feature);
    Some([can("rewind").then_some(rewind), can("fork").then_some(fork)].into_iter().flatten().collect())
}

fn message_image(c: &Ctx, message: &str, index: usize, image: &crate::protocol::ImageAttachment) -> El {
    let k = c.k;
    let Some((decoded, [w, h])) = c.thread.pictures.load(&c.s.images, message, index, image).and_then(|picture| Some((picture.clone(), picture.size()?))) else {
        return el().key(format!("picture-{index}")).size(MESSAGE_IMAGE[0], MESSAGE_IMAGE[1]).radius(BOX_RADIUS).fill(k.c.layer_02);
    };
    let scale = (MESSAGE_IMAGE[0] / w as f32).min(MESSAGE_IMAGE[1] / h as f32).min(1.0);
    let [w, h] = [w as f32 * scale, h as f32 * scale];
    let (tab, message) = (c.tab.to_owned(), message.to_owned());
    el().key(format!("picture-{index}")).size(w, h).radius(BOX_RADIUS).clip_rounded(BOX_RADIUS).border(1.0, k.c.border_base).pixels(decoded.pixels())
        .role("button")
        .label("Open image")
        .cursor(rune::Cursor::ZoomIn)
        .on_press(move |s: &mut Comet| s.view_attached_image(&tab, &message, index))
}

fn working_view(c: &Ctx, since: Option<f64>) -> El {
    let label = match since {
        Some(since) => format!("Working for {}", format::duration(working_seconds(c.s.now_ms, since) as f64 * 1000.0)),
        None => "Working…".to_owned(),
    };
    let mark = if c.s.status == crate::shell::CoreState::Ready { Spinner::new().size(SPINNER).build(c.k) } else { el().size(SPINNER, SPINNER).center().child(el().size(7.0, 7.0).radius(3.5).fill(c.k.c.text_faint)) };
    row().gap(8.0).items_center().child(mark).child(small(label).font(crate::theme::figures(13.0)).color(c.k.c.text_faint))
}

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

fn handoff_view(c: &Ctx, id: &str, from: &HandoffEnd, to: &HandoffEnd) -> El {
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
    let new = c.thread.handed_off_at(id).is_some();
    let line = |inner: f32| {
        let line = el().h(1.0).grow(1.0).fill(k.c.border_base).origin(inner, 0.5);
        if new { motion::grow(line) } else { line }
    };
    let ends = row().gap(8.0).items_center().shrink().min_w(0.0).child(side(from)).child(icon(&ic::ARROW_RIGHT, crate::icons::SIZE).color(ink)).child(side(to));
    row().w_full().gap(12.0).items_center().py(4.0).role("separator").label(format!("Handed off from {} to {}", words(from), words(to))).child(line(1.0)).child(ends).child(line(0.0))
}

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
        .child(small(label).color(k.c.text_faint).group_color(k.c.text_muted))
        .child(crate::icons::chevron(k, open))
        .hover_group()
        .on_press(c.toggle(id));
    col().w_full().gap(ROW_GAP).child(head).children(open.then(|| rows.iter().enumerate().map(|(i, inner)| revealed(faded(row_view(c, inner), past_cut(c, rows, i)).key(inner.key().to_owned()))).collect::<Vec<_>>()).into_iter().flatten())
}

fn group_view(c: &Ctx, id: &str, steps: &[String], live: bool, summary: &str, kind: Option<StepKind>) -> El {
    let k = c.k;
    let items: Vec<&ThreadItem> = steps.iter().filter_map(|step| c.thread.item(step)).collect();
    let Some(latest) = items.last() else { return el() };
    let open = c.open(id);
    let head = if live {
        let (kind, label) = step_name(latest);
        row().gap(8.0).items_center().h(STEP_HEIGHT).child(icon(kind_icon(kind), STEP_ICON).color(k.c.text_faint)).child(small(label.to_owned()).color(k.c.text_muted).truncate())
    } else {
        row().gap(8.0).items_center().h(STEP_HEIGHT).child(icon(kind_icon(kind.unwrap_or(StepKind::Other)), STEP_ICON).color(k.c.text_faint)).child(small(summary.to_owned()).color(k.c.text_muted).group_color(k.c.text_base).truncate())
    };
    let head = head.child(crate::icons::chevron(k, open)).key("group-head").role("button").expanded(open).hover_group().on_press(c.toggle(id));
    let head = row().w_full().child(head.shrink());
    let thought = (live && !open && matches!(latest, ThreadItem::Tool { .. }))
        .then(|| items.iter().rev().find_map(|i| match i {
            ThreadItem::Thinking { text: Some(_), label, .. } => Some(label.clone()),
            _ => None,
        }))
        .flatten()
        .map(|label| {
            let words = small(label).color(k.c.text_faint).wrap().max_lines(4).shrink().min_w(0.0);
            row().w_full().gap(8.0).child(icon(kind_icon(StepKind::Thought), STEP_ICON).color(k.c.text_faint).mt(3.0)).child(words)
        });
    let list = open.then(|| {
        revealed(col())
            .key(STEPS)
            .w_full()
            .max_h(STEP_LIST_MAX)
            .ml(7.0)
            .pl(13.0)
            .border_sides([0.0, 0.0, 0.0, 1.0], k.c.border_base)
            .scroll(ScrollSpec { stick_bottom: true })
            .child(col().w_full().children(items.iter().map(|step| step_in_thread(c, step).key(step.id().to_owned()))))
    });
    col().w_full().gap(6.0).children(thought).child(head).children(list)
}

/// What a click opens, in step with the chevron and the room it makes.
fn revealed(content: El) -> El {
    content.transition(Transition::opacity()).transition_motion(motion::SWAP, motion::SWAP)
}

fn step_name(item: &ThreadItem) -> (StepKind, &str) {
    match item {
        ThreadItem::Thinking { kind, label, .. } | ThreadItem::Tool { kind, label, .. } => (*kind, label),
        _ => (StepKind::Other, ""),
    }
}

fn step_in_thread(c: &Ctx, item: &ThreadItem) -> El {
    step_view(c.k, item, &crate::thread_find::marks(c.s, c.tab, item.id()), c.open(item.id()), c.toggle(item.id()))
}

pub fn step_view(k: &Kit, item: &ThreadItem, marks: &Marks, open: bool, on_toggle: impl Fn(&mut Comet, &mut Tx) + 'static) -> El {
    let (kind, label) = step_name(item);
    let failed = matches!(item, ThreadItem::Tool { result: Some(r), .. } if r.is_error && !r.stopped);
    let has_detail = match item {
        ThreadItem::Thinking { text, .. } => text.is_some(),
        ThreadItem::Tool { edits, result, kind, .. } => *kind == StepKind::Command || edits.as_ref().is_some_and(|e| !e.is_empty()) || result.is_some(),
        _ => false,
    };
    let open = has_detail && open;
    let ink = if failed { k.c.danger.fg } else { k.c.text_muted };
    let mut head = row()
        .key("step-head")
        .gap(8.0)
        .items_center()
        .h(STEP_HEIGHT)
        .w_full()
        .child(icon(kind_icon(kind), STEP_ICON).color(k.c.text_faint))
        .child(marked(small(label.to_owned()), k, marks, Part::Label).color(ink).truncate());
    if has_detail {
        head = head.child(crate::icons::chevron(k, open)).role("button").expanded(open).hover_group().on_press(on_toggle);
    }
    col().w_full().child(head).children(open.then(|| revealed(col()).key(DETAIL).w_full().pl(DETAIL_INDENT).mt(4.0).mb(8.0).child(step_detail(k, item, marks))))
}

fn step_detail(k: &Kit, item: &ThreadItem, marks: &Marks) -> El {
    match item {
        ThreadItem::Thinking { text: Some(words), .. } => crate::reply::document(words).highlights(prose_marks(marks, Part::Words)).style(theme::markdown(k, 13.0).text(k.c.text_muted)).selectable(true).build(k).selection_group(false),
        ThreadItem::Tool { file, edits: Some(edits), .. } if !edits.is_empty() => edit_view(k, file.as_deref().unwrap_or(""), edits, marks),
        ThreadItem::Tool { summary, kind, result, .. } => {
            let command = (*kind == StepKind::Command).then(|| marked(text(command_line(summary)), k, marks, Part::Words).font(crate::theme::mono(12.0)).color(k.c.text_base).wrap_anywhere().selectable(true));
            let output = match result {
                Some(r) if r.output.is_empty() => "(no output)".to_owned(),
                Some(r) => r.output.clone(),
                None => "Running…".to_owned(),
            };
            col()
                .key(AREA)
                .w_full()
                .max_h(OUTPUT_MAX)
                .radius(BOX_RADIUS)
                .fill(k.c.bg_deep)
                .border(1.0, k.c.border_base)
                .px(12.0)
                .py(10.0)
                .scroll(ScrollSpec { stick_bottom: false })
                .children(command)
                .child(marked(text(output), k, marks, Part::Output).font(crate::theme::mono(12.0)).color(k.c.text_muted).wrap_anywhere().selectable(true))
        }
        _ => el(),
    }
}

pub fn command_line(summary: &str) -> String {
    format!("$ {summary}")
}

pub fn edit_lines(edits: &[TextEdit]) -> Vec<(LineKind, &str)> {
    edits.iter().flat_map(|e| line_diff(&e.before, &e.after)).collect()
}

fn edit_view(k: &Kit, file: &str, edits: &[TextEdit], marks: &Marks) -> El {
    let lines = edit_lines(edits);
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
        .child(marked(text(file.to_owned()), k, marks, Part::Words).font(crate::theme::mono(12.0)).color(k.c.text_base).truncate().grow(1.0))
        .child(crate::ui::diff_changes(k, added as u32, removed as u32));
    let line_font = crate::theme::mono(12.0).lh(20.0);
    let body = col().key(AREA).w_full().max_h(EDIT_MAX).scroll(ScrollSpec { stick_bottom: false }).children(lines.iter().enumerate().map(|(i, (kind, line))| {
        let (mark, fill, ink) = match kind {
            LineKind::Add => ("+", Some(k.c.success.bg), k.c.success.fg),
            LineKind::Del => ("−", Some(k.c.danger.bg), k.c.danger.fg),
            LineKind::Same => (" ", None, k.c.text_muted),
        };
        let line_row = row().w_full().items_start().px(10.0).child(text(mark).font(line_font).color(ink).mr(8.0)).child(marked(text((*line).to_owned()), k, marks, Part::Row(i)).font(line_font).color(k.c.text_base).wrap_anywhere().grow(1.0).shrink().min_w(0.0).selectable(true));
        match fill {
            Some(fill) => line_row.fill(fill),
            None => line_row,
        }
    }));
    col().w_full().radius(BOX_RADIUS).clip_rounded(BOX_RADIUS).fill(k.c.bg_deep).border(1.0, k.c.border_base).child(head).child(body)
}


fn visual_view(c: &Ctx, id: &str, title: Option<&str>, parts: &[VisualPart], marks: &Marks) -> El {
    let k = c.k;
    let title = title.map(|words| marked(text(words.to_owned()), k, marks, Part::Words).font(crate::theme::medium(c.size)).color(k.c.text_base).wrap());
    let copied = c.s.copied.key();
    col().w_full().gap(VISUAL_GAP).children(title).children(parts.iter().enumerate().map(|(index, part)| match part {
        VisualPart::Markdown { text: words } => crate::reply::interactive(crate::reply::document(words).images(reply_images(c, id)), c.tab, &format!("{id}#{index}"), None, copied, k).highlights(prose_marks(marks, Part::Row(index))).style(theme::markdown(k, c.size)).selectable(true).build(k).selection_group(false),
        VisualPart::Actions { options } => row().w_full().gap(6.0).flex_wrap().children(options.iter().map(|option| {
            let (tab, words) = (c.tab.to_owned(), option.clone());
            crate::theme::small_button(option.clone()).on_press(move |s: &mut Comet| s.send_message(&tab, words.clone(), Vec::new(), false)).build(k)
        })),
    }))
}

fn changes_view(c: &Ctx, id: &str, files: &[crate::protocol::ChangedFile], marks: &Marks) -> El {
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
    let list = col().key(AREA).w_full().max_h(240.0).scroll(ScrollSpec { stick_bottom: false }).px(6.0).pb(6.0).children(files.iter().enumerate().map(|(i, f)| {
        let (dir, name) = f.path.rsplit_once('/').map_or(("", f.path.as_str()), |(d, n)| (d, n));
        let piece = |words: &str, from: usize| marked_piece(text(words.to_owned()).font(crate::theme::text(12.0)), k, marks, Part::Row(i), from..from + words.len());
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
                    .child(piece(name, f.path.len() - name.len()).color(k.c.text_base))
                    .children((!dir.is_empty()).then(|| piece(dir, 0).color(k.c.text_faint).truncate())),
            )
            .child(crate::ui::diff_changes(k, f.additions, f.deletions))
    }));
    col().w_full().radius(BOX_RADIUS).fill(theme::well(k.dark)).child(head).child(list)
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

    #[test]
    fn a_message_rewinds_only_while_neither_the_turn_nor_a_delegated_subagent_runs() {
        let mut rt = runtime(0);
        send(&mut rt, json!({ "type": "agents", "agents": [{ "id": "claude", "name": "Claude Code", "state": "ready", "features": ["rewind"], "models": [] }] }));
        send(&mut rt, json!({ "type": "thread.session", "tabId": "a", "sessionId": "s1", "agent": "claude" }));
        send(&mut rt, json!({ "type": "session.history", "tabId": "a", "items": [{ "type": "user", "id": "u1", "text": "Fix it" }] }));
        send(&mut rt, json!({ "type": "session.rows", "tabId": "a", "rows": [{ "type": "item", "id": "u1" }] }));
        for (busy, agent, status, help) in [
            (false, None, "running", "Rewind and edit"),
            (false, Some("codex"), "running", "Stop the subagents to rewind"),
            (true, Some("codex"), "running", "Stop Claude Code to rewind"),
            (false, Some("codex"), "running", "Stop the subagents to rewind"),
            (false, Some("codex"), "completed", "Rewind and edit"),
            (true, Some("codex"), "completed", "Stop Claude Code to rewind"),
        ] {
            let event = |event: Value| json!({ "type": "session.event", "tabId": "a", "event": event });
            send(&mut rt, event(json!({ "kind": "status", "busy": busy })));
            send(&mut rt, event(json!({ "kind": "subagent", "subagent": { "id": "s", "description": "Write tests", "agent": agent, "status": status, "startedAt": 0.0, "items": [] } })));
            settle(&mut rt);
            let rewind = rt.elements().into_iter().find(|e| e.label.as_deref() == Some("Rewind to this message")).expect("the rewind button");
            assert_eq!((rewind.help.as_deref(), rewind.disabled), (Some(help), help != "Rewind and edit"), "busy: {busy}, agent: {agent:?}, {status}");
        }
    }

    #[test]
    fn a_task_s_report_is_a_note_with_no_message_actions() {
        for task in [false, true] {
            let mut rt = runtime(0);
            send(&mut rt, json!({ "type": "agents", "agents": [{ "id": "claude", "name": "Claude Code", "state": "ready", "features": ["rewind", "fork"], "models": [] }] }));
            send(&mut rt, json!({ "type": "thread.session", "tabId": "a", "sessionId": "s1", "agent": "claude" }));
            let words = "Comet: The Codex subagent “Fix it” finished.";
            send(&mut rt, json!({ "type": "session.history", "tabId": "a", "items": [{ "type": "user", "id": "u1", "text": words, "at": 1.0, "task": task }] }));
            send(&mut rt, json!({ "type": "session.rows", "tabId": "a", "rows": [{ "type": "item", "id": "u1" }] }));
            settle(&mut rt);
            let elements = rt.elements();
            assert!(elements.iter().any(|e| e.text.as_deref() == Some(words)), "task: {task}");
            for action in ["Rewind to this message", "Copy message"] {
                assert_eq!(elements.iter().any(|e| e.label.as_deref() == Some(action)), !task, "{action}, task: {task}");
            }
        }
    }

    fn version_at(s: &Comet, i: usize, now: f64) -> u64 {
        let thread = s.threads.get("a").unwrap();
        let c = super::Ctx { s, tab: "a", thread, k: crate::theme::kit(true), size: s.account.text_size(), bubble_max: 500.0, now, cut: None };
        super::version(&c, &thread.rows[i])
    }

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

    fn scroll_up(rt: &mut Runtime<Comet>) -> (String, [f32; 4]) {
        let (x, y) = rt.find(THREAD).unwrap();
        rt.wheel(x, y, 1503.0);
        settle(rt);
        let row = rt.state.threads.get("a").unwrap().place.visible[1].clone();
        let (rect, _) = rt.presented(&row).unwrap();
        (row, rect)
    }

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
    fn a_thread_that_comes_back_at_its_end_in_a_taller_window_follows_the_rows_that_stream_in() {
        let mut rt = two_tabs();
        let (x, y) = rt.find(THREAD).unwrap();
        rt.wheel(x, y, 60.0);
        settle(&mut rt);
        assert!(rt.state.threads.get("a").unwrap().away_from_end);
        show(&mut rt, "b");
        rt.set_viewport((1280.0, 1000.0), 2.0);
        settle(&mut rt);
        show(&mut rt, "a");
        settle(&mut rt);
        assert_eq!(rt.scroll_at_bottom(THREAD), Some(true), "the whole end fits");
        for count in 61..70 {
            add(&mut rt, count);
            settle(&mut rt);
            assert_eq!(rt.scroll_at_bottom(THREAD), Some(true), "with {count} rows");
        }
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

    #[test]
    fn a_reply_that_was_cut_says_why() {
        for (reason, words) in [(json!("steered"), "Cut short by your message"), (json!("stopped"), "Stopped"), (json!("failed"), "Cut short by an error"), (Value::Null, "Cut short by your message")] {
            let mut rt = runtime(1);
            send(&mut rt, json!({ "type": "session.event", "tabId": "a", "event": { "kind": "item", "item": { "type": "text", "id": "x0", "text": "Half a", "done": true, "interrupted": true, "interruptedReason": reason } } }));
            settle(&mut rt);
            assert!(rt.elements().iter().any(|e| e.text.as_deref() == Some(words)), "{reason}: {words}");
        }
    }

    fn with_step(rt: &mut Runtime<Comet>, count: usize, group: Value) {
        let step = json!({ "type": "tool", "id": "s1", "name": "Bash", "summary": "make", "label": "Ran make", "kind": "command", "result": { "output": "a line\n".repeat(60), "isError": false } });
        send(rt, json!({ "type": "session.event", "tabId": "a", "event": { "kind": "item", "item": step } }));
        send(rt, json!({ "type": "session.rows.patch", "tabId": "a", "from": count, "rows": [group] }));
        settle(rt);
    }

    fn shows(rt: &Runtime<Comet>, words: &str) -> bool {
        rt.elements().iter().any(|e| e.text.as_deref() == Some(words))
    }

    #[test]
    fn a_live_group_that_closes_as_its_one_step_stays_in_place_with_the_step_as_it_was() {
        for (height, away, open) in [(820.0, 0.0, true), (820.0, 0.0, false), (820.0, 100.0, true), (420.0, 60.0, true)] {
            let case = format!("{height} high, {away} up, open: {open}");
            let mut rt = runtime(20);
            rt.set_viewport((1280.0, height), 2.0);
            with_step(&mut rt, 20, json!({ "type": "group", "id": "group:s1", "steps": ["s1"], "live": true, "summary": "Ran a command", "kind": "command" }));
            if open {
                rt.update(|s, _| ["group:s1", "s1"].iter().for_each(|id| s.threads.toggle("a", id)));
                settle(&mut rt);
            }
            let ([x, y, ..], _) = rt.presented(THREAD).unwrap();
            for by in [-5000.0, away] {
                rt.wheel(x + 4.0, y + 50.0, by);
                settle(&mut rt);
            }
            let top = |rt: &Runtime<Comet>, head: &str| rt.presented(head).map(|(rect, _)| rect[1]);
            let before = top(&rt, "group-head").unwrap();
            send(&mut rt, json!({ "type": "session.event", "tabId": "a", "event": { "kind": "item", "item": text("x20") } }));
            send(&mut rt, json!({ "type": "session.rows.patch", "tabId": "a", "from": 20, "rows": [{ "type": "item", "id": "s1" }, { "type": "item", "id": "x20" }] }));
            let tops: Vec<f32> = (0..60).map(|_| (rt.frame(1.0 / 60.0), top(&rt, "step-head").unwrap_or(f32::INFINITY)).1).collect();
            if away > 0.0 {
                assert!(tops.iter().all(|at| (at - before).abs() < 1.0), "{case}: from {before} to {tops:?}");
            } else {
                assert!(before + 1.0 > tops[0] && tops.is_sorted_by(|a, b| a >= b), "{case}: the row only moves up, as the thread follows its end: from {before} to {tops:?}");
                assert_eq!(rt.scroll_at_bottom(THREAD), Some(true), "{case}");
            }
            assert_eq!(shows(&rt, "$ make"), open, "{case}");
        }
    }

    #[test]
    fn a_group_of_one_step_from_an_older_core_opens_to_its_step() {
        let mut rt = runtime(1);
        with_step(&mut rt, 1, json!({ "type": "group", "id": "group:s1", "steps": ["s1"], "live": false, "summary": "Ran a command" }));
        assert!(shows(&rt, "Ran a command") && !shows(&rt, "Ran make"));
        let (x, y) = rt.find("group-head").unwrap();
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        settle(&mut rt);
        assert!(shows(&rt, "Ran make"));
    }

    fn heights(rt: &Runtime<Comet>, words: &str) -> Vec<f32> {
        rt.elements().iter().filter(|e| !e.path.contains("question-fold-body") && e.text.as_deref().is_some_and(|text| text.trim_start_matches("· ").starts_with(words))).map(|e| e.rect[3]).collect()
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

    #[test]
    fn many_images_stay_in_the_lane_in_a_message_and_in_the_composer() {
        let mut rt = runtime(1);
        let images = vec![crate::images::tests::bitmap(4, 4); 24];
        rt.update(|s, _| s.drafts.put_after("a", "Look", &images));
        let [mut item, rows] = message_with(&images[0]);
        item["event"]["item"]["images"] = json!(images);
        send(&mut rt, item);
        send(&mut rt, rows);
        settle(&mut rt);
        let lane = rt.presented("composer").unwrap().0;
        for key in (0..24).flat_map(|i| [format!("picture-{i}"), format!("image-{i}")]) {
            let rect = rt.presented(&key).unwrap_or_else(|| panic!("{key} shows")).0;
            assert!(rect[0] >= lane[0] && rect[0] + rect[2] <= lane[0] + lane[2], "{key}: {rect:?}");
        }
    }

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
        (0..4).for_each(|_| settle(&mut rt));
        assert!(rt.state.drafts.attached("a").is_empty(), "the message went");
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
        let path = "/remote/assets/logo.png";
        let reply = json!({ "type": "text", "id": "x0", "text": format!("![Logo]({path})"), "done": true });
        send(&mut rt, json!({ "type": "session.event", "tabId": "a", "event": { "kind": "item", "item": reply } }));
        settle(&mut rt);
        let asked = rt.state.sent().into_iter().find(|m| m["type"] == "asset.get").expect("the reply asks the core for the image");
        assert_eq!(asked["kind"], "image");
        assert_eq!(asked["path"], path);
        let key = asked["key"].as_str().unwrap().to_owned();
        let data = crate::base64::encode(include_bytes!("../assets/Comet.icon/Assets/logo.png"));
        send(&mut rt, json!({ "type": "asset", "key": key, "mediaType": "image/png", "data": data }));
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

    #[test]
    fn reconnecting_core_rebuilds_memoized_working_row_and_stops_spinner_frames() {
        let mut rt = runtime(1);
        let has_static_dot = |rt: &Runtime<Comet>| {
            let elements = rt.elements();
            let row = elements.iter().find(|e| e.key.as_deref() == Some("w1")).expect("working row");
            let inside = format!("{}/", row.path);
            elements.iter().any(|e| e.path.starts_with(&inside) && e.rect[2] == 7.0 && e.rect[3] == 7.0)
        };
        send(&mut rt, json!({ "type": "session.event", "tabId": "a", "event": { "kind": "status", "busy": true } }));
        send(&mut rt, json!({ "type": "session.rows", "tabId": "a", "rows": [{ "type": "working", "id": "w1", "since": 0.0 }] }));
        rt.frame(1.0 / 60.0);
        assert!(!has_static_dot(&rt));
        let ready_version = version_at(&rt.state, 0, 0.0);

        rt.update(|s, tx| s.receive_in(crate::core::Event::Reconnecting { reason: "lost".into(), attempt: 1 }, tx));
        assert!(rt.state.threads.get("a").unwrap().has_working_row());
        assert_ne!(version_at(&rt.state, 0, 0.0), ready_version);

        rt.frame(1.0 / 60.0);
        assert!(has_static_dot(&rt), "reconnecting working row must replace the animating Spinner with a static dot");
        rt.frame(2.0);
        rt.schedule_pending_wakes();
        assert!(rt.wake_deadline().is_none(), "reconnecting working row must schedule no wake");
    }
}
