// The app's only native module (docs/electron-app.md §7.4, fallback (a)): the cooperative activation calls 0.4 made
// from Approval.swift and Host.swift, and the display-sleep notification 0.4 observed there, none of which Electron
// exposes. Node-API (ABI-stable), loaded by src/app/main/activation.ts from the main process by absolute path.
//
//   yieldActivation(bundleId: string): boolean
//       -[NSApplication yieldActivationToApplicationWithBundleIdentifier:] (macOS 14+), so the helper's panel can take
//       keyboard focus. false when the selector does not exist, NSApp is not running or this is not the main thread.
//   activate(): boolean
//       -[NSApplication activate] (macOS 14+), else activateIgnoringOtherApps:YES (0.4's behaviour on macOS 13).
//   otherInstancesRunning(): boolean | null
//       Whether another process from this installed bundle must quit before Squirrel.Mac can replace it.
//   onScreensSleep(callback: () => void): boolean
//       Calls `callback` (no arguments, through the event loop: a thread-safe function that never keeps it alive) on
//       each NSWorkspaceScreensDidSleepNotification. Once per process: false for a second call or off the main thread.
//       The observer goes with the environment (a cleanup hook).
//
// They run synchronously on the calling thread and only when it is the main thread (Electron's main process JS
// runs there). They never create NSApp: in a plain `node` yieldActivation and activate return false.
#import <AppKit/AppKit.h>
#include <node_api.h>

#define MAX_BUNDLE_ID 255

// Main thread only: set and cleared there, and the observer's block runs on the main queue.
static id sleepObserver = nil;
static napi_threadsafe_function sleepCallback = NULL;

static napi_value boolean(napi_env env, bool b) {
  napi_value v = NULL;
  napi_get_boolean(env, b, &v);
  return v;
}

static NSApplication *runningApp(void) {
  if (![NSThread isMainThread]) return nil;
  return NSApp;   // nil until something created the shared application; never created here
}

static napi_value YieldActivation(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {NULL};
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc != 1) {
    napi_throw_type_error(env, NULL, "yieldActivation(bundleId) takes one string");
    return NULL;
  }
  napi_valuetype type;
  if (napi_typeof(env, argv[0], &type) != napi_ok || type != napi_string) {
    napi_throw_type_error(env, NULL, "bundleId must be a string");
    return NULL;
  }
  char buf[MAX_BUNDLE_ID + 1];
  size_t len = 0;
  if (napi_get_value_string_utf8(env, argv[0], NULL, 0, &len) != napi_ok || len == 0 || len > MAX_BUNDLE_ID) {
    napi_throw_range_error(env, NULL, "bundleId must be 1 to 255 bytes");
    return NULL;
  }
  if (napi_get_value_string_utf8(env, argv[0], buf, sizeof buf, &len) != napi_ok) return boolean(env, false);
  NSString *bundleId = [[NSString alloc] initWithBytes:buf length:len encoding:NSUTF8StringEncoding];
  NSApplication *app = runningApp();
  if (bundleId == nil || app == nil) return boolean(env, false);
  if (@available(macOS 14.0, *)) {
    if ([app respondsToSelector:@selector(yieldActivationToApplicationWithBundleIdentifier:)]) {
      [app yieldActivationToApplicationWithBundleIdentifier:bundleId];
      return boolean(env, true);
    }
  }
  return boolean(env, false);
}

static napi_value Activate(napi_env env, napi_callback_info info) {
  (void)info;
  NSApplication *app = runningApp();
  if (app == nil) return boolean(env, false);
  if (@available(macOS 14.0, *)) {
    [app activate];
  } else {
    [app activateIgnoringOtherApps:YES];
  }
  return boolean(env, true);
}

