// Sets up a libghostty-vt terminal the way Comet runs one, and answers what a program asks it. The core and the app
// both build on this file, so their terminals keep the same history and give the same answers. The core reaches it
// through bun:ffi, which cannot pass a struct or take a callback safely, so every call here takes and returns plain
// values, and the answers wait in a buffer until the caller takes them.
#include <ghostty/vt.h>
#include <stdlib.h>
#include <string.h>

// Ghostty frees whole pages of history, so this is about 8,000 lines of 120 columns. A cap on lines would make it
// clear a page each time the oldest line goes, which slows plain output down several times.
#define SCROLLBACK_BYTES (8u << 20)
#define PALETTE 256
#define NAMED 16

typedef struct CometVt {
  GhosttyTerminal terminal;
  uint8_t *answers;
  size_t answered;
  size_t room;
  GhosttySizeReportSize size;
  bool dark;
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

static bool on_size(GhosttyTerminal terminal, void *userdata, GhosttySizeReportSize *out) {
  (void)terminal;
  *out = ((CometVt *)userdata)->size;
  return true;
}

static bool on_color_scheme(GhosttyTerminal terminal, void *userdata, GhosttyColorScheme *out) {
  (void)terminal;
  *out = ((CometVt *)userdata)->dark ? GHOSTTY_COLOR_SCHEME_DARK : GHOSTTY_COLOR_SCHEME_LIGHT;
  return true;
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
  size_t scrollback = SCROLLBACK_BYTES;
  ghostty_terminal_set(t, GHOSTTY_TERMINAL_OPT_SCROLLBACK_MAX_BYTES, &scrollback);
  // A steady bar until the program asks for another cursor.
  GhosttyTerminalCursorStyle bar = GHOSTTY_TERMINAL_CURSOR_STYLE_BAR;
  bool blink = false;
  ghostty_terminal_set(t, GHOSTTY_TERMINAL_OPT_DEFAULT_CURSOR_STYLE, &bar);
  ghostty_terminal_set(t, GHOSTTY_TERMINAL_OPT_DEFAULT_CURSOR_BLINK, &blink);
  return vt;
}

void comet_vt_free(CometVt *vt) {
  if (!vt) return;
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
  vt->size.cell_width = cell_width;
  vt->size.cell_height = cell_height;
  ghostty_terminal_resize(vt->terminal, vt->size.columns, vt->size.rows, cell_width, cell_height);
}
