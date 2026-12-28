// Single boundary to libghostty-vt for both core (bun:ffi) and native app (Rust).
#include <ghostty/vt.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

// Ghostty frees whole pages of history (~8,000 lines of 120 cols); a line cap would flush a page per line.
#define SCROLLBACK_BYTES (8u << 20)
#define CONTINUATION_BYTES (1u << 20)
#define PALETTE 256
#define NAMED 16
#define SEARCH_STEPS 4
#ifndef COMET_SNAPSHOT_FORMAT
#error "COMET_SNAPSHOT_FORMAT names the Ghostty commit, from vt/ghostty.env"
#endif

#define TGET(t, k, p) (ghostty_terminal_get((t), GHOSTTY_TERMINAL_DATA_##k, (p)) == GHOSTTY_SUCCESS)
#define TSET(t, k, p) ghostty_terminal_set((t), GHOSTTY_TERMINAL_OPT_##k, (p))
#define CGET(c, k, p) ghostty_render_state_row_cells_get((c), GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_##k, (p))

typedef struct { size_t row, col; } CometAt;
typedef struct { CometAt start, end; bool block; } CometRange;
// flags: bit0=visible, bit1=blinks, bit2=wide, bits3..4=shape(0=block,1=bar,2=underline). color: 0 or 0x01RRGGBB.
typedef struct { uint16_t col, row; uint32_t color; uint8_t flags; } CometCursor;
typedef void (*CometRowCb)(void *ctx, bool wraps);
typedef void (*CometCellCb)(void *ctx, size_t col, bool wide, const uint8_t *utf8, size_t len, uint32_t fg, uint32_t bg, uint32_t ul, uint8_t attr);

typedef struct CometVt {
  GhosttyTerminal terminal;
  uint8_t *answers, *made;
  size_t answered, room, made_len;
  GhosttySizeReportSize size;
  bool dark, hosted, titled, held, draws;
  uint64_t holds;
  GhosttyRenderState render;
  GhosttyRenderStateRowIterator row_iter;
  GhosttyRenderStateRowCells row_cells;
  GhosttyKeyEncoder encoder;
  GhosttyKeyEvent key_event;
  GhosttySearch search;
  GhosttyTrackedGridRef marks[3];
} CometVt;

static void on_write_pty(GhosttyTerminal t, void *ud, const uint8_t *data, size_t len) {
  (void)t;
  CometVt *vt = ud;
  if (vt->answered + len > vt->room) {
    size_t room = vt->room ? vt->room : 64;
    while (room < vt->answered + len) room *= 2;
    uint8_t *grown = realloc(vt->answers, room);
    if (!grown) return;
    vt->answers = grown; vt->room = room;
  }
  memcpy(vt->answers + vt->answered, data, len);
  vt->answered += len;
}

static void on_title_changed(GhosttyTerminal t, void *ud) { (void)t; ((CometVt *)ud)->titled = true; }
static bool on_size(GhosttyTerminal t, void *ud, GhosttySizeReportSize *out) { (void)t; *out = ((CometVt *)ud)->size; return true; }

static void on_render_hold(GhosttyTerminal t, void *ud, bool held) {
  CometVt *vt = ud;
  if (held && !vt->held) {
    vt->holds++;
    if (vt->render) ghostty_render_state_update(vt->render, t);
  }
  vt->held = held;
}

// Silent until a client says which theme it draws with, so a program does not keep a wrong guess.
static bool on_color_scheme(GhosttyTerminal t, void *ud, GhosttyColorScheme *out) {
  (void)t;
  CometVt *vt = ud;
  *out = vt->dark ? GHOSTTY_COLOR_SCHEME_DARK : GHOSTTY_COLOR_SCHEME_LIGHT;
  return vt->hosted;
}

// A VT220 with ANSI colour, as Ghostty itself answers.
static bool on_device_attributes(GhosttyTerminal t, void *ud, GhosttyDeviceAttributes *out) {
  (void)t; (void)ud;
  memset(out, 0, sizeof(*out));
  out->primary.conformance_level = GHOSTTY_DA_CONFORMANCE_VT220;
  out->primary.features[0] = GHOSTTY_DA_FEATURE_ANSI_COLOR;
  out->primary.num_features = 1;
  out->secondary.device_type = GHOSTTY_DA_DEVICE_TYPE_VT220;
  out->secondary.firmware_version = 10;
  return true;
}

static void effects(CometVt *vt, GhosttyTerminal t) {
  TSET(t, USERDATA, vt); TSET(t, WRITE_PTY, (const void *)on_write_pty);
  TSET(t, SIZE, (const void *)on_size); TSET(t, COLOR_SCHEME, (const void *)on_color_scheme);
  TSET(t, DEVICE_ATTRIBUTES, (const void *)on_device_attributes);
  TSET(t, TITLE_CHANGED, (const void *)on_title_changed); TSET(t, RENDER_HOLD, (const void *)on_render_hold);
}

static void free_terminal_handles(CometVt *vt) {
  for (int i = 0; i < 3; i++) { ghostty_tracked_grid_ref_free(vt->marks[i]); vt->marks[i] = NULL; }
  ghostty_search_free(vt->search); vt->search = NULL;
  if (vt->render) { ghostty_render_state_free(vt->render); vt->render = NULL; }
}

