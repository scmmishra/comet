#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>
#include "comet-webview.h"

@class CometPage;

@interface CometWebContent : WKWebView
@property(nonatomic, weak) CometPage *page;
@end

@interface CometPage : NSObject <WKNavigationDelegate, WKUIDelegate>
@property(nonatomic, strong) CometWebContent *view;
@property(nonatomic) BOOL browser;
@property(nonatomic) void *ctx;
@property(nonatomic) CometWebViewCallback callback;
@end

@implementation CometPage

- (void)tell:(CometWebViewEvent)event text:(NSString *)text value:(int)value {
  if (self.callback) self.callback(self.ctx, event, text.UTF8String, value);
}

- (BOOL)showsFile:(NSURL *)url {
  NSString *shown = self.view.URL.URLByResolvingSymlinksInPath.path;
  return shown && [url.URLByResolvingSymlinksInPath.path isEqualToString:shown];
}

// A tab of the pane shows one file, so a link opens beside it.
- (void)open:(NSURL *)url {
  if (url.fileURL) {
    [self tell:COMET_WEBVIEW_OPEN_FILE text:url.path value:0];
  } else if ([@[ @"http", @"https", @"mailto" ] containsObject:url.scheme.lowercaseString ?: @""]) {
    [self tell:COMET_WEBVIEW_OPEN_URL text:url.absoluteString value:0];
  }
}

// A page can send its view anywhere without a press, so no other scheme gets through: `comet:` would open a folder or
// install a plugin, and `file:` would read the disk.
- (BOOL)browses:(NSURL *)url inFrame:(BOOL)frame {
  NSString *scheme = url.scheme.lowercaseString ?: @"";
  if ([@[ @"http", @"https" ] containsObject:scheme] || [url.absoluteString isEqualToString:@"about:blank"]) return YES;
  return frame && [@[ @"about", @"blob", @"data" ] containsObject:scheme];
}

- (void)webView:(WKWebView *)view decidePolicyForNavigationAction:(WKNavigationAction *)action decisionHandler:(void (^)(WKNavigationActionPolicy))decide {
  NSURL *url = action.request.URL;
  WKFrameInfo *target = action.targetFrame;
  BOOL link = action.navigationType == WKNavigationTypeLinkActivated;
  if (self.browser) {
    decide([self browses:url inFrame:target && !target.mainFrame] ? WKNavigationActionPolicyAllow : WKNavigationActionPolicyCancel);
    if (link && [url.scheme.lowercaseString isEqualToString:@"mailto"]) [self open:url];
    return;
  }
  // A new window has no target, and `createWebViewWithConfiguration` answers it. A frame in the page loads as in a
  // browser. The page itself goes to another file only by a redirect, never to the web.
  if (!target || !target.mainFrame || (url.fileURL && (!link || [self showsFile:url]))) return decide(WKNavigationActionPolicyAllow);
  decide(WKNavigationActionPolicyCancel);
  if (link) [self open:url];
}

- (WKWebView *)webView:(WKWebView *)view createWebViewWithConfiguration:(WKWebViewConfiguration *)config forNavigationAction:(WKNavigationAction *)action windowFeatures:(WKWindowFeatures *)features {
  if (!self.browser) {
    [self open:action.request.URL];
  } else if ([self browses:action.request.URL inFrame:NO]) {
    [view loadRequest:action.request];
  }
  return nil;
}

- (void)webView:(WKWebView *)view didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
  // Another load or the policy above stopped this one.
  BOOL replaced = [error.domain isEqualToString:NSURLErrorDomain] && error.code == NSURLErrorCancelled;
  BOOL refused = [error.domain isEqualToString:@"WebKitErrorDomain"] && error.code == 102;
  if (replaced || refused) return;
  // The view has gone back to the address before this one.
  NSURL *address = error.userInfo[NSURLErrorFailingURLErrorKey];
  if (address) [self tell:COMET_WEBVIEW_ADDRESS text:address.absoluteString value:0];
  [self tell:COMET_WEBVIEW_FAILED text:error.localizedDescription value:0];
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)view {
  [self tell:COMET_WEBVIEW_FAILED text:@"The page stopped working." value:0];
}

- (void)observeValueForKeyPath:(NSString *)path ofObject:(id)object change:(NSDictionary *)change context:(void *)context {
  WKWebView *view = self.view;
  if ([path isEqualToString:@"URL"]) {
    if (view.URL) [self tell:COMET_WEBVIEW_ADDRESS text:view.URL.absoluteString value:0];
  } else if ([path isEqualToString:@"title"]) {
    [self tell:COMET_WEBVIEW_TITLE text:view.title value:0];
  } else {
    int state = (view.canGoBack ? COMET_WEBVIEW_CAN_GO_BACK : 0) | (view.canGoForward ? COMET_WEBVIEW_CAN_GO_FORWARD : 0) | (view.loading ? COMET_WEBVIEW_LOADING : 0);
    [self tell:COMET_WEBVIEW_STATE text:nil value:state];
  }
}

