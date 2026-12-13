// The part of libghostty-vt's C API that Comet calls, at the commit vt/ghostty.env pins, and the shim in
// vt/comet-vt.c. The API is not stable, so a test checks every constant and struct here against the types the linked
// library reports. Each constant keeps its C name, which the test reads.
#![allow(non_camel_case_types)]

use std::ffi::{c_char, c_int, c_void};

pub type GhosttyResult = c_int;
pub type GhosttyTerminal = *mut c_void;
pub type GhosttyRenderState = *mut c_void;
pub type GhosttyRenderStateRowIterator = *mut c_void;
pub type GhosttyRenderStateRowCells = *mut c_void;
pub type GhosttyKeyEncoder = *mut c_void;
pub type GhosttyKeyEvent = *mut c_void;
pub type GhosttySearch = *mut c_void;
pub type GhosttyTrackedGridRef = *mut c_void;
pub type GhosttyCell = u64;
pub type GhosttyRow = u64;
pub type GhosttyMode = u16;
pub type GhosttyMods = u16;

#[repr(C)]
pub struct CometVt {
    _private: [u8; 0],
}

pub const GHOSTTY_SUCCESS: c_int = 0;
pub const GHOSTTY_OUT_OF_SPACE: c_int = -3;

const fn mode(value: u16) -> GhosttyMode {
    value & 0x7fff
}
pub const GHOSTTY_MODE_DECCKM: GhosttyMode = mode(1);
pub const GHOSTTY_MODE_NORMAL_MOUSE: GhosttyMode = mode(1000);
pub const GHOSTTY_MODE_BUTTON_MOUSE: GhosttyMode = mode(1002);
pub const GHOSTTY_MODE_ANY_MOUSE: GhosttyMode = mode(1003);
pub const GHOSTTY_MODE_FOCUS_EVENT: GhosttyMode = mode(1004);
pub const GHOSTTY_MODE_UTF8_MOUSE: GhosttyMode = mode(1005);
pub const GHOSTTY_MODE_SGR_MOUSE: GhosttyMode = mode(1006);
pub const GHOSTTY_MODE_ALT_SCROLL: GhosttyMode = mode(1007);
pub const GHOSTTY_MODE_BRACKETED_PASTE: GhosttyMode = mode(2004);

pub const GHOSTTY_MODS_SHIFT: GhosttyMods = 1 << 0;
pub const GHOSTTY_MODS_CTRL: GhosttyMods = 1 << 1;
pub const GHOSTTY_MODS_ALT: GhosttyMods = 1 << 2;

pub const GHOSTTY_TERMINAL_OPT_SELECTION: c_int = 21;

pub const GHOSTTY_TERMINAL_DATA_ACTIVE_SCREEN: c_int = 6;
pub const GHOSTTY_TERMINAL_DATA_KITTY_KEYBOARD_FLAGS: c_int = 8;
pub const GHOSTTY_TERMINAL_DATA_SCROLLBAR: c_int = 9;
pub const GHOSTTY_TERMINAL_DATA_TITLE: c_int = 12;
pub const GHOSTTY_TERMINAL_DATA_COLOR_FOREGROUND: c_int = 18;
pub const GHOSTTY_TERMINAL_DATA_COLOR_BACKGROUND: c_int = 19;
pub const GHOSTTY_TERMINAL_DATA_COLOR_CURSOR: c_int = 20;
pub const GHOSTTY_TERMINAL_DATA_COLOR_PALETTE: c_int = 21;
pub const GHOSTTY_TERMINAL_DATA_COLOR_FOREGROUND_DEFAULT: c_int = 22;
pub const GHOSTTY_TERMINAL_DATA_COLOR_BACKGROUND_DEFAULT: c_int = 23;
pub const GHOSTTY_TERMINAL_DATA_COLOR_CURSOR_DEFAULT: c_int = 24;
pub const GHOSTTY_TERMINAL_DATA_COLOR_PALETTE_DEFAULT: c_int = 25;
pub const GHOSTTY_TERMINAL_DATA_SELECTION: c_int = 31;
pub const GHOSTTY_TERMINAL_DATA_MODE: c_int = 37;

pub const GHOSTTY_TERMINAL_SCREEN_ALTERNATE: c_int = 1;

