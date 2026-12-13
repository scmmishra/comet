// Sets up a libghostty-vt terminal the way Comet runs one, and answers what a program asks it. The core and the app
// both build on this file, so their terminals keep the same history and give the same answers. The core reaches it
// through bun:ffi, which cannot pass a struct or take a callback safely, so every call here takes and returns plain
// values, and the answers wait in a buffer until the caller takes them.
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

typedef struct CometVt {
  GhosttyTerminal terminal;
  uint8_t *answers;
  size_t answered;
  size_t room;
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

CometVt *comet_vt_new(uint16_t cols, uint16_t rows) {
  CometVt *vt = calloc(1, sizeof(CometVt));
  if (!vt) return NULL;
  if (ghostty_terminal_new(NULL, &vt->terminal, cols, rows) != GHOSTTY_SUCCESS) {
    free(vt);
    return NULL;
  }
  vt->size = (GhosttySizeReportSize){.rows = rows, .columns = cols};
  GhosttyTerminal t = vt->terminal;
  ghostty_terminal_set(t, GHOSTTY_TERMINAL_OPT_USERDATA, vt);
  ghostty_terminal_set(t, GHOSTTY_TERMINAL_OPT_WRITE_PTY, (const void *)on_write_pty);
  ghostty_terminal_set(t, GHOSTTY_TERMINAL_OPT_SIZE, (const void *)on_size);
  ghostty_terminal_set(t, GHOSTTY_TERMINAL_OPT_COLOR_SCHEME, (const void *)on_color_scheme);
  ghostty_terminal_set(t, GHOSTTY_TERMINAL_OPT_DEVICE_ATTRIBUTES, (const void *)on_device_attributes);
  ghostty_terminal_set(t, GHOSTTY_TERMINAL_OPT_TITLE_CHANGED, (const void *)on_title_changed);
  ghostty_terminal_set(t, GHOSTTY_TERMINAL_OPT_RENDER_HOLD, (const void *)on_render_hold);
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

// Clears the screen and its history, all but the line the cursor is on, which moves to the top. A program in the
// middle of a sequence goes on with it after the clear. A clear inside a UTF-8 character shows it as U+FFFD.
void comet_vt_clear(CometVt *vt) {
  GhosttyTerminal t = vt->terminal;
  size_t pending = 0;
  ghostty_terminal_continuation_buf(t, NULL, 0, &pending);
  uint8_t *rest = pending ? malloc(pending) : NULL;
  if (rest && ghostty_terminal_continuation_buf(t, rest, pending, &pending) != GHOSTTY_SUCCESS) pending = 0;
  uint16_t y = 0;
  ghostty_terminal_get(t, GHOSTTY_TERMINAL_DATA_CURSOR_Y, &y);
  uint32_t top = y;
  while (top > 0 && wraps(t, top - 1)) top--;
  char clear[48];
  // CAN ends an unfinished sequence. Then the rows above the line scroll away, the cursor follows its line, and the
  // history goes.
  int len = top ? snprintf(clear, sizeof clear, "\x18\x1b[%uS\x1b[%uA\x1b[3J", top, top) : snprintf(clear, sizeof clear, "\x18\x1b[3J");
  ghostty_terminal_vt_write(t, (const uint8_t *)clear, (size_t)len);
  ghostty_terminal_set(t, GHOSTTY_TERMINAL_OPT_SELECTION, NULL);
  if (rest && pending) ghostty_terminal_vt_write(t, rest, pending);
  free(rest);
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
