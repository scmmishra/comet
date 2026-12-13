// One libghostty-vt terminal, set up by the shim in vt/comet-vt.c as the core sets up its own. Every call into the
// library is here. Each `unsafe` block relies on the same rule: the handles are made in `Vt::new`, freed only in
// `Drop`, and used from one thread, since raw pointers keep `Vt` from leaving it.
use super::ghostty::*;
use std::ffi::{c_char, c_int, c_void};
use std::ptr::{null, null_mut};

const ANSWER_ROOM: usize = 4096;

// The Ghostty commit whose snapshots this app reads.
pub fn snapshot_format() -> String {
    // SAFETY: the shim returns a string literal that lives as long as the program.
    unsafe { std::ffi::CStr::from_ptr(comet_vt_snapshot_format()) }.to_string_lossy().into_owned()
}
// How many steps a search takes before it gives the app its frame back.
const SEARCH_STEPS: usize = 4;

// A cell of the whole screen, history included, counted from its top.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub struct At {
    pub row: usize,
    pub col: usize,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Range {
    pub start: At,
    pub end: At,
    pub block: bool,
}

pub struct Colors {
    pub fg: (GhosttyColorRgb, GhosttyColorRgb),
    pub bg: (GhosttyColorRgb, GhosttyColorRgb),
    pub cursor: (Option<GhosttyColorRgb>, Option<GhosttyColorRgb>),
    pub palette: Box<[GhosttyColorRgb; 256]>,
    pub default_palette: Box<[GhosttyColorRgb; 256]>,
}

pub struct RawCell<'a> {
    pub text: &'a str,
    pub wide: c_int,
    pub style: Option<GhosttyStyle>,
}

pub trait Reader {
    fn row(&mut self, wraps: bool);
    fn cell(&mut self, cell: RawCell<'_>);
}

#[derive(Clone, Copy)]
pub enum Mark {
    Anchor,
    From,
    To,
}

pub struct Vt {
    vt: *mut CometVt,
    term: GhosttyTerminal,
    render: GhosttyRenderState,
    rows: GhosttyRenderStateRowIterator,
    cells: GhosttyRenderStateRowCells,
    encoder: GhosttyKeyEncoder,
    key: GhosttyKeyEvent,
    search: GhosttySearch,
    marks: [GhosttyTrackedGridRef; 3],
}

fn made<T>(make: impl FnOnce(*mut T) -> GhosttyResult) -> T
where
    T: Copy,
{
    let mut out = std::mem::MaybeUninit::<T>::uninit();
    assert_eq!(make(out.as_mut_ptr()), GHOSTTY_SUCCESS, "Comet could not make a terminal screen");
    // SAFETY: the library wrote the handle, as its success says.
    unsafe { out.assume_init() }
}

impl Vt {
    pub fn new(cols: u16, rows: u16) -> Vt {
        // SAFETY: the shim makes the terminal and its render state, and each `new` writes a handle on success.
        unsafe {
            let vt = comet_vt_new(cols, rows);
            assert!(!vt.is_null(), "Comet could not make a terminal screen");
            let render = comet_vt_render_state(vt);
            assert!(!render.is_null(), "Comet could not make a terminal screen");
            Vt {
                vt,
                term: comet_vt_terminal(vt),
                render,
                rows: made(|out| ghostty_render_state_row_iterator_new(null(), out)),
                cells: made(|out| ghostty_render_state_row_cells_new(null(), out)),
                encoder: made(|out| ghostty_key_encoder_new(null(), out)),
                key: made(|out| ghostty_key_event_new(null(), out)),
                search: null_mut(),
                marks: [null_mut(); 3],
            }
        }
    }