pub const GHOSTTY_POINT_TAG_VIEWPORT: c_int = 1;
pub const GHOSTTY_POINT_TAG_SCREEN: c_int = 2;

pub const GHOSTTY_SCROLL_VIEWPORT_DELTA: c_int = 2;
pub const GHOSTTY_SCROLL_VIEWPORT_ROW: c_int = 3;

pub const GHOSTTY_RENDER_STATE_DATA_ROW_ITERATOR: c_int = 4;
pub const GHOSTTY_RENDER_STATE_DATA_CURSOR: c_int = 18;
pub const GHOSTTY_RENDER_STATE_ROW_DATA_RAW: c_int = 2;
pub const GHOSTTY_RENDER_STATE_ROW_DATA_CELLS: c_int = 3;
pub const GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_RAW: c_int = 1;
pub const GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_STYLE: c_int = 2;
pub const GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_HAS_STYLING: c_int = 8;
pub const GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_GRAPHEMES_UTF8: c_int = 9;
pub const GHOSTTY_RENDER_STATE_CURSOR_VISUAL_STYLE_BAR: c_int = 0;
pub const GHOSTTY_RENDER_STATE_CURSOR_VISUAL_STYLE_UNDERLINE: c_int = 2;

pub const GHOSTTY_CELL_DATA_WIDE: c_int = 3;
pub const GHOSTTY_CELL_WIDE_WIDE: c_int = 1;
pub const GHOSTTY_CELL_WIDE_SPACER_TAIL: c_int = 2;
pub const GHOSTTY_CELL_WIDE_SPACER_HEAD: c_int = 3;
pub const GHOSTTY_ROW_DATA_WRAP: c_int = 1;

pub const GHOSTTY_STYLE_COLOR_PALETTE: c_int = 1;
pub const GHOSTTY_STYLE_COLOR_RGB: c_int = 2;
pub const GHOSTTY_SGR_UNDERLINE_SINGLE: c_int = 1;
pub const GHOSTTY_SGR_UNDERLINE_DOUBLE: c_int = 2;
pub const GHOSTTY_SGR_UNDERLINE_CURLY: c_int = 3;
pub const GHOSTTY_SGR_UNDERLINE_DOTTED: c_int = 4;
pub const GHOSTTY_SGR_UNDERLINE_DASHED: c_int = 5;

pub const GHOSTTY_FORMATTER_FORMAT_PLAIN: c_int = 0;

pub const GHOSTTY_SEARCH_OPT_NEEDLE: c_int = 0;
pub const GHOSTTY_SEARCH_DATA_MATCHES: c_int = 5;
pub const GHOSTTY_SEARCH_DATA_VIEWPORT_MATCHES: c_int = 6;
pub const GHOSTTY_SEARCH_STATUS_FEED_REQUIRED: c_int = 1;
pub const GHOSTTY_SEARCH_STATUS_COMPLETE: c_int = 2;

pub const GHOSTTY_KEY_ACTION_PRESS: c_int = 1;
pub const GHOSTTY_KEY_ENCODER_OPT_MACOS_OPTION_AS_ALT: c_int = 6;
pub const GHOSTTY_OPTION_AS_ALT_TRUE: c_int = 1;