static size_t make(CometVt *vt, uint8_t *bytes, size_t len) {
  free(vt->made); vt->made = bytes; vt->made_len = bytes ? len : 0; return vt->made_len;
}

static size_t make_copy(CometVt *vt, const uint8_t *src, size_t len) {
  if (!src || !len) return make(vt, NULL, 0);
  uint8_t *bytes = malloc(len);
  if (bytes) memcpy(bytes, src, len);
  return make(vt, bytes, len);
}

static size_t make_ghostty(CometVt *vt, uint8_t *src, size_t len) {
  size_t out = make_copy(vt, src, len);
  ghostty_free(NULL, src, len);
  return out;
}

CometVt *comet_vt_new(uint16_t cols, uint16_t rows) {
  CometVt *vt = calloc(1, sizeof(CometVt));
  if (!vt || ghostty_terminal_new(NULL, &vt->terminal, cols, rows) != GHOSTTY_SUCCESS) { free(vt); return NULL; }
  vt->size = (GhosttySizeReportSize){.rows = rows, .columns = cols};
  effects(vt, vt->terminal);
  size_t scrollback = SCROLLBACK_BYTES, continuation = CONTINUATION_BYTES;
  GhosttyTerminalCursorStyle bar = GHOSTTY_TERMINAL_CURSOR_STYLE_BAR;
  bool blink = false;
  TSET(vt->terminal, SCROLLBACK_MAX_BYTES, &scrollback); TSET(vt->terminal, CONTINUATION_MAX_BYTES, &continuation);
  TSET(vt->terminal, DEFAULT_CURSOR_STYLE, &bar); TSET(vt->terminal, DEFAULT_CURSOR_BLINK, &blink);
  return vt;
}

bool comet_vt_draw(CometVt *vt) {
  vt->draws = true;
  return (vt->render || ghostty_render_state_new(NULL, &vt->render) == GHOSTTY_SUCCESS) &&
         (vt->row_iter || ghostty_render_state_row_iterator_new(NULL, &vt->row_iter) == GHOSTTY_SUCCESS) &&
         (vt->row_cells || ghostty_render_state_row_cells_new(NULL, &vt->row_cells) == GHOSTTY_SUCCESS) &&
         (vt->encoder || ghostty_key_encoder_new(NULL, &vt->encoder) == GHOSTTY_SUCCESS) &&
         (vt->key_event || ghostty_key_event_new(NULL, &vt->key_event) == GHOSTTY_SUCCESS);
}

void comet_vt_free(CometVt *vt) {
  if (!vt) return;
  free_terminal_handles(vt);
  if (vt->key_event) ghostty_key_event_free(vt->key_event);
  if (vt->encoder) ghostty_key_encoder_free(vt->encoder);
  if (vt->row_cells) ghostty_render_state_row_cells_free(vt->row_cells);
  if (vt->row_iter) ghostty_render_state_row_iterator_free(vt->row_iter);
  ghostty_terminal_free(vt->terminal);
  free(vt->answers); free(vt->made); free(vt);
}

size_t comet_vt_write(CometVt *vt, const uint8_t *data, size_t len) { ghostty_terminal_vt_write(vt->terminal, data, len); return vt->answered; }
void comet_vt_take(CometVt *vt, uint8_t *out) { if (out && vt->answered) memcpy(out, vt->answers, vt->answered); vt->answered = 0; }
void comet_vt_copy_made(CometVt *vt, uint8_t *out) { if (out && vt->made_len) memcpy(out, vt->made, vt->made_len); make(vt, NULL, 0); }
const char *comet_vt_snapshot_format(void) { return COMET_SNAPSHOT_FORMAT; }
uint64_t comet_vt_hold(CometVt *vt) { return vt->held ? vt->holds : 0; }

void comet_vt_release(CometVt *vt) {
  GhosttyTerminalModeConfig off = {.mode = GHOSTTY_MODE_SYNC_OUTPUT, .value = false};
  TSET(vt->terminal, MODE, &off);
  vt->held = false;
}

ptrdiff_t comet_vt_take_title(CometVt *vt) {
  if (!vt->titled) return -1;
  vt->titled = false;
  GhosttyString s = {0};
  return TGET(vt->terminal, TITLE, &s) ? (ptrdiff_t)make_copy(vt, s.ptr, s.len) : 0;
}

static bool grid_ref(GhosttyTerminal t, size_t col, size_t row, GhosttyPointTag tag, GhosttyGridRef *out) {
  *out = (GhosttyGridRef)GHOSTTY_INIT_SIZED(GhosttyGridRef);
  GhosttyPoint pt = {.tag = tag, .value.coordinate = {.x = (uint16_t)col, .y = (uint32_t)row}};
  return ghostty_terminal_grid_ref(t, pt, out) == GHOSTTY_SUCCESS;
}

static bool ref_at(GhosttyTerminal t, const GhosttyGridRef *ref, CometAt *out) {
  GhosttyPointCoordinate c = {0};
  if (ghostty_terminal_point_from_grid_ref(t, ref, GHOSTTY_POINT_TAG_SCREEN, &c) != GHOSTTY_SUCCESS) return false;
  *out = (CometAt){.row = c.y, .col = c.x};
  return true;
}

