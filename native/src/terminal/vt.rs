// Safe Rust wrapper over the single libghostty-vt shim in vt/comet-vt.c.
// Every `unsafe` block relies on the same handle rule: `self.0` is allocated in `Vt::new`,
// freed only in `Drop`, and used on one thread (the raw pointer makes `Vt` `!Send`/`!Sync`).
use super::rows::{Paint, Rgb, Row, Style, Underline};
use super::{Cursor, CursorShape, Mode, Size};
use std::ffi::{CStr, c_char, c_void};
use std::ptr::{null, null_mut};

pub fn snapshot_format() -> String {
    // SAFETY: comet_vt_snapshot_format returns a static NUL-terminated string literal.
    unsafe { CStr::from_ptr(comet_vt_snapshot_format()) }.to_string_lossy().into_owned()
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub struct At { pub row: usize, pub col: usize }

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Range { pub start: At, pub end: At, pub block: bool }

#[derive(Clone, Copy)]
pub enum Mark { Anchor = 0, From = 1, To = 2 }

#[repr(C)]
#[derive(Default)]
struct RawCursor { col: u16, row: u16, color: u32, flags: u8 }

pub struct Frame { pub rows: Vec<Row>, pub cursor: Option<Cursor>, pub caret: (usize, usize), pub background: Option<Rgb> }

pub struct Vt(*mut c_void);

impl Vt {
    pub fn new(cols: u16, rows: u16) -> Vt {
        // SAFETY: comet_vt_new allocates an opaque CometVt owned until Drop; comet_vt_draw initializes render/key handles.
        unsafe {
            let vt = comet_vt_new(cols, rows);
            assert!(!vt.is_null() && comet_vt_draw(vt), "Comet could not make a terminal screen");
            Vt(vt)
        }
    }

    pub fn write(&mut self, bytes: &[u8]) -> Vec<u8> {
        // SAFETY: bytes is valid for its length; answers has the exact length comet_vt_write returned.
        unsafe {
            let len = comet_vt_write(self.0, bytes.as_ptr(), bytes.len());
            let mut answers = vec![0u8; len];
            if len > 0 { comet_vt_take(self.0, answers.as_mut_ptr()); }
            answers
        }
    }

    fn take_made(&self, len: usize) -> Vec<u8> {
        let mut out = vec![0u8; len];
        // SAFETY: out has the exact length the preceding shim call placed in the made buffer; NULL clears it.
        unsafe { comet_vt_copy_made(self.0, if len > 0 { out.as_mut_ptr() } else { null_mut() }) };
        out
    }

    fn take_string(&self, len: usize) -> Option<String> {
        let bytes = self.take_made(len);
        (!bytes.is_empty()).then(|| String::from_utf8_lossy(&bytes).into_owned())
    }

    pub fn take_title(&mut self) -> Option<String> {
        // SAFETY: handle rule; when >= 0, comet_vt_take_title wrote that many bytes into the made buffer.
        let len = unsafe { comet_vt_take_title(self.0) };
        (len >= 0).then(|| String::from_utf8_lossy(&self.take_made(len as usize)).into_owned())
    }

    // SAFETY: handle rule for each shim call below; set_host reads exactly 54 bytes from `rgb`.
    pub fn hold(&self) -> u64 { unsafe { comet_vt_hold(self.0) } }
    pub fn release(&mut self) { unsafe { comet_vt_release(self.0) } }
    pub fn clear(&mut self) { unsafe { comet_vt_clear(self.0); comet_vt_copy_made(self.0, null_mut()); } }
    #[cfg(test)]
    pub fn snapshot(&mut self) -> Vec<u8> { self.take_made(unsafe { comet_vt_snapshot(self.0) }) }
    pub fn restore(&mut self, snapshot: &[u8]) -> bool { unsafe { comet_vt_restore(self.0, snapshot.as_ptr(), snapshot.len()) } }
    pub fn resize(&mut self, cols: u16, rows: u16) { unsafe { comet_vt_resize(self.0, cols, rows) }; }
    pub fn set_host(&mut self, rgb: &[u8; 54], cell: (u32, u32), dark: bool) { unsafe { comet_vt_set_host(self.0, rgb.as_ptr(), cell.0, cell.1, dark) } }

    pub fn mode(&self) -> Mode {
        // SAFETY: handle rule.
        let bits = unsafe { comet_vt_modes(self.0) };
        let on = |bit: u32| bits & (1u32 << bit) != 0;
        Mode {
            app_cursor: on(0), focus: on(1), mouse: on(2) || on(3) || on(4), mouse_drag: on(3), mouse_motion: on(4),
            sgr_mouse: on(5), utf8_mouse: on(6), alt_scroll: on(7), bracketed_paste: on(8), alt_screen: on(9), kitty: (bits >> 16) as u8,
        }
    }

    // SAFETY: handle rule; `bar` holds 3 u64s as comet_vt_scrollbar writes.
    pub fn scrollbar(&self) -> [u64; 3] { let mut bar = [0u64; 3]; unsafe { comet_vt_scrollbar(self.0, bar.as_mut_ptr()) }; bar }
    pub fn scroll(&mut self, delta: isize) { unsafe { comet_vt_scroll(self.0, delta, false) } }
    pub fn scroll_to(&mut self, row: usize) { unsafe { comet_vt_scroll(self.0, row as isize, true) } }

    pub fn cursor(&self, update: bool) -> Option<Cursor> {
        let mut raw = RawCursor::default();
        // SAFETY: handle rule; `raw` is a valid out-pointer matching CometCursor.
        unsafe { comet_vt_cursor(self.0, update, &mut raw) };
        decode_cursor(&raw).0
    }

    pub fn frame(&self, size: Size) -> Frame {
        unsafe extern "C" fn on_row(ctx: *mut c_void, wraps: bool) {
            // SAFETY: ctx points to the local `rows: Vec<Row>` for the synchronous duration of comet_vt_read.
            unsafe { &mut *ctx.cast::<Vec<Row>>() }.push(Row { wraps, ..Row::default() });
        }
        unsafe extern "C" fn on_cell(ctx: *mut c_void, col: usize, wide: bool, utf8: *const u8, len: usize, fg: u32, bg: u32, ul: u32, attr: u8) {
            // SAFETY: ctx points to the local `rows: Vec<Row>`; `utf8` is valid for `len` bytes during this callback.
            let Some(row) = (unsafe { &mut *ctx.cast::<Vec<Row>>() }).last_mut() else { return };
            let bytes = if len > 0 { unsafe { std::slice::from_raw_parts(utf8, len) } } else { &[] };
            let underline = match attr >> 4 { 1 => Some(Underline::Single), 2 => Some(Underline::Double), 3 => Some(Underline::Curly), 4 => Some(Underline::Dotted), 5 => Some(Underline::Dashed), _ => None };
            let style = Style { fg: Paint::decode(fg).unwrap_or(Paint::Foreground), bg: Paint::decode(bg), bold: attr & 1 != 0, dim: attr & 2 != 0, italic: attr & 4 != 0, strike: attr & 8 != 0, underline, underline_color: Paint::decode(ul) };
            row.push(std::str::from_utf8(bytes).unwrap_or("\u{fffd}"), col, wide, style);
        }
        let mut rows = Vec::with_capacity(size.rows);
        let mut raw = RawCursor::default();
        // SAFETY: handle rule; callbacks only mutate `rows` synchronously during comet_vt_read.
        let bg = unsafe { comet_vt_read(self.0, &mut raw, (&mut rows as *mut Vec<Row>).cast(), on_row, on_cell) };
        rows.resize(size.rows, Row::default());
        let (cursor, caret) = decode_cursor(&raw);
        Frame { rows, cursor, caret, background: Rgb::decode(bg) }
    }

    // SAFETY: handle rule for each shim call below; out-pointers match C structs, slices outlive the calls,
    // and hyperlink/text place their exact returned byte count in the made buffer.
    pub fn screen_at(&self, row: usize, col: usize) -> Option<At> { let mut out = At::default(); unsafe { comet_vt_screen_at(self.0, row, col, &mut out) }.then_some(out) }
    pub fn hyperlink(&self, at: At) -> Option<String> { self.take_string(unsafe { comet_vt_hyperlink(self.0, at) }) }
    pub fn mark(&mut self, mark: Mark, at: Option<At>) { unsafe { comet_vt_mark(self.0, mark as u8, at.as_ref().map_or(null(), |a| a)) } }
    pub fn marked(&self, mark: Mark) -> Option<At> { let mut out = At::default(); unsafe { comet_vt_marked(self.0, mark as u8, &mut out) }.then_some(out) }
    pub fn select(&mut self, range: Option<Range>) { unsafe { comet_vt_select(self.0, range.as_ref().map_or(null(), |r| r)) } }
    pub fn selection(&self) -> Option<Range> { let mut out = Range { start: At::default(), end: At::default(), block: false }; unsafe { comet_vt_selection(self.0, &mut out) }.then_some(out) }
    pub fn select_unit(&self, kind: u8, at: At, bounds: &[u32]) -> Option<Range> { let mut out = Range { start: At::default(), end: At::default(), block: false }; unsafe { comet_vt_select_unit(self.0, kind, at, bounds.as_ptr(), bounds.len(), &mut out) }.then_some(out) }
    pub fn text(&self, range: Range, trim: bool) -> Option<String> { self.take_string(unsafe { comet_vt_selection_text(self.0, range, trim) }) }
    pub fn search(&mut self, needle: &str) { unsafe { comet_vt_search(self.0, needle.as_ptr(), needle.len()) } }
    pub fn search_more(&mut self) -> bool { unsafe { comet_vt_search_more(self.0) } }

    pub fn matches(&self, near: bool) -> Vec<Range> {
        unsafe extern "C" fn push(ctx: *mut c_void, range: Range) {
            // SAFETY: ctx points to the local `ranges: Vec<Range>` for the synchronous duration of comet_vt_search_matches.
            unsafe { &mut *ctx.cast::<Vec<Range>>() }.push(range);
        }
        let mut ranges: Vec<Range> = Vec::new();
        // SAFETY: handle rule; `push` only mutates `ranges` synchronously during comet_vt_search_matches.
        unsafe { comet_vt_search_matches(self.0, near, (&mut ranges as *mut Vec<Range>).cast(), push) };
        ranges.sort_by_key(|r| r.start);
        ranges
    }

    pub fn key(&self, special: i32, mods: u16, consumed: u16, text: &str, unshifted: u32) -> Vec<u8> {
        let mut out = [0u8; 128];
        // SAFETY: handle rule; `text` is valid for its length and `comet_vt_key` writes at most `out.len()` bytes.
        let len = unsafe { comet_vt_key(self.0, special, mods, consumed, text.as_ptr(), text.len(), unshifted, out.as_mut_ptr(), out.len()) };
        out[..len].to_vec()
    }
}

impl Drop for Vt {
    fn drop(&mut self) {
        // SAFETY: self.0 was allocated by comet_vt_new and is freed once here.
        unsafe { comet_vt_free(self.0) };
    }
}

fn decode_cursor(c: &RawCursor) -> (Option<Cursor>, (usize, usize)) {
    let shape = match (c.flags >> 3) & 3 { 1 => CursorShape::Bar, 2 => CursorShape::Underline, _ => CursorShape::Block };
    let (col, row) = (c.col as usize, c.row as usize);
    let cursor = (c.flags & 1 != 0).then_some(Cursor { col, row, cols: if c.flags & 4 != 0 { 2 } else { 1 }, shape, blinks: c.flags & 2 != 0, color: Rgb::decode(c.color) });
    (cursor, (col, row))
}

unsafe extern "C" {
    fn comet_vt_new(cols: u16, rows: u16) -> *mut c_void;
    fn comet_vt_draw(vt: *mut c_void) -> bool;
    fn comet_vt_free(vt: *mut c_void);
    fn comet_vt_write(vt: *mut c_void, data: *const u8, len: usize) -> usize;
    fn comet_vt_take(vt: *mut c_void, out: *mut u8);
    fn comet_vt_copy_made(vt: *mut c_void, out: *mut u8);
    fn comet_vt_take_title(vt: *mut c_void) -> isize;
    fn comet_vt_hold(vt: *mut c_void) -> u64;
    fn comet_vt_release(vt: *mut c_void);
    fn comet_vt_clear(vt: *mut c_void) -> usize;
    #[cfg(test)]
    fn comet_vt_snapshot(vt: *mut c_void) -> usize;
    fn comet_vt_restore(vt: *mut c_void, data: *const u8, len: usize) -> bool;
    fn comet_vt_snapshot_format() -> *const c_char;
    fn comet_vt_resize(vt: *mut c_void, cols: u16, rows: u16) -> bool;
    fn comet_vt_set_host(vt: *mut c_void, rgb: *const u8, cw: u32, ch: u32, dark: bool);
    fn comet_vt_modes(vt: *mut c_void) -> u32;
    fn comet_vt_scroll(vt: *mut c_void, value: isize, absolute: bool);
    fn comet_vt_scrollbar(vt: *mut c_void, out: *mut u64);
    fn comet_vt_cursor(vt: *mut c_void, update: bool, out: *mut RawCursor);
    fn comet_vt_read(vt: *mut c_void, cursor: *mut RawCursor, ctx: *mut c_void, on_row: unsafe extern "C" fn(*mut c_void, bool), on_cell: unsafe extern "C" fn(*mut c_void, usize, bool, *const u8, usize, u32, u32, u32, u8)) -> u32;
    fn comet_vt_screen_at(vt: *mut c_void, row: usize, col: usize, out: *mut At) -> bool;
    fn comet_vt_hyperlink(vt: *mut c_void, at: At) -> usize;
    fn comet_vt_mark(vt: *mut c_void, slot: u8, at: *const At);
    fn comet_vt_marked(vt: *mut c_void, slot: u8, out: *mut At) -> bool;
    fn comet_vt_select(vt: *mut c_void, range: *const Range);
    fn comet_vt_selection(vt: *mut c_void, out: *mut Range) -> bool;
    fn comet_vt_select_unit(vt: *mut c_void, kind: u8, at: At, bounds: *const u32, n: usize, out: *mut Range) -> bool;
    fn comet_vt_selection_text(vt: *mut c_void, range: Range, trim: bool) -> usize;
    fn comet_vt_search(vt: *mut c_void, needle: *const u8, len: usize);
    fn comet_vt_search_more(vt: *mut c_void) -> bool;
    fn comet_vt_search_matches(vt: *mut c_void, near: bool, ctx: *mut c_void, cb: unsafe extern "C" fn(*mut c_void, Range));
    fn comet_vt_key(vt: *mut c_void, special: i32, mods: u16, consumed: u16, utf8: *const u8, len: usize, unshifted: u32, out: *mut u8, cap: usize) -> usize;
    #[cfg(test)]
    fn comet_vt_abi(out: *mut usize);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::mem::{offset_of, size_of};

    #[test]
    fn shim_structs_match_c_layout() {
        let mut c = [0usize; 12];
        // SAFETY: `c` holds 12 `usize` entries as `comet_vt_abi` writes.
        unsafe { comet_vt_abi(c.as_mut_ptr()) };
        let rust = [
            size_of::<At>(), offset_of!(At, row), offset_of!(At, col),
            size_of::<Range>(), offset_of!(Range, start), offset_of!(Range, end), offset_of!(Range, block),
            size_of::<RawCursor>(), offset_of!(RawCursor, col), offset_of!(RawCursor, row), offset_of!(RawCursor, color), offset_of!(RawCursor, flags),
        ];
        assert_eq!(rust, c);
    }
}