    // The bytes the terminal answers, if the output asked it anything.
    pub fn write(&mut self, bytes: &[u8]) -> Vec<u8> {
        // SAFETY: `bytes` is valid for its length, and `room` takes at most its own length.
        unsafe {
            let mut waiting = comet_vt_write(self.vt, bytes.as_ptr(), bytes.len());
            let mut answers = Vec::with_capacity(waiting);
            let mut room = [0u8; ANSWER_ROOM];
            while waiting > 0 {
                let taken = comet_vt_take(self.vt, room.as_mut_ptr(), room.len());
                answers.extend_from_slice(&room[..taken]);
                waiting -= taken;
            }
            answers
        }
    }

    pub fn retitled(&mut self) -> bool {
        // SAFETY: see the top of the file.
        unsafe { comet_vt_retitled(self.vt) }
    }

    pub fn title(&self) -> String {
        let mut title = GhosttyString { ptr: null(), len: 0 };
        // SAFETY: the title stays valid until the terminal changes, and it is copied at once.
        unsafe {
            if self.get(GHOSTTY_TERMINAL_DATA_TITLE, &mut title) && !title.ptr.is_null() {
                return String::from_utf8_lossy(std::slice::from_raw_parts(title.ptr, title.len)).into_owned();
            }
        }
        String::new()
    }

    pub fn hold(&self) -> u64 {
        // SAFETY: see the top of the file.
        unsafe { comet_vt_hold(self.vt) }
    }

    pub fn release(&mut self) {
        // SAFETY: see the top of the file.
        unsafe { comet_vt_release(self.vt) }
    }

    pub fn clear(&mut self) {
        // SAFETY: `made` holds the bytes the clear wrote, which the copy lets go.
        unsafe {
            let mut made = vec![0u8; comet_vt_clear(self.vt)];
            comet_vt_copy_made(self.vt, made.as_mut_ptr());
        }
    }

    // The core makes the snapshots an app restores, and a test of the app makes its own.
    #[cfg(test)]
    pub fn snapshot(&mut self) -> Vec<u8> {
        // SAFETY: `made` holds the bytes the snapshot wrote, which the copy lets go.
        unsafe {
            let mut made = vec![0u8; comet_vt_snapshot(self.vt)];
            comet_vt_copy_made(self.vt, made.as_mut_ptr());
            made
        }
    }

    // Takes the state of a snapshot in place of its own, and says whether the snapshot decoded.
    pub fn restore(&mut self, snapshot: &[u8]) -> bool {
        // SAFETY: the marks and the search belong to the terminal a restore frees, so they go first. The terminal and
        // the render state are read again, since the shim made new ones.
        unsafe {
            for mark in &mut self.marks {
                ghostty_tracked_grid_ref_free(std::mem::replace(mark, null_mut()));
            }
            ghostty_search_free(std::mem::replace(&mut self.search, null_mut()));
            if !comet_vt_restore(self.vt, snapshot.as_ptr(), snapshot.len()) {
                return false;
            }
            self.term = comet_vt_terminal(self.vt);
            self.render = comet_vt_render_state(self.vt);
            assert!(!self.render.is_null(), "Comet could not make a terminal screen");
            true
        }
    }

    pub fn resize(&mut self, cols: u16, rows: u16) {
        // SAFETY: see the top of the file.
        unsafe { comet_vt_resize(self.vt, cols, rows) };
    }

    pub fn set_host(&mut self, rgb: &[u8; 54], cell: (u32, u32), dark: bool) {
        // SAFETY: the shim reads the 54 bytes `rgb` holds.
        unsafe { comet_vt_set_host(self.vt, rgb.as_ptr(), cell.0, cell.1, dark) }
    }

    fn get<T>(&self, data: c_int, out: &mut T) -> bool {
        // SAFETY: each caller passes the type the library writes for `data`.
        unsafe { ghostty_terminal_get(self.term, data, (out as *mut T).cast()) == GHOSTTY_SUCCESS }
    }

    pub fn mode(&self, mode: GhosttyMode) -> bool {
        let mut query = GhosttyTerminalModeConfig { mode, value: false };
        self.get(GHOSTTY_TERMINAL_DATA_MODE, &mut query) && query.value
    }