// Clears screen and history above the cursor's wrapped line, preserving any unfinished escape sequence.
size_t comet_vt_clear(CometVt *vt) {
  GhosttyTerminal t = vt->terminal;
  uint16_t y = 0;
  TGET(t, CURSOR_Y, &y);
  uint32_t top = y;
  for (GhosttyGridRef ref; top > 0; top--) {
    GhosttyRow raw; bool wrap = false;
    if (!grid_ref(t, 0, top - 1, GHOSTTY_POINT_TAG_ACTIVE, &ref) ||
        ghostty_grid_ref_row(&ref, &raw) != GHOSTTY_SUCCESS ||
        ghostty_row_get(raw, GHOSTTY_ROW_DATA_WRAP, &wrap) != GHOSTTY_SUCCESS || !wrap) break;
  }
  char head[48];
  int len = top ? snprintf(head, sizeof head, "\x18\x1b[%uS\x1b[%uA\x1b[3J", top, top) : snprintf(head, sizeof head, "\x18\x1b[3J");
  size_t pending = 0;
  ghostty_terminal_continuation_buf(t, NULL, 0, &pending);
  uint8_t *bytes = malloc((size_t)len + pending);
  if (!bytes) return make(vt, NULL, 0);
  memcpy(bytes, head, (size_t)len);
  if (pending && ghostty_terminal_continuation_buf(t, bytes + len, pending, &pending) != GHOSTTY_SUCCESS) pending = 0;
  ghostty_terminal_vt_write(t, bytes, (size_t)len + pending);
  TSET(t, SELECTION, NULL);
  return make(vt, bytes, (size_t)len + pending);
}

size_t comet_vt_snapshot(CometVt *vt) {
  uint8_t *enc = NULL; size_t len = 0;
  if (ghostty_snapshot_encode_alloc(vt->terminal, NULL, &enc, &len) != GHOSTTY_SUCCESS || !enc) return make(vt, NULL, 0);
  return make_ghostty(vt, enc, len);
}

static size_t format(CometVt *vt, GhosttyFormatterTerminalOptions opt, const char *head) {
  GhosttyFormatter fmt = NULL; uint8_t *text = NULL; size_t len = 0, start = strlen(head);
  if (ghostty_formatter_terminal_new(NULL, &fmt, vt->terminal, opt) != GHOSTTY_SUCCESS) return make(vt, NULL, 0);
  GhosttyResult res = ghostty_formatter_format_alloc(fmt, NULL, &text, &len);
  ghostty_formatter_free(fmt);
  if (res != GHOSTTY_SUCCESS || !text) return make(vt, NULL, 0);
  uint8_t *bytes = malloc(start + len);
  if (bytes) { memcpy(bytes, head, start); memcpy(bytes + start, text, len); }
  ghostty_free(NULL, text, len);
  return make(vt, bytes, start + len);
}

size_t comet_vt_text(CometVt *vt, bool escapes) {
  GhosttyFormatterTerminalOptions opt = GHOSTTY_INIT_SIZED(GhosttyFormatterTerminalOptions);
  opt.emit = escapes ? GHOSTTY_FORMATTER_FORMAT_VT : GHOSTTY_FORMATTER_FORMAT_PLAIN;
  opt.trim = true;
  opt.extra = (GhosttyFormatterTerminalExtra)GHOSTTY_INIT_SIZED(GhosttyFormatterTerminalExtra);
  opt.extra.screen = (GhosttyFormatterScreenExtra)GHOSTTY_INIT_SIZED(GhosttyFormatterScreenExtra);
  if (escapes) {
    opt.extra.modes = opt.extra.scrolling_region = opt.extra.tabstops = opt.extra.pwd = opt.extra.keyboard = true;
    GhosttyFormatterScreenExtra *s = &opt.extra.screen;
    s->cursor = s->style = s->hyperlink = s->protection = s->kitty_keyboard = s->charsets = true;
  }
  return format(vt, opt, escapes ? "\x1b[?1049l\x1b[H\x1b[2J\x1b[3J" : "");
}

// The last rows as Ghostty draws them, with no state around them. It ends a row's style before the next row.
size_t comet_vt_rows(CometVt *vt, size_t last) {
  size_t total = 0;
  GhosttySelection sel = GHOSTTY_INIT_SIZED(GhosttySelection);
  if (!TGET(vt->terminal, TOTAL_ROWS, &total) || !total ||
      !grid_ref(vt->terminal, 0, total > last ? total - last : 0, GHOSTTY_POINT_TAG_SCREEN, &sel.start) ||
      !grid_ref(vt->terminal, vt->size.columns - 1u, total - 1, GHOSTTY_POINT_TAG_SCREEN, &sel.end)) return make(vt, NULL, 0);
  GhosttyFormatterTerminalOptions opt = GHOSTTY_INIT_SIZED(GhosttyFormatterTerminalOptions);
  opt.emit = GHOSTTY_FORMATTER_FORMAT_VT; opt.trim = true; opt.selection = &sel;
  opt.extra = (GhosttyFormatterTerminalExtra)GHOSTTY_INIT_SIZED(GhosttyFormatterTerminalExtra);
  opt.extra.screen = (GhosttyFormatterScreenExtra)GHOSTTY_INIT_SIZED(GhosttyFormatterScreenExtra);
  return format(vt, opt, "");
}

