#pragma once
#include <stdbool.h>

typedef struct CometWebView CometWebView;

typedef enum {
  COMET_WEBVIEW_OPEN_FILE,
  COMET_WEBVIEW_OPEN_URL,
  COMET_WEBVIEW_FOUND,
  COMET_WEBVIEW_FIND_OPEN,
  COMET_WEBVIEW_FIND_STEP,
} CometWebViewEvent;

typedef enum {
  COMET_WEBVIEW_FIND_FROM_CURRENT,
  COMET_WEBVIEW_FIND_NEXT,
  COMET_WEBVIEW_FIND_PREVIOUS,
} CometWebViewFind;

// `text` is a path or an address. `flag` is whether a search found its words, or whether a step goes forward.
typedef void (*CometWebViewCallback)(void *ctx, CometWebViewEvent event, const char *text, bool flag);

// Main thread only. `parent` is an NSView. No callback comes after the free.
CometWebView *comet_webview_new(void *parent, void *ctx, CometWebViewCallback callback);
void comet_webview_free(CometWebView *web);
void comet_webview_load_file(CometWebView *web, const char *path, const char *folder);
void comet_webview_reload(CometWebView *web);
void comet_webview_find(CometWebView *web, const char *words, CometWebViewFind from);
