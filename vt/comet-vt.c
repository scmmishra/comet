// Sets up a libghostty-vt terminal the way Comet runs one, and answers what a program asks it. The core and the app
// both build on this file, so their terminals keep the same history and give the same answers. The core reaches it
// through bun:ffi, which cannot pass a struct or take a callback safely, so every call here takes and returns plain
// values. The answers wait in a buffer until the caller takes them, and so do the bytes of a clear, a snapshot or the
// text, in a second buffer that `comet_vt_copy_made` empties.
#include <ghostty/vt.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

// Ghostty frees whole pages of history, so this is about 8,000 lines of 120 columns. A cap on lines would make it
// clear a page each time the oldest line goes, which slows plain output down several times.
#define SCROLLBACK_BYTES (8u << 20)
// The longest unfinished sequence a clear keeps for the program to go on with, such as a long OSC.
#define CONTINUATION_BYTES (1u << 20)
#define PALETTE 256
#define NAMED 16
// Ghostty's snapshot format has no compatibility promise yet, so a snapshot is named by the Ghostty commit that wrote
// it. vt/build.sh and native/build.rs pass it in from vt/ghostty.env.
#ifndef COMET_SNAPSHOT_FORMAT
#error "COMET_SNAPSHOT_FORMAT names the Ghostty commit, from vt/ghostty.env"
#endif

typedef struct CometVt {
  GhosttyTerminal terminal;
  uint8_t *answers;
  size_t answered;
  size_t room;
  uint8_t *made;
  size_t made_len;
  GhosttySizeReportSize size;
  bool dark;
  bool hosted;
  bool titled;
  uint64_t holds;
  bool held;
  // Only a client that draws the terminal makes one.
  GhosttyRenderState render;
} CometVt;

static void on_write_pty(GhosttyTerminal terminal, void *userdata, const uint8_t *data, size_t len) {
  (void)terminal;
  CometVt *vt = userdata;
  if (vt->answered + len > vt->room) {
    size_t room = vt->room ? vt->room : 64;
    while (room < vt->answered + len) room *= 2;
    uint8_t *grown = realloc(vt->answers, room);
    if (!grown) return;
    vt->answers = grown;
    vt->room = room;
  }
  memcpy(vt->answers + vt->answered, data, len);
  vt->answered += len;
}

static void on_title_changed(GhosttyTerminal terminal, void *userdata) {
  (void)terminal;
  ((CometVt *)userdata)->titled = true;
}

static void on_render_hold(GhosttyTerminal terminal, void *userdata, bool held) {
  (void)terminal;
  CometVt *vt = userdata;
  // The screen holds the frame the program wants left on view now, before the output after the hold's start.
  if (held && !vt->held) {
    vt->holds++;
    if (vt->render) ghostty_render_state_update(vt->render, terminal);
  }
  vt->held = held;
}

static bool on_size(GhosttyTerminal terminal, void *userdata, GhosttySizeReportSize *out) {
  (void)terminal;
  *out = ((CometVt *)userdata)->size;
  return true;
}

// Silent until a client says which theme it draws with, so a program does not keep a wrong guess.
static bool on_color_scheme(GhosttyTerminal terminal, void *userdata, GhosttyColorScheme *out) {
  (void)terminal;
  CometVt *vt = userdata;
  *out = vt->dark ? GHOSTTY_COLOR_SCHEME_DARK : GHOSTTY_COLOR_SCHEME_LIGHT;
  return vt->hosted;
}

// A VT220 with ANSI colour, as Ghostty itself answers.
static bool on_device_attributes(GhosttyTerminal terminal, void *userdata, GhosttyDeviceAttributes *out) {
  (void)terminal;
  (void)userdata;
  memset(out, 0, sizeof(*out));
  out->primary.conformance_level = GHOSTTY_DA_CONFORMANCE_VT220;
  out->primary.features[0] = GHOSTTY_DA_FEATURE_ANSI_COLOR;
  out->primary.num_features = 1;
  out->secondary.device_type = GHOSTTY_DA_DEVICE_TYPE_VT220;
  out->secondary.firmware_version = 10;
  return true;
}

