#pragma once
#include <stdbool.h>

typedef struct CometWebView CometWebView;

typedef enum {
  COMET_WEBVIEW_OPEN_FILE,
  COMET_WEBVIEW_OPEN_URL,
  COMET_WEBVIEW_FOUND,
  COMET_WEBVIEW_KEY,
  COMET_WEBVIEW_ADDRESS,
  COMET_WEBVIEW_TITLE,
  COMET_WEBVIEW_STATE,
  COMET_WEBVIEW_FAILED,
  COMET_WEBVIEW_TYPED,
} CometWebViewEvent;

typedef enum {
  COMET_WEBVIEW_FIND_FROM_CURRENT,
  COMET_WEBVIEW_FIND_NEXT,
  COMET_WEBVIEW_FIND_PREVIOUS,
} CometWebViewFind;

enum {
  COMET_WEBVIEW_CAN_GO_BACK = 1,
  COMET_WEBVIEW_CAN_GO_FORWARD = 2,
  COMET_WEBVIEW_LOADING = 4,
};

// `value` is whether a search found the words in `text`, whether Shift was held with the ⌘ key in `text`, or the flags
// of a state.
typedef void (*CometWebViewCallback)(void *ctx, CometWebViewEvent event, const char *text, int value);

// Main thread only. `parent` is an NSView. No callback comes after the free. A browser keeps its cookies and goes where
// its links lead. Otherwise the view shows one file, keeps nothing, and tells of each link that leaves it.
CometWebView *comet_webview_new(void *parent, bool browser, void *ctx, CometWebViewCallback callback);
void comet_webview_free(CometWebView *web);
void comet_webview_set_active(CometWebView *web, bool active, bool restore_focus);
void comet_webview_load_file(CometWebView *web, const char *path, const char *folder);
void comet_webview_load_address(CometWebView *web, const char *address);
void comet_webview_go(CometWebView *web, bool forward);
void comet_webview_stop(CometWebView *web);
void comet_webview_reload(CometWebView *web);
void comet_webview_find(CometWebView *web, const char *words, CometWebViewFind from);