    pub fn alt_screen(&self) -> bool {
        let mut screen: c_int = 0;
        self.get(GHOSTTY_TERMINAL_DATA_ACTIVE_SCREEN, &mut screen) && screen == GHOSTTY_TERMINAL_SCREEN_ALTERNATE
    }

    pub fn kitty_flags(&self) -> u8 {
        let mut flags = 0u8;
        self.get(GHOSTTY_TERMINAL_DATA_KITTY_KEYBOARD_FLAGS, &mut flags);
        flags
    }

    pub fn scrollbar(&self) -> GhosttyTerminalScrollbar {
        let mut bar = GhosttyTerminalScrollbar::default();
        self.get(GHOSTTY_TERMINAL_DATA_SCROLLBAR, &mut bar);
        bar
    }

    pub fn scroll(&mut self, delta: isize) {
        let by = GhosttyTerminalScrollViewport { tag: GHOSTTY_SCROLL_VIEWPORT_DELTA, value: GhosttyTerminalScrollViewportValue { delta } };
        // SAFETY: the tag names the union's field that is set.
        unsafe { ghostty_terminal_scroll_viewport(self.term, by) }
    }

    pub fn scroll_to(&mut self, row: usize) {
        let to = GhosttyTerminalScrollViewport { tag: GHOSTTY_SCROLL_VIEWPORT_ROW, value: GhosttyTerminalScrollViewportValue { row } };
        // SAFETY: the tag names the union's field that is set.
        unsafe { ghostty_terminal_scroll_viewport(self.term, to) }
    }

    pub fn colors(&self) -> Colors {
        let rgb = |data| {
            let mut color = GhosttyColorRgb::default();
            self.get(data, &mut color).then_some(color)
        };
        let mut palette = Box::new([GhosttyColorRgb::default(); 256]);
        let mut default_palette = palette.clone();
        self.get(GHOSTTY_TERMINAL_DATA_COLOR_PALETTE, &mut *palette);
        self.get(GHOSTTY_TERMINAL_DATA_COLOR_PALETTE_DEFAULT, &mut *default_palette);
        let pair = |now, then| (rgb(now).unwrap_or_default(), rgb(then).unwrap_or_default());
        Colors {
            fg: pair(GHOSTTY_TERMINAL_DATA_COLOR_FOREGROUND, GHOSTTY_TERMINAL_DATA_COLOR_FOREGROUND_DEFAULT),
            bg: pair(GHOSTTY_TERMINAL_DATA_COLOR_BACKGROUND, GHOSTTY_TERMINAL_DATA_COLOR_BACKGROUND_DEFAULT),
            cursor: (rgb(GHOSTTY_TERMINAL_DATA_COLOR_CURSOR), rgb(GHOSTTY_TERMINAL_DATA_COLOR_CURSOR_DEFAULT)),
            palette,
            default_palette,
        }
    }

    // Brings the frame up to the terminal, unless the program holds its output back. The frame then stays as the
    // hold found it.
    pub fn update(&self) {
        if self.hold() == 0 {
            // SAFETY: see the top of the file.
            unsafe { ghostty_render_state_update(self.render, self.term) };
        }
    }

    pub fn cursor(&self) -> GhosttyRenderStateCursor {
        let mut cursor: GhosttyRenderStateCursor = sized();
        // SAFETY: the library writes a sized cursor.
        unsafe { ghostty_render_state_get(self.render, GHOSTTY_RENDER_STATE_DATA_CURSOR, (&mut cursor as *mut GhosttyRenderStateCursor).cast()) };
        cursor
    }