// What a terminal does for Comet. A snapshot keeps none of it, so a restored terminal takes it again.
static void effects(CometVt *vt, GhosttyTerminal t) {
  ghostty_terminal_set(t, GHOSTTY_TERMINAL_OPT_USERDATA, vt);
  ghostty_terminal_set(t, GHOSTTY_TERMINAL_OPT_WRITE_PTY, (const void *)on_write_pty);
  ghostty_terminal_set(t, GHOSTTY_TERMINAL_OPT_SIZE, (const void *)on_size);
  ghostty_terminal_set(t, GHOSTTY_TERMINAL_OPT_COLOR_SCHEME, (const void *)on_color_scheme);
  ghostty_terminal_set(t, GHOSTTY_TERMINAL_OPT_DEVICE_ATTRIBUTES, (const void *)on_device_attributes);
  ghostty_terminal_set(t, GHOSTTY_TERMINAL_OPT_TITLE_CHANGED, (const void *)on_title_changed);
  ghostty_terminal_set(t, GHOSTTY_TERMINAL_OPT_RENDER_HOLD, (const void *)on_render_hold);
}

CometVt *comet_vt_new(uint16_t cols, uint16_t rows) {
  CometVt *vt = calloc(1, sizeof(CometVt));
  if (!vt) return NULL;
  if (ghostty_terminal_new(NULL, &vt->terminal, cols, rows) != GHOSTTY_SUCCESS) {
    free(vt);
    return NULL;
  }
  vt->size = (GhosttySizeReportSize){.rows = rows, .columns = cols};
  GhosttyTerminal t = vt->terminal;
  effects(vt, t);
  // A snapshot keeps these, so a restored terminal has them without being told again.
  size_t scrollback = SCROLLBACK_BYTES, continuation = CONTINUATION_BYTES;
  ghostty_terminal_set(t, GHOSTTY_TERMINAL_OPT_SCROLLBACK_MAX_BYTES, &scrollback);
  ghostty_terminal_set(t, GHOSTTY_TERMINAL_OPT_CONTINUATION_MAX_BYTES, &continuation);
  // A steady bar until the program asks for another cursor.
  GhosttyTerminalCursorStyle bar = GHOSTTY_TERMINAL_CURSOR_STYLE_BAR;
  bool blink = false;
  ghostty_terminal_set(t, GHOSTTY_TERMINAL_OPT_DEFAULT_CURSOR_STYLE, &bar);
  ghostty_terminal_set(t, GHOSTTY_TERMINAL_OPT_DEFAULT_CURSOR_BLINK, &blink);
  return vt;
}

void comet_vt_free(CometVt *vt) {
  if (!vt) return;
  if (vt->render) ghostty_render_state_free(vt->render);
  ghostty_terminal_free(vt->terminal);
  free(vt->answers);
  free(vt->made);
  free(vt);
}

GhosttyTerminal comet_vt_terminal(CometVt *vt) { return vt->terminal; }

// Returns how many bytes of answers wait for `comet_vt_take`.
size_t comet_vt_write(CometVt *vt, const uint8_t *data, size_t len) {
  ghostty_terminal_vt_write(vt->terminal, data, len);
  return vt->answered;
}

// Copies up to `room` bytes of the waiting answers into `out`, and returns how many it copied.
size_t comet_vt_take(CometVt *vt, uint8_t *out, size_t room) {
  size_t taken = vt->answered < room ? vt->answered : room;
  memcpy(out, vt->answers, taken);
  memmove(vt->answers, vt->answers + taken, vt->answered - taken);
  vt->answered -= taken;
  return taken;
}

// Whether the title changed since the last call.
bool comet_vt_retitled(CometVt *vt) {
  bool titled = vt->titled;
  vt->titled = false;
  return titled;
}