@end

@implementation CometWebContent

// The page has the keyboard, so Rune never hears these keys.
- (BOOL)performKeyEquivalent:(NSEvent *)event {
  NSEventModifierFlags mods = event.modifierFlags & (NSEventModifierFlagCommand | NSEventModifierFlagControl | NSEventModifierFlagOption | NSEventModifierFlagShift);
  NSString *key = event.charactersIgnoringModifiers.lowercaseString;
  BOOL shift = (mods & NSEventModifierFlagShift) != 0;
  NSArray *keys = shift ? @[ @"g" ] : @[ @"f", @"g", @"l", @"r", @"[", @"]" ];
  if ((mods & ~NSEventModifierFlagShift) == NSEventModifierFlagCommand && [keys containsObject:key]) {
    [self.page tell:COMET_WEBVIEW_KEY text:key value:shift];
    return YES;
  }
  return [super performKeyEquivalent:event];
}

@end

static CometPage *page_of(CometWebView *web) { return (__bridge CometPage *)web; }

static NSArray<NSString *> *observed(void) { return @[ @"URL", @"title", @"canGoBack", @"canGoForward", @"loading" ]; }

CometWebView *comet_webview_new(void *parent, bool browser, void *ctx, CometWebViewCallback callback) {
  NSView *container = (__bridge NSView *)parent;
  WKWebViewConfiguration *config = [WKWebViewConfiguration new];
  if (!browser) config.websiteDataStore = WKWebsiteDataStore.nonPersistentDataStore;
  CometPage *page = [CometPage new];
  page.browser = browser;
  page.ctx = ctx;
  page.callback = callback;
  page.view = [[CometWebContent alloc] initWithFrame:container.bounds configuration:config];
  page.view.page = page;
  page.view.navigationDelegate = page;
  page.view.UIDelegate = page;
  page.view.allowsMagnification = YES;
  if (browser) for (NSString *path in observed()) [page.view addObserver:page forKeyPath:path options:0 context:NULL];
  [container addSubview:page.view];
  return (CometWebView *)CFBridgingRetain(page);
}

void comet_webview_free(CometWebView *web) {
  CometPage *page = CFBridgingRelease(web);
  // WebKit can still answer a search or ask about a navigation after this.
  page.callback = NULL;
  page.ctx = NULL;
  if (page.browser) for (NSString *path in observed()) [page.view removeObserver:page forKeyPath:path];
  page.view.navigationDelegate = nil;
  page.view.UIDelegate = nil;
  [page.view stopLoading];
  [page.view removeFromSuperview];
}

void comet_webview_load_file(CometWebView *web, const char *path, const char *folder) {
  [page_of(web).view loadFileURL:[NSURL fileURLWithPath:@(path) isDirectory:NO] allowingReadAccessToURL:[NSURL fileURLWithPath:@(folder) isDirectory:YES]];
}

void comet_webview_load_address(CometWebView *web, const char *address) {
  NSURL *url = [NSURL URLWithString:@(address)];
  if (url) {
    [page_of(web).view loadRequest:[NSURLRequest requestWithURL:url]];
  } else {
    [page_of(web) tell:COMET_WEBVIEW_FAILED text:@"This is not an address." value:0];
  }
}

void comet_webview_go(CometWebView *web, bool forward) {
  WKWebView *view = page_of(web).view;
  if (forward) {
    [view goForward];
  } else {
    [view goBack];
  }
}

void comet_webview_stop(CometWebView *web) { [page_of(web).view stopLoading]; }

void comet_webview_reload(CometWebView *web) { [page_of(web).view reload]; }

void comet_webview_find(CometWebView *web, const char *words, CometWebViewFind from) {
  CometPage *page = page_of(web);
  NSString *text = @(words);
  WKFindConfiguration *config = [WKFindConfiguration new];
  config.backwards = from == COMET_WEBVIEW_FIND_PREVIOUS;
  void (^find)(void) = ^{
    [page.view findString:text withConfiguration:config completionHandler:^(WKFindResult *result) {
      [page tell:COMET_WEBVIEW_FOUND text:text value:result.matchFound];
    }];
  };
  if (from != COMET_WEBVIEW_FIND_FROM_CURRENT) return find();
  // WebKit searches on from the end of the selection, so a longer word would skip the match it extends.
  [page.view evaluateJavaScript:@"getSelection().collapseToStart()" completionHandler:^(__unused id value, __unused NSError *error) { find(); }];
}