    pub fn read(&self, reader: &mut impl Reader) {
        let mut text = Vec::<u8>::with_capacity(16);
        // SAFETY: the iterator and the cells are filled from the frame and read before it changes. Each `get` writes
        // the type its key names, and a grapheme goes into a buffer of the length the library asks for.
        unsafe {
            let mut rows = self.rows;
            ghostty_render_state_get(self.render, GHOSTTY_RENDER_STATE_DATA_ROW_ITERATOR, (&mut rows as *mut GhosttyRenderStateRowIterator).cast());
            while ghostty_render_state_row_iterator_next(rows) {
                let (mut raw, mut wraps): (GhosttyRow, bool) = (0, false);
                ghostty_render_state_row_get(rows, GHOSTTY_RENDER_STATE_ROW_DATA_RAW, (&mut raw as *mut GhosttyRow).cast());
                ghostty_row_get(raw, GHOSTTY_ROW_DATA_WRAP, (&mut wraps as *mut bool).cast());
                reader.row(wraps);
                let mut cells = self.cells;
                ghostty_render_state_row_get(rows, GHOSTTY_RENDER_STATE_ROW_DATA_CELLS, (&mut cells as *mut GhosttyRenderStateRowCells).cast());
                while ghostty_render_state_row_cells_next(cells) {
                    let (mut cell, mut wide, mut styled): (GhosttyCell, c_int, bool) = (0, 0, false);
                    ghostty_render_state_row_cells_get(cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_RAW, (&mut cell as *mut GhosttyCell).cast());
                    ghostty_cell_get(cell, GHOSTTY_CELL_DATA_WIDE, (&mut wide as *mut c_int).cast());
                    ghostty_render_state_row_cells_get(cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_HAS_STYLING, (&mut styled as *mut bool).cast());
                    let style = styled.then(|| {
                        let mut style: GhosttyStyle = sized();
                        ghostty_render_state_row_cells_get(cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_STYLE, (&mut style as *mut GhosttyStyle).cast());
                        style
                    });
                    let mut buffer = GhosttyBuffer { ptr: text.as_mut_ptr(), cap: text.capacity(), len: 0 };
                    let mut got = ghostty_render_state_row_cells_get(cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_GRAPHEMES_UTF8, (&mut buffer as *mut GhosttyBuffer).cast());
                    if got == GHOSTTY_OUT_OF_SPACE {
                        text.reserve(buffer.len);
                        buffer = GhosttyBuffer { ptr: text.as_mut_ptr(), cap: text.capacity(), len: 0 };
                        got = ghostty_render_state_row_cells_get(cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_GRAPHEMES_UTF8, (&mut buffer as *mut GhosttyBuffer).cast());
                    }
                    let bytes = if got == GHOSTTY_SUCCESS { std::slice::from_raw_parts(text.as_ptr(), buffer.len) } else { &[] };
                    reader.cell(RawCell { text: std::str::from_utf8(bytes).unwrap_or("\u{fffd}"), wide, style });
                }
            }
        }
    }

    fn point(at: At, tag: c_int) -> GhosttyPoint {
        let coordinate = GhosttyPointCoordinate { x: at.col as u16, y: at.row as u32 };
        GhosttyPoint { tag, value: GhosttyPointValue { coordinate } }
    }

    fn grid_ref(&self, at: At, tag: c_int) -> Option<GhosttyGridRef> {
        let mut out: GhosttyGridRef = sized();
        // SAFETY: the library writes a sized grid reference.
        (unsafe { ghostty_terminal_grid_ref(self.term, Self::point(at, tag), &mut out) } == GHOSTTY_SUCCESS).then_some(out)
    }

    fn at(&self, grid_ref: &GhosttyGridRef) -> Option<At> {
        let mut out = GhosttyPointCoordinate::default();
        // SAFETY: `grid_ref` came from this terminal, and nothing changed it since.
        let found = unsafe { ghostty_terminal_point_from_grid_ref(self.term, grid_ref, GHOSTTY_POINT_TAG_SCREEN, &mut out) } == GHOSTTY_SUCCESS;
        found.then_some(At { row: out.y as usize, col: out.x as usize })
    }