// While a program holds its output back, with synchronized output (mode 2026), which hold this is, counted from 1.
// 0 when it holds nothing back.
uint64_t comet_vt_hold(CometVt *vt) { return vt->held ? vt->holds : 0; }

// Ends a hold that went on too long. The terminal has no clock, so the client times it.
void comet_vt_release(CometVt *vt) {
  GhosttyTerminalModeConfig off = {.mode = GHOSTTY_MODE_SYNC_OUTPUT, .value = false};
  ghostty_terminal_set(vt->terminal, GHOSTTY_TERMINAL_OPT_MODE, &off);
  vt->held = false;
}

// The state a client draws from. A client updates it only while no hold is on, and a hold updates it as it starts.
GhosttyRenderState comet_vt_render_state(CometVt *vt) {
  if (!vt->render && ghostty_render_state_new(NULL, &vt->render) != GHOSTTY_SUCCESS) vt->render = NULL;
  return vt->render;
}

static bool wraps(GhosttyTerminal t, uint32_t row) {
  GhosttyGridRef ref = GHOSTTY_INIT_SIZED(GhosttyGridRef);
  GhosttyPoint at = {.tag = GHOSTTY_POINT_TAG_ACTIVE, .value.coordinate = {.x = 0, .y = row}};
  GhosttyRow raw;
  bool wrap = false;
  return ghostty_terminal_grid_ref(t, at, &ref) == GHOSTTY_SUCCESS && ghostty_grid_ref_row(&ref, &raw) == GHOSTTY_SUCCESS &&
         ghostty_row_get(raw, GHOSTTY_ROW_DATA_WRAP, &wrap) == GHOSTTY_SUCCESS && wrap;
}

// Puts `len` bytes, which `bytes` holds and the shim now owns, in the made buffer, and returns how many.
static size_t make(CometVt *vt, uint8_t *bytes, size_t len) {
  free(vt->made);
  vt->made = bytes;
  vt->made_len = bytes ? len : 0;
  return vt->made_len;
}

// Copies the made bytes into `out`, which holds as many as the call that made them returned, and lets them go.
void comet_vt_copy_made(CometVt *vt, uint8_t *out) {
  if (vt->made_len) memcpy(out, vt->made, vt->made_len);
  make(vt, NULL, 0);
}

// Clears the screen and its history, all but the line the cursor is on, which moves to the top. A program in the
// middle of a sequence goes on with it after the clear. A clear inside a UTF-8 character shows it as U+FFFD. Returns
// how many bytes it wrote. They wait in the made buffer, so other screens of the terminal can take the same clear.
size_t comet_vt_clear(CometVt *vt) {
  GhosttyTerminal t = vt->terminal;
  uint16_t y = 0;
  ghostty_terminal_get(t, GHOSTTY_TERMINAL_DATA_CURSOR_Y, &y);
  uint32_t top = y;
  while (top > 0 && wraps(t, top - 1)) top--;
  char head[48];
  // CAN ends an unfinished sequence. Then the rows above the line scroll away, the cursor follows its line, and the
  // history goes. The unfinished sequence comes back last.
  int len = top ? snprintf(head, sizeof head, "\x18\x1b[%uS\x1b[%uA\x1b[3J", top, top) : snprintf(head, sizeof head, "\x18\x1b[3J");
  size_t pending = 0;
  ghostty_terminal_continuation_buf(t, NULL, 0, &pending);
  uint8_t *bytes = malloc((size_t)len + pending);
  if (!bytes) return make(vt, NULL, 0);
  memcpy(bytes, head, (size_t)len);
  if (pending && ghostty_terminal_continuation_buf(t, bytes + len, pending, &pending) != GHOSTTY_SUCCESS) pending = 0;
  ghostty_terminal_vt_write(t, bytes, (size_t)len + pending);
  ghostty_terminal_set(t, GHOSTTY_TERMINAL_OPT_SELECTION, NULL);
  return make(vt, bytes, (size_t)len + pending);
}

