#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>
#include "comet-webview.h"

@class CometPage;

@interface CometWebContent : WKWebView
@property(nonatomic, weak) CometPage *page;
@end

@interface CometPage : NSObject <WKNavigationDelegate, WKUIDelegate>
@property(nonatomic, strong) CometWebContent *view;
@property(nonatomic) void *ctx;
@property(nonatomic) CometWebViewCallback callback;
@end

@implementation CometPage

- (void)tell:(CometWebViewEvent)event text:(NSString *)text flag:(BOOL)flag {
  if (self.callback) self.callback(self.ctx, event, text.UTF8String, flag);
}

- (BOOL)showsFile:(NSURL *)url {
  NSString *shown = self.view.URL.URLByResolvingSymlinksInPath.path;
  return shown && [url.URLByResolvingSymlinksInPath.path isEqualToString:shown];
}

// A tab of the pane shows one file, so a link opens beside it.
- (void)open:(NSURL *)url {
  if (url.fileURL) {
    [self tell:COMET_WEBVIEW_OPEN_FILE text:url.path flag:NO];
  } else if ([@[ @"http", @"https", @"mailto" ] containsObject:url.scheme.lowercaseString ?: @""]) {
    [self tell:COMET_WEBVIEW_OPEN_URL text:url.absoluteString flag:NO];
  }
}

- (void)webView:(WKWebView *)view decidePolicyForNavigationAction:(WKNavigationAction *)action decisionHandler:(void (^)(WKNavigationActionPolicy))decide {
  NSURL *url = action.request.URL;
  WKFrameInfo *target = action.targetFrame;
  BOOL link = action.navigationType == WKNavigationTypeLinkActivated;
  // A new window has no target, and `createWebViewWithConfiguration` answers it. A frame in the page loads as in a
  // browser. The page itself goes to another file only by a redirect, never to the web.
  if (!target || !target.mainFrame || (url.fileURL && (!link || [self showsFile:url]))) return decide(WKNavigationActionPolicyAllow);
  decide(WKNavigationActionPolicyCancel);
  if (link) [self open:url];
}

- (WKWebView *)webView:(WKWebView *)view createWebViewWithConfiguration:(WKWebViewConfiguration *)config forNavigationAction:(WKNavigationAction *)action windowFeatures:(WKWindowFeatures *)features {
  [self open:action.request.URL];
  return nil;
}

@end

@implementation CometWebContent

// The page has the keyboard, so Rune never hears these keys.
- (BOOL)performKeyEquivalent:(NSEvent *)event {
  NSEventModifierFlags mods = event.modifierFlags & (NSEventModifierFlagCommand | NSEventModifierFlagControl | NSEventModifierFlagOption | NSEventModifierFlagShift);
  NSString *key = event.charactersIgnoringModifiers.lowercaseString;
  BOOL shift = (mods & NSEventModifierFlagShift) != 0;
  if ((mods & ~NSEventModifierFlagShift) == NSEventModifierFlagCommand) {
    if ([key isEqualToString:@"f"] && !shift) {
      [self.page tell:COMET_WEBVIEW_FIND_OPEN text:nil flag:NO];
      return YES;
    }
    if ([key isEqualToString:@"g"]) {
      [self.page tell:COMET_WEBVIEW_FIND_STEP text:nil flag:!shift];
      return YES;
    }
  }
  return [super performKeyEquivalent:event];
}

@end

static CometPage *page_of(CometWebView *web) { return (__bridge CometPage *)web; }

CometWebView *comet_webview_new(void *parent, void *ctx, CometWebViewCallback callback) {
  NSView *container = (__bridge NSView *)parent;
  WKWebViewConfiguration *config = [WKWebViewConfiguration new];
  config.websiteDataStore = WKWebsiteDataStore.nonPersistentDataStore;
  CometPage *page = [CometPage new];
  page.ctx = ctx;
  page.callback = callback;
  page.view = [[CometWebContent alloc] initWithFrame:container.bounds configuration:config];
  page.view.page = page;
  page.view.navigationDelegate = page;
  page.view.UIDelegate = page;
  page.view.allowsMagnification = YES;
  [container addSubview:page.view];
  return (CometWebView *)CFBridgingRetain(page);
}

void comet_webview_free(CometWebView *web) {
  CometPage *page = CFBridgingRelease(web);
  // WebKit can still answer a search or ask about a navigation after this.
  page.callback = NULL;
  page.ctx = NULL;
  page.view.navigationDelegate = nil;
  page.view.UIDelegate = nil;
  [page.view stopLoading];
  [page.view removeFromSuperview];
}

void comet_webview_load_file(CometWebView *web, const char *path, const char *folder) {
  [page_of(web).view loadFileURL:[NSURL fileURLWithPath:@(path) isDirectory:NO] allowingReadAccessToURL:[NSURL fileURLWithPath:@(folder) isDirectory:YES]];
}

void comet_webview_reload(CometWebView *web) { [page_of(web).view reload]; }

void comet_webview_find(CometWebView *web, const char *words, CometWebViewFind from) {
  CometPage *page = page_of(web);
  NSString *text = @(words);
  WKFindConfiguration *config = [WKFindConfiguration new];
  config.backwards = from == COMET_WEBVIEW_FIND_PREVIOUS;
  void (^find)(void) = ^{
    [page.view findString:text withConfiguration:config completionHandler:^(WKFindResult *result) {
      [page tell:COMET_WEBVIEW_FOUND text:text flag:result.matchFound];
    }];
  };
  if (from != COMET_WEBVIEW_FIND_FROM_CURRENT) return find();
  // WebKit searches on from the end of the selection, so a longer word would skip the match it extends.
  [page.view evaluateJavaScript:@"getSelection().collapseToStart()" completionHandler:^(__unused id value, __unused NSError *error) { find(); }];
}