bool comet_vt_restore(CometVt *vt, const uint8_t *data, size_t len) {
  GhosttySnapshotDecoder dec = NULL;
  if (ghostty_snapshot_decoder_new_buf(NULL, &dec, data, len) != GHOSTTY_SUCCESS) return false;
  size_t cont = CONTINUATION_BYTES; bool retain = true;
  ghostty_snapshot_decoder_set(dec, GHOSTTY_SNAPSHOT_DECODER_OPT_MAX_CONTINUATION_BYTES, &cont);
  ghostty_snapshot_decoder_set(dec, GHOSTTY_SNAPSHOT_DECODER_OPT_RETAIN_CONTINUATION, &retain);
  GhosttyTerminal t = NULL;
  GhosttyResult ok = ghostty_snapshot_decoder_decode(dec, &t);
  ghostty_snapshot_decoder_free(dec);
  if (ok != GHOSTTY_SUCCESS || !t) return false;
  free_terminal_handles(vt); effects(vt, t); ghostty_terminal_free(vt->terminal); vt->terminal = t;
  uint16_t cols = 0, rows = 0; uint32_t w = 0, h = 0;
  TGET(t, COLS, &cols); TGET(t, ROWS, &rows); TGET(t, WIDTH_PX, &w); TGET(t, HEIGHT_PX, &h);
  GhosttySizeReportSize sz = vt->size;
  // A resize ends a hold, so only resize when geometry actually differs.
  if (cols != sz.columns || rows != sz.rows || w != sz.columns * sz.cell_width || h != sz.rows * sz.cell_height)
    ghostty_terminal_resize(t, sz.columns, sz.rows, sz.cell_width, sz.cell_height);
  GhosttyTerminalModeConfig sync = {.mode = GHOSTTY_MODE_SYNC_OUTPUT};
  TGET(t, MODE, &sync);
  vt->held = sync.value; if (vt->held) vt->holds++;
  vt->titled = true;
  if (vt->draws && ghostty_render_state_new(NULL, &vt->render) != GHOSTTY_SUCCESS) vt->render = NULL;
  return true;
}

bool comet_vt_resize(CometVt *vt, uint16_t cols, uint16_t rows) {
  if (ghostty_terminal_resize(vt->terminal, cols, rows, vt->size.cell_width, vt->size.cell_height) != GHOSTTY_SUCCESS) return false;
  vt->size.columns = cols; vt->size.rows = rows;
  return true;
}

void comet_vt_set_host(CometVt *vt, const uint8_t *rgb, uint32_t cw, uint32_t ch, bool dark) {
  GhosttyColorRgb fg = {rgb[0], rgb[1], rgb[2]}, bg = {rgb[3], rgb[4], rgb[5]}, pal[PALETTE];
  if (!TGET(vt->terminal, COLOR_PALETTE_DEFAULT, pal)) return;
  for (int i = 0; i < NAMED; i++) pal[i] = (GhosttyColorRgb){rgb[6 + 3 * i], rgb[7 + 3 * i], rgb[8 + 3 * i]};
  TSET(vt->terminal, COLOR_FOREGROUND, &fg); TSET(vt->terminal, COLOR_BACKGROUND, &bg);
  TSET(vt->terminal, COLOR_CURSOR, &fg); TSET(vt->terminal, COLOR_PALETTE, pal);
  vt->dark = dark; vt->hosted = true;
  // A resize ends a hold, so only a new cell size resizes.
  if (cw == vt->size.cell_width && ch == vt->size.cell_height) return;
  vt->size.cell_width = cw; vt->size.cell_height = ch;
  ghostty_terminal_resize(vt->terminal, vt->size.columns, vt->size.rows, cw, ch);
}

uint32_t comet_vt_modes(CometVt *vt) {
  const GhosttyMode ms[] = { GHOSTTY_MODE_DECCKM, GHOSTTY_MODE_FOCUS_EVENT, GHOSTTY_MODE_NORMAL_MOUSE,
    GHOSTTY_MODE_BUTTON_MOUSE, GHOSTTY_MODE_ANY_MOUSE, GHOSTTY_MODE_SGR_MOUSE, GHOSTTY_MODE_UTF8_MOUSE,
    GHOSTTY_MODE_ALT_SCROLL, GHOSTTY_MODE_BRACKETED_PASTE };
  uint32_t bits = 0;
  for (unsigned i = 0; i < 9; i++) {
    GhosttyTerminalModeConfig q = {.mode = ms[i]};
    if (TGET(vt->terminal, MODE, &q) && q.value) bits |= 1u << i;
  }
  int screen = 0; uint8_t kitty = 0;
  if (TGET(vt->terminal, ACTIVE_SCREEN, &screen) && screen == GHOSTTY_TERMINAL_SCREEN_ALTERNATE) bits |= 1u << 9;
  TGET(vt->terminal, KITTY_KEYBOARD_FLAGS, &kitty);
  return bits | ((uint32_t)kitty << 16);
}

void comet_vt_scroll(CometVt *vt, intptr_t value, bool absolute) {
  GhosttyTerminalScrollViewport b = {.tag = absolute ? GHOSTTY_SCROLL_VIEWPORT_ROW : GHOSTTY_SCROLL_VIEWPORT_DELTA};
  if (absolute) b.value.row = (size_t)value; else b.value.delta = value;
  ghostty_terminal_scroll_viewport(vt->terminal, b);
}