// The whole state of the terminal as a Ghostty snapshot, for a client that opens it. Returns its length, 0 if it
// could not be made.
size_t comet_vt_snapshot(CometVt *vt) {
  uint8_t *encoded = NULL;
  size_t len = 0;
  if (ghostty_snapshot_encode_alloc(vt->terminal, NULL, &encoded, &len) != GHOSTTY_SUCCESS || !encoded) return make(vt, NULL, 0);
  uint8_t *bytes = malloc(len);
  if (bytes) memcpy(bytes, encoded, len);
  ghostty_free(NULL, encoded, len);
  return make(vt, bytes, len);
}

const char *comet_vt_snapshot_format(void) { return COMET_SNAPSHOT_FORMAT; }

// The screen and its history as text, for a client that draws nothing. With `escapes`, it is the bytes that draw the
// active screen on a blank terminal, for a client that cannot read this commit's snapshots. They leave out the
// palette, which would stay over the client's own colours when its theme changes.
size_t comet_vt_text(CometVt *vt, bool escapes) {
  GhosttyFormatterTerminalOptions options = GHOSTTY_INIT_SIZED(GhosttyFormatterTerminalOptions);
  options.emit = escapes ? GHOSTTY_FORMATTER_FORMAT_VT : GHOSTTY_FORMATTER_FORMAT_PLAIN;
  options.trim = true;
  options.extra = (GhosttyFormatterTerminalExtra)GHOSTTY_INIT_SIZED(GhosttyFormatterTerminalExtra);
  options.extra.screen = (GhosttyFormatterScreenExtra)GHOSTTY_INIT_SIZED(GhosttyFormatterScreenExtra);
  if (escapes) {
    options.extra.modes = options.extra.scrolling_region = options.extra.tabstops = options.extra.pwd = options.extra.keyboard = true;
    GhosttyFormatterScreenExtra *screen = &options.extra.screen;
    screen->cursor = screen->style = screen->hyperlink = screen->protection = screen->kitty_keyboard = screen->charsets = true;
  }
  GhosttyFormatter formatter = NULL;
  if (ghostty_formatter_terminal_new(NULL, &formatter, vt->terminal, options) != GHOSTTY_SUCCESS) return make(vt, NULL, 0);
  uint8_t *text = NULL;
  size_t len = 0;
  GhosttyResult formatted = ghostty_formatter_format_alloc(formatter, NULL, &text, &len);
  ghostty_formatter_free(formatter);
  if (formatted != GHOSTTY_SUCCESS || !text) return make(vt, NULL, 0);
  // The primary screen, cleared with its history, so the bytes draw the same on any screen the client has.
  static const char blank[] = "\x1b[?1049l\x1b[H\x1b[2J\x1b[3J";
  size_t head = escapes ? sizeof blank - 1 : 0;
  uint8_t *bytes = malloc(head + len);
  if (bytes) {
    memcpy(bytes, blank, head);
    memcpy(bytes + head, text, len);
  }
  ghostty_free(NULL, text, len);
  return make(vt, bytes, head + len);
}