    pub fn screen_at(&self, row: usize, col: usize) -> Option<At> {
        self.at(&self.grid_ref(At { row, col }, GHOSTTY_POINT_TAG_VIEWPORT)?)
    }

    pub fn wide(&self, at: At) -> c_int {
        let Some(grid_ref) = self.grid_ref(at, GHOSTTY_POINT_TAG_SCREEN) else { return 0 };
        let (mut cell, mut wide): (GhosttyCell, c_int) = (0, 0);
        // SAFETY: `grid_ref` is fresh, and `get` writes the cell's width tag.
        unsafe {
            if ghostty_grid_ref_cell(&grid_ref, &mut cell) == GHOSTTY_SUCCESS {
                ghostty_cell_get(cell, GHOSTTY_CELL_DATA_WIDE, (&mut wide as *mut c_int).cast());
            }
        }
        wide
    }

    pub fn hyperlink(&self, at: At) -> Option<String> {
        let grid_ref = self.grid_ref(at, GHOSTTY_POINT_TAG_SCREEN)?;
        let mut len = 0usize;
        // SAFETY: the first call asks for the length, and the second writes into a buffer that long.
        unsafe {
            if ghostty_grid_ref_hyperlink_uri(&grid_ref, null_mut(), 0, &mut len) != GHOSTTY_OUT_OF_SPACE || len == 0 {
                return None;
            }
            let mut uri = vec![0u8; len];
            (ghostty_grid_ref_hyperlink_uri(&grid_ref, uri.as_mut_ptr(), len, &mut len) == GHOSTTY_SUCCESS).then(|| String::from_utf8_lossy(&uri[..len]).into_owned())
        }
    }

    // A cell the terminal keeps track of as output moves it, until the mark moves or goes.
    pub fn mark(&mut self, mark: Mark, at: Option<At>) {
        let slot = &mut self.marks[mark as usize];
        // SAFETY: a mark is null or a tracked reference of this terminal, freed once.
        unsafe {
            ghostty_tracked_grid_ref_free(std::mem::replace(slot, null_mut()));
            if let Some(at) = at {
                ghostty_terminal_grid_ref_track(self.term, Self::point(at, GHOSTTY_POINT_TAG_SCREEN), slot);
            }
        }
    }

    pub fn marked(&self, mark: Mark) -> Option<At> {
        let tracked = self.marks[mark as usize];
        let mut out = GhosttyPointCoordinate::default();
        // SAFETY: as in `mark`.
        let found = !tracked.is_null() && unsafe { ghostty_tracked_grid_ref_point(tracked, GHOSTTY_POINT_TAG_SCREEN, &mut out) } == GHOSTTY_SUCCESS;
        found.then_some(At { row: out.y as usize, col: out.x as usize })
    }

    fn selection_of(&self, range: Range) -> Option<GhosttySelection> {
        let mut selection: GhosttySelection = sized();
        selection.start = self.grid_ref(range.start, GHOSTTY_POINT_TAG_SCREEN)?;
        selection.end = self.grid_ref(range.end, GHOSTTY_POINT_TAG_SCREEN)?;
        selection.rectangle = range.block;
        Some(selection)
    }

    fn range_of(&self, selection: &GhosttySelection) -> Option<Range> {
        let (a, b) = (self.at(&selection.start)?, self.at(&selection.end)?);
        let (start, end) = if selection.rectangle {
            (At { row: a.row.min(b.row), col: a.col.min(b.col) }, At { row: a.row.max(b.row), col: a.col.max(b.col) })
        } else {
            (a.min(b), a.max(b))
        };
        Some(Range { start, end, block: selection.rectangle })
    }

    pub fn select(&mut self, range: Option<Range>) {
        let selection = range.and_then(|range| self.selection_of(range));
        let value = selection.as_ref().map_or(null(), |s| (s as *const GhosttySelection).cast::<c_void>());
        // SAFETY: the library copies the selection, or clears it for null.
        unsafe { ghostty_terminal_set(self.term, GHOSTTY_TERMINAL_OPT_SELECTION, value) };
    }