static napi_value OtherInstancesRunning(napi_env env, napi_callback_info info) {
  (void)info;
  napi_value unknown = NULL;
  napi_get_null(env, &unknown);
  if (runningApp() == nil) return unknown;
  NSRunningApplication *current = NSRunningApplication.currentApplication;
  NSURL *bundleURL = current.bundleURL.URLByStandardizingPath;
  if (current.bundleIdentifier == nil || bundleURL == nil) return unknown;

  // Match ShipIt's SQRLTerminationListener. This also counts standalone Locket approval panels.
  NSArray<NSRunningApplication *> *apps = [NSRunningApplication runningApplicationsWithBundleIdentifier:current.bundleIdentifier];
  BOOL foundSelf = NO;
  for (NSRunningApplication *app in apps) {
    if (app.terminated || ![app.bundleURL.URLByStandardizingPath isEqual:bundleURL]) continue;
    if (app.processIdentifier != current.processIdentifier) return boolean(env, true);
    foundSelf = YES;
  }
  return foundSelf ? boolean(env, false) : unknown;
}

static void CallSleep(napi_env env, napi_value callback, void *context, void *data) {
  (void)context;
  (void)data;
  if (env == NULL || callback == NULL) return;
  napi_value undefined = NULL;
  if (napi_get_undefined(env, &undefined) != napi_ok) return;
  napi_call_function(env, undefined, callback, 0, NULL, NULL);
}

// The environment is going away: stop observing. Node finalizes the thread-safe function itself.
static void StopSleepWatch(void *arg) {
  (void)arg;
  if (sleepObserver != nil) [[[NSWorkspace sharedWorkspace] notificationCenter] removeObserver:sleepObserver];
  sleepObserver = nil;
  sleepCallback = NULL;
}

static napi_value OnScreensSleep(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {NULL};
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc != 1) {
    napi_throw_type_error(env, NULL, "onScreensSleep(callback) takes one function");
    return NULL;
  }
  napi_valuetype type;
  if (napi_typeof(env, argv[0], &type) != napi_ok || type != napi_function) {
    napi_throw_type_error(env, NULL, "callback must be a function");
    return NULL;
  }
  if (![NSThread isMainThread] || sleepObserver != nil) return boolean(env, false);
  napi_value name = NULL;
  napi_threadsafe_function tsfn = NULL;
  if (napi_create_string_utf8(env, "screensDidSleep", NAPI_AUTO_LENGTH, &name) != napi_ok
      || napi_create_threadsafe_function(env, argv[0], NULL, name, 0, 1, NULL, NULL, NULL, CallSleep, &tsfn) != napi_ok) {
    return boolean(env, false);
  }
  if (napi_unref_threadsafe_function(env, tsfn) != napi_ok || napi_add_env_cleanup_hook(env, StopSleepWatch, NULL) != napi_ok) {
    napi_release_threadsafe_function(tsfn, napi_tsfn_abort);
    return boolean(env, false);
  }
  sleepCallback = tsfn;
  sleepObserver = [[[NSWorkspace sharedWorkspace] notificationCenter]
      addObserverForName:NSWorkspaceScreensDidSleepNotification object:nil queue:[NSOperationQueue mainQueue]
              usingBlock:^(NSNotification *note) {
                (void)note;
                if (sleepCallback != NULL) napi_call_threadsafe_function(sleepCallback, NULL, napi_tsfn_nonblocking);
              }];
  return boolean(env, true);
}

NAPI_MODULE_INIT(/* napi_env env, napi_value exports */) {
  napi_property_descriptor props[] = {
    {"yieldActivation", NULL, YieldActivation, NULL, NULL, NULL, napi_enumerable, NULL},
    {"activate", NULL, Activate, NULL, NULL, NULL, napi_enumerable, NULL},
    {"otherInstancesRunning", NULL, OtherInstancesRunning, NULL, NULL, NULL, napi_enumerable, NULL},
    {"onScreensSleep", NULL, OnScreensSleep, NULL, NULL, NULL, napi_enumerable, NULL},
  };
  if (napi_define_properties(env, exports, sizeof props / sizeof props[0], props) != napi_ok) return NULL;
  return exports;
}