pub const GHOSTTY_KEY_UNIDENTIFIED: c_int = 0;
pub const GHOSTTY_KEY_BACKQUOTE: c_int = 1;
pub const GHOSTTY_KEY_BACKSLASH: c_int = 2;
pub const GHOSTTY_KEY_BRACKET_LEFT: c_int = 3;
pub const GHOSTTY_KEY_BRACKET_RIGHT: c_int = 4;
pub const GHOSTTY_KEY_COMMA: c_int = 5;
pub const GHOSTTY_KEY_DIGIT_0: c_int = 6;
pub const GHOSTTY_KEY_EQUAL: c_int = 16;
pub const GHOSTTY_KEY_A: c_int = 20;
pub const GHOSTTY_KEY_MINUS: c_int = 46;
pub const GHOSTTY_KEY_PERIOD: c_int = 47;
pub const GHOSTTY_KEY_QUOTE: c_int = 48;
pub const GHOSTTY_KEY_SEMICOLON: c_int = 49;
pub const GHOSTTY_KEY_SLASH: c_int = 50;
pub const GHOSTTY_KEY_BACKSPACE: c_int = 53;
pub const GHOSTTY_KEY_ENTER: c_int = 58;
pub const GHOSTTY_KEY_SPACE: c_int = 63;
pub const GHOSTTY_KEY_TAB: c_int = 64;
pub const GHOSTTY_KEY_DELETE: c_int = 68;
pub const GHOSTTY_KEY_END: c_int = 69;
pub const GHOSTTY_KEY_HOME: c_int = 71;
pub const GHOSTTY_KEY_INSERT: c_int = 72;
pub const GHOSTTY_KEY_PAGE_DOWN: c_int = 73;
pub const GHOSTTY_KEY_PAGE_UP: c_int = 74;
pub const GHOSTTY_KEY_ARROW_DOWN: c_int = 75;
pub const GHOSTTY_KEY_ARROW_LEFT: c_int = 76;
pub const GHOSTTY_KEY_ARROW_RIGHT: c_int = 77;
pub const GHOSTTY_KEY_ARROW_UP: c_int = 78;
pub const GHOSTTY_KEY_ESCAPE: c_int = 120;
pub const GHOSTTY_KEY_F1: c_int = 121;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct GhosttyString {
    pub ptr: *const u8,
    pub len: usize,
}