    pub fn selection(&self) -> Option<Range> {
        let mut selection: GhosttySelection = sized();
        self.get(GHOSTTY_TERMINAL_DATA_SELECTION, &mut selection).then_some(())?;
        self.range_of(&selection)
    }

    pub fn word(&self, at: At, boundaries: &[u32]) -> Option<Range> {
        let mut options: GhosttyTerminalSelectWordOptions = sized();
        options.r#ref = self.grid_ref(at, GHOSTTY_POINT_TAG_SCREEN)?;
        (options.boundary_codepoints, options.boundary_codepoints_len) = (boundaries.as_ptr(), boundaries.len());
        let mut out: GhosttySelection = sized();
        // SAFETY: `boundaries` outlives the call.
        (unsafe { ghostty_terminal_select_word(self.term, &options, &mut out) } == GHOSTTY_SUCCESS).then_some(())?;
        self.range_of(&out)
    }

    pub fn line(&self, at: At) -> Option<Range> {
        let mut options: GhosttyTerminalSelectLineOptions = sized();
        options.r#ref = self.grid_ref(at, GHOSTTY_POINT_TAG_SCREEN)?;
        let mut out: GhosttySelection = sized();
        // SAFETY: a null whitespace list takes Ghostty's own.
        (unsafe { ghostty_terminal_select_line(self.term, &options, &mut out) } == GHOSTTY_SUCCESS).then_some(())?;
        self.range_of(&out)
    }

    pub fn all(&self) -> Option<Range> {
        let mut out: GhosttySelection = sized();
        // SAFETY: the library writes a sized selection.
        (unsafe { ghostty_terminal_select_all(self.term, &mut out) } == GHOSTTY_SUCCESS).then_some(())?;
        self.range_of(&out)
    }

    // The text in `range`, with the rows the terminal wrapped joined. `trim` drops the blanks at the end of each row.
    pub fn text(&self, range: Range, trim: bool) -> Option<String> {
        let selection = self.selection_of(range)?;
        let options = GhosttyTerminalSelectionFormatOptions { selection: &selection, emit: GHOSTTY_FORMATTER_FORMAT_PLAIN, unwrap: true, trim, ..sized() };
        let (mut ptr, mut len) = (null_mut::<u8>(), 0usize);
        // SAFETY: the library allocates the text, which is copied and then freed with the same allocator.
        unsafe {
            if ghostty_terminal_selection_format_alloc(self.term, null(), options, &mut ptr, &mut len) != GHOSTTY_SUCCESS || ptr.is_null() {
                return None;
            }
            let text = String::from_utf8_lossy(std::slice::from_raw_parts(ptr, len)).into_owned();
            ghostty_free(null(), ptr, len);
            Some(text)
        }
    }

    // Starts a search for `needle`, ASCII letters in any case, or stops one with "".
    pub fn search(&mut self, needle: &str) {
        // SAFETY: the search is made once for this terminal, and the library copies the needle.
        unsafe {
            if self.search.is_null() && ghostty_search_new(null(), &mut self.search, self.term) != GHOSTTY_SUCCESS {
                self.search = null_mut();
                return;
            }
            let needle = GhosttyString { ptr: needle.as_ptr(), len: needle.len() };
            ghostty_search_set(self.search, GHOSTTY_SEARCH_OPT_NEEDLE, (&needle as *const GhosttyString).cast());
        }
    }

    // Takes the search a few steps on, and says whether it has caught up with the terminal.
    pub fn search_more(&mut self) -> bool {
        if self.search.is_null() {
            return true;
        }
        let mut status = GHOSTTY_SEARCH_STATUS_FEED_REQUIRED;
        // SAFETY: the search belongs to this terminal.
        unsafe {
            for _ in 0..SEARCH_STEPS {
                if status == GHOSTTY_SEARCH_STATUS_FEED_REQUIRED {
                    ghostty_search_feed(self.search);
                }
                ghostty_search_tick(self.search, &mut status);
                if status == GHOSTTY_SEARCH_STATUS_COMPLETE {
                    return true;
                }
            }
        }
        false
    }