// Takes the state of a snapshot in place of its own, at its own size. It keeps its own if the snapshot does not
// decode, as when the snapshot came from another commit of Ghostty, whose format may differ. A client gets the
// terminal and its render state again after this, since the ones it had belong to the terminal that went.
bool comet_vt_restore(CometVt *vt, const uint8_t *data, size_t len) {
  GhosttySnapshotDecoder decoder = NULL;
  if (ghostty_snapshot_decoder_new_buf(NULL, &decoder, data, len) != GHOSTTY_SUCCESS) return false;
  size_t continuation = CONTINUATION_BYTES;
  bool retain = true;
  ghostty_snapshot_decoder_set(decoder, GHOSTTY_SNAPSHOT_DECODER_OPT_MAX_CONTINUATION_BYTES, &continuation);
  ghostty_snapshot_decoder_set(decoder, GHOSTTY_SNAPSHOT_DECODER_OPT_RETAIN_CONTINUATION, &retain);
  GhosttyTerminal t = NULL;
  GhosttyResult decoded = ghostty_snapshot_decoder_decode(decoder, &t);
  ghostty_snapshot_decoder_free(decoder);
  if (decoded != GHOSTTY_SUCCESS || !t) return false;
  effects(vt, t);
  ghostty_terminal_free(vt->terminal);
  vt->terminal = t;
  uint16_t cols = 0, rows = 0;
  uint32_t width = 0, height = 0;
  ghostty_terminal_get(t, GHOSTTY_TERMINAL_DATA_COLS, &cols);
  ghostty_terminal_get(t, GHOSTTY_TERMINAL_DATA_ROWS, &rows);
  ghostty_terminal_get(t, GHOSTTY_TERMINAL_DATA_WIDTH_PX, &width);
  ghostty_terminal_get(t, GHOSTTY_TERMINAL_DATA_HEIGHT_PX, &height);
  GhosttySizeReportSize size = vt->size;
  // A resize ends a hold, so a snapshot of this client's size and cell keeps the hold it has.
  bool fits = cols == size.columns && rows == size.rows && width == size.columns * size.cell_width && height == size.rows * size.cell_height;
  if (!fits) ghostty_terminal_resize(t, size.columns, size.rows, size.cell_width, size.cell_height);
  GhosttyTerminalModeConfig sync = {.mode = GHOSTTY_MODE_SYNC_OUTPUT};
  ghostty_terminal_get(t, GHOSTTY_TERMINAL_DATA_MODE, &sync);
  vt->held = sync.value;
  if (vt->held) vt->holds++;
  vt->titled = true;
  if (vt->render) ghostty_render_state_free(vt->render);
  vt->render = NULL;
  return true;
}

bool comet_vt_resize(CometVt *vt, uint16_t cols, uint16_t rows) {
  if (ghostty_terminal_resize(vt->terminal, cols, rows, vt->size.cell_width, vt->size.cell_height) != GHOSTTY_SUCCESS) return false;
  vt->size.columns = cols;
  vt->size.rows = rows;
  return true;
}

// The colours and cell size the client draws with. `rgb` holds the foreground, the background and the 16 named
// colours, 3 bytes each. The rest of the 256 colours stay Ghostty's. A colour a program set stays until it resets it.
void comet_vt_set_host(CometVt *vt, const uint8_t *rgb, uint32_t cell_width, uint32_t cell_height, bool dark) {
  GhosttyColorRgb foreground = {rgb[0], rgb[1], rgb[2]}, background = {rgb[3], rgb[4], rgb[5]};
  GhosttyColorRgb palette[PALETTE];
  if (ghostty_terminal_get(vt->terminal, GHOSTTY_TERMINAL_DATA_COLOR_PALETTE_DEFAULT, palette) != GHOSTTY_SUCCESS) return;
  for (int i = 0; i < NAMED; i++) palette[i] = (GhosttyColorRgb){rgb[6 + 3 * i], rgb[7 + 3 * i], rgb[8 + 3 * i]};
  ghostty_terminal_set(vt->terminal, GHOSTTY_TERMINAL_OPT_COLOR_FOREGROUND, &foreground);
  ghostty_terminal_set(vt->terminal, GHOSTTY_TERMINAL_OPT_COLOR_BACKGROUND, &background);
  ghostty_terminal_set(vt->terminal, GHOSTTY_TERMINAL_OPT_COLOR_CURSOR, &foreground);
  ghostty_terminal_set(vt->terminal, GHOSTTY_TERMINAL_OPT_COLOR_PALETTE, palette);
  vt->dark = dark;
  vt->hosted = true;
  // A resize ends a hold, so only a new cell size resizes.
  if (cell_width == vt->size.cell_width && cell_height == vt->size.cell_height) return;
  vt->size.cell_width = cell_width;
  vt->size.cell_height = cell_height;
  ghostty_terminal_resize(vt->terminal, vt->size.columns, vt->size.rows, cell_width, cell_height);
}