void comet_vt_scrollbar(CometVt *vt, uint64_t out[3]) {
  GhosttyTerminalScrollbar bar = {0};
  TGET(vt->terminal, SCROLLBAR, &bar);
  out[0] = bar.total; out[1] = bar.offset; out[2] = bar.len;
}

static bool rgb_eq(GhosttyColorRgb a, GhosttyColorRgb b) { return a.r == b.r && a.g == b.g && a.b == b.b; }
static uint32_t paint_rgb(GhosttyColorRgb c) { return 0x01000000u | ((uint32_t)c.r << 16) | ((uint32_t)c.g << 8) | c.b; }
static uint32_t paint_of(const GhosttyColorRgb pal[PALETTE], const GhosttyColorRgb def[PALETTE], GhosttyStyleColor c) {
  if (c.tag == GHOSTTY_STYLE_COLOR_RGB) return paint_rgb(c.value.rgb);
  if (c.tag == GHOSTTY_STYLE_COLOR_PALETTE) { uint8_t i = c.value.palette; return (i < NAMED && rgb_eq(pal[i], def[i])) ? (0x100u | i) : paint_rgb(pal[i]); }
  return 0;
}

void comet_vt_cursor(CometVt *vt, bool update, CometCursor *out) {
  memset(out, 0, sizeof(*out));
  if (!vt->render) return;
  if (update && !vt->held) ghostty_render_state_update(vt->render, vt->terminal);
  GhosttyRenderStateCursor c = GHOSTTY_INIT_SIZED(GhosttyRenderStateCursor);
  ghostty_render_state_get(vt->render, GHOSTTY_RENDER_STATE_DATA_CURSOR, &c);
  uint16_t max_row = vt->size.rows ? vt->size.rows - 1 : 0, row = c.viewport_y < max_row ? c.viewport_y : max_row;
  uint16_t col = c.wide_tail && c.viewport_x > 0 ? c.viewport_x - 1 : c.viewport_x;
  GhosttyGridRef ref; GhosttyCell cell = 0; int wide = 0;
  bool is_wide = grid_ref(vt->terminal, col, row, GHOSTTY_POINT_TAG_VIEWPORT, &ref) &&
                 ghostty_grid_ref_cell(&ref, &cell) == GHOSTTY_SUCCESS &&
                 ghostty_cell_get(cell, GHOSTTY_CELL_DATA_WIDE, &wide) == GHOSTTY_SUCCESS && wide == GHOSTTY_CELL_WIDE_WIDE;
  GhosttyColorRgb cur = {0}, def = {0};
  bool got_cur = TGET(vt->terminal, COLOR_CURSOR, &cur), got_def = TGET(vt->terminal, COLOR_CURSOR_DEFAULT, &def);
  uint8_t shape = c.visual_style == GHOSTTY_RENDER_STATE_CURSOR_VISUAL_STYLE_BAR ? 1
                : c.visual_style == GHOSTTY_RENDER_STATE_CURSOR_VISUAL_STYLE_UNDERLINE ? 2 : 0;
  *out = (CometCursor){ .col = col, .row = row, .color = (got_cur && (!got_def || !rgb_eq(cur, def))) ? paint_rgb(cur) : 0,
    .flags = ((c.visible && c.viewport_has_value) ? 1 : 0) | (c.blinking ? 2 : 0) | (is_wide ? 4 : 0) | (shape << 3) };
}