    // The matches so far, oldest first, all of them or only those near the viewport.
    pub fn matches(&self, near: bool) -> Vec<Range> {
        if self.search.is_null() {
            return Vec::new();
        }
        let data = if near { GHOSTTY_SEARCH_DATA_VIEWPORT_MATCHES } else { GHOSTTY_SEARCH_DATA_MATCHES };
        let mut buffer = GhosttySelectionBuffer { ptr: null_mut(), cap: 0, len: 0 };
        // SAFETY: the first call asks for the count, and the second writes into a list that long.
        let found = unsafe {
            if ghostty_search_get(self.search, data, (&mut buffer as *mut GhosttySelectionBuffer).cast()) != GHOSTTY_OUT_OF_SPACE {
                return Vec::new();
            }
            let mut found: Vec<GhosttySelection> = vec![sized(); buffer.len];
            buffer = GhosttySelectionBuffer { ptr: found.as_mut_ptr(), cap: found.len(), len: 0 };
            if ghostty_search_get(self.search, data, (&mut buffer as *mut GhosttySelectionBuffer).cast()) != GHOSTTY_SUCCESS {
                return Vec::new();
            }
            found.truncate(buffer.len);
            found
        };
        let mut ranges: Vec<Range> = found.iter().filter_map(|m| self.range_of(m)).collect();
        ranges.sort_by_key(|range| range.start);
        ranges
    }

    // The bytes a key sends, as the program's keyboard modes ask for them.
    pub fn key(&self, key: c_int, mods: GhosttyMods, consumed: GhosttyMods, text: &str, unshifted: u32) -> Vec<u8> {
        let mut out = [0u8; 128];
        let mut len = 0usize;
        let option_as_alt = GHOSTTY_OPTION_AS_ALT_TRUE;
        // SAFETY: the event reads `text` only during the call, and the encoder writes at most `out`'s length.
        unsafe {
            ghostty_key_encoder_setopt_from_terminal(self.encoder, self.term);
            // Taking the terminal's options turns Option-as-Alt off, and then Option+B would send "b".
            ghostty_key_encoder_setopt(self.encoder, GHOSTTY_KEY_ENCODER_OPT_MACOS_OPTION_AS_ALT, (&option_as_alt as *const c_int).cast());
            ghostty_key_event_set_action(self.key, GHOSTTY_KEY_ACTION_PRESS);
            ghostty_key_event_set_key(self.key, key);
            ghostty_key_event_set_mods(self.key, mods);
            ghostty_key_event_set_consumed_mods(self.key, consumed);
            ghostty_key_event_set_utf8(self.key, text.as_ptr().cast::<c_char>(), text.len());
            ghostty_key_event_set_unshifted_codepoint(self.key, unshifted);
            let encoded = ghostty_key_encoder_encode(self.encoder, self.key, out.as_mut_ptr().cast::<c_char>(), out.len(), &mut len) == GHOSTTY_SUCCESS;
            ghostty_key_event_set_utf8(self.key, null(), 0);
            if encoded { out[..len].to_vec() } else { Vec::new() }
        }
    }
}

impl Drop for Vt {
    fn drop(&mut self) {
        // SAFETY: each handle is freed once, the marks and the search before the terminal they belong to.
        unsafe {
            for mark in self.marks {
                ghostty_tracked_grid_ref_free(mark);
            }
            ghostty_search_free(self.search);
            ghostty_key_event_free(self.key);
            ghostty_key_encoder_free(self.encoder);
            ghostty_render_state_row_cells_free(self.cells);
            ghostty_render_state_row_iterator_free(self.rows);
            comet_vt_free(self.vt);
        }
    }
}