#[repr(C)]
pub struct GhosttyBuffer {
    pub ptr: *mut u8,
    pub cap: usize,
    pub len: usize,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct GhosttyColorRgb {
    pub r: u8,
    pub g: u8,
    pub b: u8,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub union GhosttyStyleColorValue {
    pub palette: u8,
    pub rgb: GhosttyColorRgb,
    pub _padding: u64,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct GhosttyStyleColor {
    pub tag: c_int,
    pub value: GhosttyStyleColorValue,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct GhosttyStyle {
    pub size: usize,
    pub fg_color: GhosttyStyleColor,
    pub bg_color: GhosttyStyleColor,
    pub underline_color: GhosttyStyleColor,
    pub bold: bool,
    pub italic: bool,
    pub faint: bool,
    pub blink: bool,
    pub inverse: bool,
    pub invisible: bool,
    pub strikethrough: bool,
    pub overline: bool,
    pub underline: c_int,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub struct GhosttyPointCoordinate {
    pub x: u16,
    pub y: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub union GhosttyPointValue {
    pub coordinate: GhosttyPointCoordinate,
    pub _padding: [u64; 2],
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct GhosttyPoint {
    pub tag: c_int,
    pub value: GhosttyPointValue,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct GhosttyGridRef {
    pub size: usize,
    pub node: *mut c_void,
    pub x: u16,
    pub y: u16,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct GhosttySelection {
    pub size: usize,
    pub start: GhosttyGridRef,
    pub end: GhosttyGridRef,
    pub rectangle: bool,
}

#[repr(C)]
pub struct GhosttySelectionBuffer {
    pub ptr: *mut GhosttySelection,
    pub cap: usize,
    pub len: usize,
}

#[repr(C)]
pub struct GhosttyTerminalSelectWordOptions {
    pub size: usize,
    pub r#ref: GhosttyGridRef,
    pub boundary_codepoints: *const u32,
    pub boundary_codepoints_len: usize,
}

#[repr(C)]
pub struct GhosttyTerminalSelectLineOptions {
    pub size: usize,
    pub r#ref: GhosttyGridRef,
    pub whitespace: *const u32,
    pub whitespace_len: usize,
    pub semantic_prompt_boundary: bool,
}

#[repr(C)]
pub struct GhosttyTerminalSelectionFormatOptions {
    pub size: usize,
    pub emit: c_int,
    pub unwrap: bool,
    pub trim: bool,
    pub selection: *const GhosttySelection,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub union GhosttyTerminalScrollViewportValue {
    pub delta: isize,
    pub row: usize,
    pub _padding: [u64; 2],
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct GhosttyTerminalScrollViewport {
    pub tag: c_int,
    pub value: GhosttyTerminalScrollViewportValue,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct GhosttyTerminalScrollbar {
    pub total: u64,
    pub offset: u64,
    pub len: u64,
}

#[repr(C)]
pub struct GhosttyTerminalModeConfig {
    pub mode: GhosttyMode,
    pub value: bool,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct GhosttyRenderStateCursor {
    pub size: usize,
    pub viewport_has_value: bool,
    pub viewport_x: u16,
    pub viewport_y: u16,
    pub wide_tail: bool,
    pub visible: bool,
    pub blinking: bool,
    pub password_input: bool,
    pub visual_style: c_int,
}

// Every struct that carries its own size takes it from this, so the library knows which fields the caller has.
pub fn sized<T>() -> T {
    // SAFETY: every struct this is called for is plain C data, whose all-zero bytes are a valid value, and starts
    // with a `usize` size field.
    let mut value: T = unsafe { std::mem::zeroed() };
    // SAFETY: as above, the first field of `T` is a `usize`.
    unsafe { *(&mut value as *mut T).cast::<usize>() = std::mem::size_of::<T>() };
    value
}

unsafe extern "C" {
    pub fn comet_vt_new(cols: u16, rows: u16) -> *mut CometVt;
    pub fn comet_vt_free(vt: *mut CometVt);
    pub fn comet_vt_terminal(vt: *mut CometVt) -> GhosttyTerminal;
    pub fn comet_vt_render_state(vt: *mut CometVt) -> GhosttyRenderState;
    pub fn comet_vt_write(vt: *mut CometVt, data: *const u8, len: usize) -> usize;
    pub fn comet_vt_take(vt: *mut CometVt, out: *mut u8, room: usize) -> usize;
    pub fn comet_vt_retitled(vt: *mut CometVt) -> bool;
    pub fn comet_vt_hold(vt: *mut CometVt) -> u64;
    pub fn comet_vt_release(vt: *mut CometVt);
    pub fn comet_vt_clear(vt: *mut CometVt) -> usize;
    pub fn comet_vt_restore(vt: *mut CometVt, data: *const u8, len: usize) -> bool;
    pub fn comet_vt_copy_made(vt: *mut CometVt, out: *mut u8);
    pub fn comet_vt_snapshot_format() -> *const c_char;
    #[cfg(test)]
    pub fn comet_vt_snapshot(vt: *mut CometVt) -> usize;
    pub fn comet_vt_resize(vt: *mut CometVt, cols: u16, rows: u16) -> bool;
    pub fn comet_vt_set_host(vt: *mut CometVt, rgb: *const u8, cell_width: u32, cell_height: u32, dark: bool);

    #[cfg(test)]
    pub fn ghostty_type_json() -> *const c_char;
    pub fn ghostty_free(allocator: *const c_void, ptr: *mut u8, len: usize);

    pub fn ghostty_terminal_get(terminal: GhosttyTerminal, data: c_int, out: *mut c_void) -> GhosttyResult;
    pub fn ghostty_terminal_set(terminal: GhosttyTerminal, option: c_int, value: *const c_void) -> GhosttyResult;
    pub fn ghostty_terminal_scroll_viewport(terminal: GhosttyTerminal, behavior: GhosttyTerminalScrollViewport);
    pub fn ghostty_terminal_grid_ref(terminal: GhosttyTerminal, point: GhosttyPoint, out: *mut GhosttyGridRef) -> GhosttyResult;
    pub fn ghostty_terminal_point_from_grid_ref(terminal: GhosttyTerminal, grid_ref: *const GhosttyGridRef, tag: c_int, out: *mut GhosttyPointCoordinate) -> GhosttyResult;
    pub fn ghostty_terminal_grid_ref_track(terminal: GhosttyTerminal, point: GhosttyPoint, out: *mut GhosttyTrackedGridRef) -> GhosttyResult;
    pub fn ghostty_tracked_grid_ref_free(tracked: GhosttyTrackedGridRef);
    pub fn ghostty_tracked_grid_ref_point(tracked: GhosttyTrackedGridRef, tag: c_int, out: *mut GhosttyPointCoordinate) -> GhosttyResult;
    pub fn ghostty_grid_ref_cell(grid_ref: *const GhosttyGridRef, out: *mut GhosttyCell) -> GhosttyResult;
    pub fn ghostty_grid_ref_hyperlink_uri(grid_ref: *const GhosttyGridRef, buf: *mut u8, len: usize, out: *mut usize) -> GhosttyResult;
    pub fn ghostty_row_get(row: GhosttyRow, data: c_int, out: *mut c_void) -> GhosttyResult;
    pub fn ghostty_cell_get(cell: GhosttyCell, data: c_int, out: *mut c_void) -> GhosttyResult;

    pub fn ghostty_terminal_select_word(terminal: GhosttyTerminal, options: *const GhosttyTerminalSelectWordOptions, out: *mut GhosttySelection) -> GhosttyResult;
    pub fn ghostty_terminal_select_line(terminal: GhosttyTerminal, options: *const GhosttyTerminalSelectLineOptions, out: *mut GhosttySelection) -> GhosttyResult;
    pub fn ghostty_terminal_select_all(terminal: GhosttyTerminal, out: *mut GhosttySelection) -> GhosttyResult;
    pub fn ghostty_terminal_selection_format_alloc(terminal: GhosttyTerminal, allocator: *const c_void, options: GhosttyTerminalSelectionFormatOptions, out: *mut *mut u8, len: *mut usize) -> GhosttyResult;

    pub fn ghostty_render_state_update(state: GhosttyRenderState, terminal: GhosttyTerminal) -> GhosttyResult;
    pub fn ghostty_render_state_get(state: GhosttyRenderState, data: c_int, out: *mut c_void) -> GhosttyResult;
    pub fn ghostty_render_state_row_iterator_new(allocator: *const c_void, out: *mut GhosttyRenderStateRowIterator) -> GhosttyResult;
    pub fn ghostty_render_state_row_iterator_free(iterator: GhosttyRenderStateRowIterator);
    pub fn ghostty_render_state_row_iterator_next(iterator: GhosttyRenderStateRowIterator) -> bool;
    pub fn ghostty_render_state_row_get(iterator: GhosttyRenderStateRowIterator, data: c_int, out: *mut c_void) -> GhosttyResult;
    pub fn ghostty_render_state_row_cells_new(allocator: *const c_void, out: *mut GhosttyRenderStateRowCells) -> GhosttyResult;
    pub fn ghostty_render_state_row_cells_free(cells: GhosttyRenderStateRowCells);
    pub fn ghostty_render_state_row_cells_next(cells: GhosttyRenderStateRowCells) -> bool;
    pub fn ghostty_render_state_row_cells_get(cells: GhosttyRenderStateRowCells, data: c_int, out: *mut c_void) -> GhosttyResult;

    pub fn ghostty_search_new(allocator: *const c_void, out: *mut GhosttySearch, terminal: GhosttyTerminal) -> GhosttyResult;
    pub fn ghostty_search_free(search: GhosttySearch);
    pub fn ghostty_search_set(search: GhosttySearch, option: c_int, value: *const c_void) -> GhosttyResult;
    pub fn ghostty_search_get(search: GhosttySearch, data: c_int, out: *mut c_void) -> GhosttyResult;
    pub fn ghostty_search_feed(search: GhosttySearch) -> GhosttyResult;
    pub fn ghostty_search_tick(search: GhosttySearch, status: *mut c_int) -> GhosttyResult;

    pub fn ghostty_key_encoder_new(allocator: *const c_void, out: *mut GhosttyKeyEncoder) -> GhosttyResult;
    pub fn ghostty_key_encoder_free(encoder: GhosttyKeyEncoder);
    pub fn ghostty_key_encoder_setopt(encoder: GhosttyKeyEncoder, option: c_int, value: *const c_void);
    pub fn ghostty_key_encoder_setopt_from_terminal(encoder: GhosttyKeyEncoder, terminal: GhosttyTerminal);
    pub fn ghostty_key_encoder_encode(encoder: GhosttyKeyEncoder, event: GhosttyKeyEvent, out: *mut c_char, room: usize, len: *mut usize) -> GhosttyResult;
    pub fn ghostty_key_event_new(allocator: *const c_void, out: *mut GhosttyKeyEvent) -> GhosttyResult;
    pub fn ghostty_key_event_free(event: GhosttyKeyEvent);
    pub fn ghostty_key_event_set_action(event: GhosttyKeyEvent, action: c_int);
    pub fn ghostty_key_event_set_key(event: GhosttyKeyEvent, key: c_int);
    pub fn ghostty_key_event_set_mods(event: GhosttyKeyEvent, mods: GhosttyMods);
    pub fn ghostty_key_event_set_consumed_mods(event: GhosttyKeyEvent, mods: GhosttyMods);
    pub fn ghostty_key_event_set_utf8(event: GhosttyKeyEvent, utf8: *const c_char, len: usize);
    pub fn ghostty_key_event_set_unshifted_codepoint(event: GhosttyKeyEvent, codepoint: u32);
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use std::mem::{offset_of, size_of};

    fn types() -> Value {
        // SAFETY: the library returns a NUL-terminated static string.
        let json = unsafe { std::ffi::CStr::from_ptr(ghostty_type_json()) };
        serde_json::from_slice::<Value>(json.to_bytes()).expect("the library's types")["types"].clone()
    }

    #[test]
    fn every_constant_has_the_linked_library_s_value() {
        let types = types();
        let enums: Vec<(&str, &serde_json::Map<String, Value>)> = types
            .as_object()
            .unwrap()
            .values()
            .filter_map(|t| Some((t.get("prefix")?.as_str()?, t.get("values")?.as_object()?)))
            .collect();
        let mut checked = 0;
        for line in include_str!("ghostty.rs").lines() {
            let Some((name, value)) = line.strip_prefix("pub const ").and_then(|rest| rest.split_once(": c_int = ")) else { continue };
            let value: i64 = value.trim_end_matches(';').parse().unwrap();
            let found = enums.iter().filter_map(|(prefix, values)| Some((prefix.len(), values.get(name.strip_prefix(prefix)?)?.as_i64()?))).max();
            assert_eq!(found.map(|(_, value)| value), Some(value), "{name}");
            checked += 1;
        }
        assert!(checked > 60, "the test reads the constants, {checked} of them");
    }

    macro_rules! layout {
        ($types:expr, $name:ident { $($field:ident $(as $c:literal)?),* }) => {{
            let t = &$types[stringify!($name)];
            assert_eq!(t["size"].as_u64(), Some(size_of::<$name>() as u64), "{} size", stringify!($name));
            $(
                let field = layout!(@name $field $($c)?);
                assert_eq!(t["fields"][field]["offset"].as_u64(), Some(offset_of!($name, $field) as u64), "{}.{field}", stringify!($name));
            )*
        }};
        (@name $field:ident) => { stringify!($field) };
        (@name $field:ident $c:literal) => { $c };
    }

    #[test]
    fn every_struct_has_the_linked_library_s_layout() {
        let t = types();
        layout!(t, GhosttyString { ptr, len });
        layout!(t, GhosttyBuffer { ptr, cap, len });
        layout!(t, GhosttyColorRgb { r, g, b });
        layout!(t, GhosttyStyleColorValue {});
        layout!(t, GhosttyStyleColor { tag, value });
        layout!(t, GhosttyStyle { size, fg_color, bg_color, underline_color, bold, italic, faint, blink, inverse, invisible, strikethrough, overline, underline });
        layout!(t, GhosttyPointCoordinate { x, y });
        layout!(t, GhosttyPointValue {});
        layout!(t, GhosttyPoint { tag, value });
        layout!(t, GhosttyGridRef { size, node, x, y });
        layout!(t, GhosttySelection { size, start, end, rectangle });
        layout!(t, GhosttySelectionBuffer { ptr, cap, len });
        layout!(t, GhosttyTerminalSelectWordOptions { size, r#ref as "ref", boundary_codepoints, boundary_codepoints_len });
        layout!(t, GhosttyTerminalSelectLineOptions { size, r#ref as "ref", whitespace, whitespace_len, semantic_prompt_boundary });
        layout!(t, GhosttyTerminalSelectionFormatOptions { size, emit, unwrap, trim, selection });
        layout!(t, GhosttyTerminalScrollViewportValue {});
        layout!(t, GhosttyTerminalScrollViewport { tag, value });
        layout!(t, GhosttyTerminalScrollbar { total, offset, len });
        layout!(t, GhosttyTerminalModeConfig { mode, value });
        layout!(t, GhosttyRenderStateCursor { size, viewport_has_value, viewport_x, viewport_y, wide_tail, visible, blinking, password_input, visual_style });
    }
}