uint32_t comet_vt_read(CometVt *vt, CometCursor *cursor, void *ctx, CometRowCb on_row, CometCellCb on_cell) {
  comet_vt_cursor(vt, true, cursor);
  if (!vt->render) return 0;
  GhosttyColorRgb fg = {0}, fg_def = {0}, bg = {0}, bg_def = {0}, pal[PALETTE] = {0}, pal_def[PALETTE] = {0};
  TGET(vt->terminal, COLOR_FOREGROUND, &fg); TGET(vt->terminal, COLOR_FOREGROUND_DEFAULT, &fg_def);
  TGET(vt->terminal, COLOR_BACKGROUND, &bg); TGET(vt->terminal, COLOR_BACKGROUND_DEFAULT, &bg_def);
  TGET(vt->terminal, COLOR_PALETTE, pal); TGET(vt->terminal, COLOR_PALETTE_DEFAULT, pal_def);
  uint32_t bg_override = rgb_eq(bg, bg_def) ? 0 : paint_rgb(bg);
  uint32_t plain_fg = rgb_eq(fg, fg_def) ? 1u : paint_rgb(fg), plain_bg = bg_override ? bg_override : 2u;
  uint8_t stack[64], *buf = stack; size_t cap = sizeof stack;
  GhosttyRenderStateRowIterator rows = vt->row_iter;
  ghostty_render_state_get(vt->render, GHOSTTY_RENDER_STATE_DATA_ROW_ITERATOR, &rows);
  while (ghostty_render_state_row_iterator_next(rows)) {
    GhosttyRow raw = 0; bool wrap = false;
    ghostty_render_state_row_get(rows, GHOSTTY_RENDER_STATE_ROW_DATA_RAW, &raw);
    ghostty_row_get(raw, GHOSTTY_ROW_DATA_WRAP, &wrap);
    on_row(ctx, wrap);
    GhosttyRenderStateRowCells cells = vt->row_cells;
    ghostty_render_state_row_get(rows, GHOSTTY_RENDER_STATE_ROW_DATA_CELLS, &cells);
    for (size_t col = 0; ghostty_render_state_row_cells_next(cells); col++) {
      GhosttyCell cell = 0; int wide = 0; bool styled = false, hidden = false;
      CGET(cells, RAW, &cell); ghostty_cell_get(cell, GHOSTTY_CELL_DATA_WIDE, &wide);
      if (wide == GHOSTTY_CELL_WIDE_SPACER_TAIL || wide == GHOSTTY_CELL_WIDE_SPACER_HEAD) continue;
      CGET(cells, HAS_STYLING, &styled);
      uint32_t cfg = plain_fg, cbg = 0, ul = 0; uint8_t attr = 0;
      if (styled) {
        GhosttyStyle gs = GHOSTTY_INIT_SIZED(GhosttyStyle); CGET(cells, STYLE, &gs);
        cfg = paint_of(pal, pal_def, gs.fg_color); if (!cfg) cfg = plain_fg;
        cbg = paint_of(pal, pal_def, gs.bg_color);
        if (gs.inverse) { uint32_t g = cbg ? cbg : plain_bg; cbg = cfg; cfg = g; }
        ul = paint_of(pal, pal_def, gs.underline_color); hidden = gs.invisible;
        uint8_t u = (!hidden && gs.underline >= 1 && gs.underline <= 5) ? (uint8_t)gs.underline : 0;
        attr = (gs.bold ? 1 : 0) | (gs.faint ? 2 : 0) | (gs.italic ? 4 : 0) | (!hidden && gs.strikethrough ? 8 : 0) | (u << 4);
      }
      size_t len = 0;
      if (!hidden) {
        GhosttyBuffer gb = {.ptr = buf, .cap = cap};
        GhosttyResult r = CGET(cells, GRAPHEMES_UTF8, &gb);
        if (r == GHOSTTY_OUT_OF_SPACE) {
          uint8_t *grown = realloc(buf == stack ? NULL : buf, gb.len);
          if (grown) { buf = grown; cap = gb.len; gb = (GhosttyBuffer){.ptr = buf, .cap = cap}; r = CGET(cells, GRAPHEMES_UTF8, &gb); }
        }
        if (r == GHOSTTY_SUCCESS) len = gb.len;
      }
      on_cell(ctx, col, wide == GHOSTTY_CELL_WIDE_WIDE, buf, len, cfg, cbg, ul, attr);
    }
  }
  if (buf != stack) free(buf);
  return bg_override;
}

bool comet_vt_screen_at(CometVt *vt, size_t row, size_t col, CometAt *out) {
  GhosttyGridRef ref; return grid_ref(vt->terminal, col, row, GHOSTTY_POINT_TAG_VIEWPORT, &ref) && ref_at(vt->terminal, &ref, out);
}

size_t comet_vt_hyperlink(CometVt *vt, CometAt at) {
  GhosttyGridRef ref; size_t len = 0;
  if (!grid_ref(vt->terminal, at.col, at.row, GHOSTTY_POINT_TAG_SCREEN, &ref) ||
      ghostty_grid_ref_hyperlink_uri(&ref, NULL, 0, &len) != GHOSTTY_OUT_OF_SPACE || !len) return make(vt, NULL, 0);
  uint8_t *uri = malloc(len);
  if (!uri || ghostty_grid_ref_hyperlink_uri(&ref, uri, len, &len) != GHOSTTY_SUCCESS) { free(uri); return make(vt, NULL, 0); }
  return make(vt, uri, len);
}

void comet_vt_mark(CometVt *vt, uint8_t slot, const CometAt *at) {
  if (slot >= 3) return;
  ghostty_tracked_grid_ref_free(vt->marks[slot]); vt->marks[slot] = NULL;
  if (!at) return;
  GhosttyPoint pt = {.tag = GHOSTTY_POINT_TAG_SCREEN, .value.coordinate = {.x = (uint16_t)at->col, .y = (uint32_t)at->row}};
  ghostty_terminal_grid_ref_track(vt->terminal, pt, &vt->marks[slot]);
}

bool comet_vt_marked(CometVt *vt, uint8_t slot, CometAt *out) {
  GhosttyPointCoordinate c = {0};
  if (slot >= 3 || !vt->marks[slot] || ghostty_tracked_grid_ref_point(vt->marks[slot], GHOSTTY_POINT_TAG_SCREEN, &c) != GHOSTTY_SUCCESS) return false;
  *out = (CometAt){.row = c.y, .col = c.x}; return true;
}

static bool sel_range(GhosttyTerminal t, const GhosttySelection *s, CometRange *out) {
  CometAt a, b;
  if (!ref_at(t, &s->start, &a) || !ref_at(t, &s->end, &b)) return false;
  if (s->rectangle) {
    out->start = (CometAt){.row = a.row < b.row ? a.row : b.row, .col = a.col < b.col ? a.col : b.col};
    out->end = (CometAt){.row = a.row > b.row ? a.row : b.row, .col = a.col > b.col ? a.col : b.col};
  } else {
    bool swap = b.row < a.row || (b.row == a.row && b.col < a.col);
    out->start = swap ? b : a; out->end = swap ? a : b;
  }
  out->block = s->rectangle; return true;
}

static bool range_sel(GhosttyTerminal t, CometRange r, GhosttySelection *out) {
  *out = (GhosttySelection)GHOSTTY_INIT_SIZED(GhosttySelection); out->rectangle = r.block;
  return grid_ref(t, r.start.col, r.start.row, GHOSTTY_POINT_TAG_SCREEN, &out->start) &&
         grid_ref(t, r.end.col, r.end.row, GHOSTTY_POINT_TAG_SCREEN, &out->end);
}

void comet_vt_select(CometVt *vt, const CometRange *range) {
  GhosttySelection sel; TSET(vt->terminal, SELECTION, (range && range_sel(vt->terminal, *range, &sel)) ? &sel : NULL);
}

bool comet_vt_selection(CometVt *vt, CometRange *out) {
  GhosttySelection sel = GHOSTTY_INIT_SIZED(GhosttySelection);
  return TGET(vt->terminal, SELECTION, &sel) && sel_range(vt->terminal, &sel, out);
}

// kind: 0 = word, 1 = line, 2 = all.
bool comet_vt_select_unit(CometVt *vt, uint8_t kind, CometAt at, const uint32_t *bounds, size_t n, CometRange *out) {
  GhosttySelection sel = GHOSTTY_INIT_SIZED(GhosttySelection); GhosttyResult res;
  if (kind == 2) res = ghostty_terminal_select_all(vt->terminal, &sel);
  else {
    GhosttyGridRef ref;
    if (!grid_ref(vt->terminal, at.col, at.row, GHOSTTY_POINT_TAG_SCREEN, &ref)) return false;
    if (kind == 0) {
      GhosttyTerminalSelectWordOptions opt = GHOSTTY_INIT_SIZED(GhosttyTerminalSelectWordOptions);
      opt.ref = ref; opt.boundary_codepoints = bounds; opt.boundary_codepoints_len = n;
      res = ghostty_terminal_select_word(vt->terminal, &opt, &sel);
    } else {
      GhosttyTerminalSelectLineOptions opt = GHOSTTY_INIT_SIZED(GhosttyTerminalSelectLineOptions);
      opt.ref = ref; res = ghostty_terminal_select_line(vt->terminal, &opt, &sel);
    }
  }
  return res == GHOSTTY_SUCCESS && sel_range(vt->terminal, &sel, out);
}

size_t comet_vt_selection_text(CometVt *vt, CometRange range, bool trim) {
  GhosttySelection sel;
  if (!range_sel(vt->terminal, range, &sel)) return make(vt, NULL, 0);
  GhosttyTerminalSelectionFormatOptions opt = GHOSTTY_INIT_SIZED(GhosttyTerminalSelectionFormatOptions);
  opt.emit = GHOSTTY_FORMATTER_FORMAT_PLAIN; opt.unwrap = true; opt.trim = trim; opt.selection = &sel;
  uint8_t *ptr = NULL; size_t len = 0;
  if (ghostty_terminal_selection_format_alloc(vt->terminal, NULL, opt, &ptr, &len) != GHOSTTY_SUCCESS || !ptr) return make(vt, NULL, 0);
  return make_ghostty(vt, ptr, len);
}

void comet_vt_search(CometVt *vt, const uint8_t *needle, size_t len) {
  if (!vt->search && ghostty_search_new(NULL, &vt->search, vt->terminal) != GHOSTTY_SUCCESS) { vt->search = NULL; return; }
  GhosttyString s = {.ptr = needle, .len = len};
  ghostty_search_set(vt->search, GHOSTTY_SEARCH_OPT_NEEDLE, &s);
}

bool comet_vt_search_more(CometVt *vt) {
  if (!vt->search) return true;
  GhosttySearchStatus status = GHOSTTY_SEARCH_STATUS_FEED_REQUIRED;
  for (int i = 0; i < SEARCH_STEPS; i++) {
    if (status == GHOSTTY_SEARCH_STATUS_FEED_REQUIRED) ghostty_search_feed(vt->search);
    ghostty_search_tick(vt->search, &status);
    if (status == GHOSTTY_SEARCH_STATUS_COMPLETE) return true;
  }
  return false;
}

void comet_vt_search_matches(CometVt *vt, bool near, void *ctx, void (*cb)(void *, CometRange)) {
  if (!vt->search) return;
  GhosttySearchData data = near ? GHOSTTY_SEARCH_DATA_VIEWPORT_MATCHES : GHOSTTY_SEARCH_DATA_MATCHES;
  GhosttySelectionBuffer buf = {0};
  if (ghostty_search_get(vt->search, data, &buf) != GHOSTTY_OUT_OF_SPACE || !buf.len) return;
  GhosttySelection *found = calloc(buf.len, sizeof(*found));
  if (!found) return;
  for (size_t i = 0; i < buf.len; i++) found[i] = (GhosttySelection)GHOSTTY_INIT_SIZED(GhosttySelection);
  buf = (GhosttySelectionBuffer){.ptr = found, .cap = buf.len};
  if (ghostty_search_get(vt->search, data, &buf) == GHOSTTY_SUCCESS)
    for (size_t i = 0; i < buf.len; i++) { CometRange r; if (sel_range(vt->terminal, &found[i], &r)) cb(ctx, r); }
  free(found);
}

// special: -1 = multi-char text, 0 = single-char text (mapped from unshifted), 1..14 = named keys, 15..26 = F1..F12.
size_t comet_vt_key(CometVt *vt, int32_t special, uint16_t mods, uint16_t consumed, const uint8_t *utf8, size_t utf8_len, uint32_t unshifted, uint8_t *out, size_t cap) {
  if (!vt->encoder || !vt->key_event) return 0;
  static const GhosttyKey named[] = { GHOSTTY_KEY_ENTER, GHOSTTY_KEY_BACKSPACE, GHOSTTY_KEY_TAB, GHOSTTY_KEY_ESCAPE,
    GHOSTTY_KEY_DELETE, GHOSTTY_KEY_INSERT, GHOSTTY_KEY_ARROW_UP, GHOSTTY_KEY_ARROW_DOWN, GHOSTTY_KEY_ARROW_LEFT,
    GHOSTTY_KEY_ARROW_RIGHT, GHOSTTY_KEY_HOME, GHOSTTY_KEY_END, GHOSTTY_KEY_PAGE_UP, GHOSTTY_KEY_PAGE_DOWN };
  static const GhosttyKey punct[] = { GHOSTTY_KEY_SPACE, GHOSTTY_KEY_MINUS, GHOSTTY_KEY_EQUAL, GHOSTTY_KEY_BRACKET_LEFT,
    GHOSTTY_KEY_BRACKET_RIGHT, GHOSTTY_KEY_BACKSLASH, GHOSTTY_KEY_SEMICOLON, GHOSTTY_KEY_QUOTE, GHOSTTY_KEY_COMMA,
    GHOSTTY_KEY_PERIOD, GHOSTTY_KEY_SLASH, GHOSTTY_KEY_BACKQUOTE };
  static const uint32_t named_cp[] = {'\r', 0x7f, '\t', 0x1b};
  static const char digits[] = ")!@#$%^&*(", lo[] = " -=[]\\;',./`", hi[] = " _+{}|:\"<>?~";
  GhosttyKey code = GHOSTTY_KEY_UNIDENTIFIED;
  if (special == 0) {
    uint32_t c = (unshifted >= 'A' && unshifted <= 'Z') ? unshifted + ('a' - 'A') : unshifted;
    const char *p;
    if (c >= 'a' && c <= 'z') { code = (GhosttyKey)(GHOSTTY_KEY_A + (c - 'a')); unshifted = c; }
    else if (c >= '0' && c <= '9') { code = (GhosttyKey)(GHOSTTY_KEY_DIGIT_0 + (c - '0')); unshifted = c; }
    else if (c > 0 && c < 128 && (p = strchr(digits, (int)c))) { size_t i = (size_t)(p - digits); code = (GhosttyKey)(GHOSTTY_KEY_DIGIT_0 + i); unshifted = (uint32_t)('0' + i); }
    else if (c > 0 && c < 128 && (p = strchr(lo, (int)c))) { size_t i = (size_t)(p - lo); code = punct[i]; unshifted = (uint32_t)lo[i]; }
    else if (c > 0 && c < 128 && (p = strchr(hi, (int)c))) { size_t i = (size_t)(p - hi); code = punct[i]; unshifted = (uint32_t)lo[i]; }
  } else if (special >= 1 && special <= 14) { code = named[special - 1]; unshifted = special <= 4 ? named_cp[special - 1] : 0; }
  else if (special >= 15 && special <= 26) { code = (GhosttyKey)(GHOSTTY_KEY_F1 + (special - 15)); unshifted = 0; }
  GhosttyOptionAsAlt opt_alt = GHOSTTY_OPTION_AS_ALT_TRUE;
  ghostty_key_encoder_setopt_from_terminal(vt->encoder, vt->terminal);
  // Taking the terminal's options turns Option-as-Alt off, which would send "b" for Option+B.
  ghostty_key_encoder_setopt(vt->encoder, GHOSTTY_KEY_ENCODER_OPT_MACOS_OPTION_AS_ALT, &opt_alt);
  ghostty_key_event_set_action(vt->key_event, GHOSTTY_KEY_ACTION_PRESS);
  ghostty_key_event_set_key(vt->key_event, code);
  ghostty_key_event_set_mods(vt->key_event, mods);
  ghostty_key_event_set_consumed_mods(vt->key_event, consumed);
  ghostty_key_event_set_utf8(vt->key_event, (const char *)utf8, utf8_len);
  ghostty_key_event_set_unshifted_codepoint(vt->key_event, unshifted);
  size_t len = 0;
  GhosttyResult ok = ghostty_key_encoder_encode(vt->encoder, vt->key_event, (char *)out, cap, &len);
  ghostty_key_event_set_utf8(vt->key_event, NULL, 0);
  return ok == GHOSTTY_SUCCESS ? len : 0;
}

void comet_vt_abi(size_t out[12]) {
  out[0] = sizeof(CometAt); out[1] = offsetof(CometAt, row); out[2] = offsetof(CometAt, col);
  out[3] = sizeof(CometRange); out[4] = offsetof(CometRange, start); out[5] = offsetof(CometRange, end); out[6] = offsetof(CometRange, block);
  out[7] = sizeof(CometCursor); out[8] = offsetof(CometCursor, col); out[9] = offsetof(CometCursor, row); out[10] = offsetof(CometCursor, color); out[11] = offsetof(CometCursor, flags);
}
