#import <Foundation/Foundation.h>
#import <UserNotifications/UserNotifications.h>

#include <node_api.h>

#include <stdio.h>

// Keep permission checks and delivery on the same macOS notification API.
// The system can reject legacy NSUserNotificationCenter clients for this bundle
// even after the process that opened UNUserNotificationCenter has exited.
@interface CogSeedNotificationDelegate : NSObject <UNUserNotificationCenterDelegate>
@property(nonatomic, assign) napi_threadsafe_function callback;
- (void)emit:(NSString*)event identifier:(NSString*)identifier;
@end

@implementation CogSeedNotificationDelegate
- (void)emit:(NSString*)event identifier:(NSString*)identifier {
  @synchronized (self) {
    if (!_callback) return;
    // Never put conversation ids, titles or bodies on the response channel.
    void* payload = (__bridge_retained void*)@[event, identifier];
    napi_status status = napi_call_threadsafe_function(_callback, payload, napi_tsfn_nonblocking);
    if (status != napi_ok) {
      CFRelease(payload);
      if (status == napi_closing) _callback = nullptr;
    }
  }
}

- (void)userNotificationCenter:(UNUserNotificationCenter*)center
    didReceiveNotificationResponse:(UNNotificationResponse*)response
    withCompletionHandler:(void (^)(void))completionHandler {
  BOOL clicked = [response.actionIdentifier isEqualToString:UNNotificationDefaultActionIdentifier];
  [self emit:clicked ? @"click" : @"dismiss" identifier:response.notification.request.identifier];
  completionHandler();
}

- (void)userNotificationCenter:(UNUserNotificationCenter*)center
    willPresentNotification:(UNNotification*)notification
    withCompletionHandler:(void (^)(UNNotificationPresentationOptions))completionHandler {
  // The task/contact features already suppress notifications for focused windows.
  completionHandler(UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList |
                    UNNotificationPresentationOptionSound);
}
@end

namespace {

void deliverEvent(napi_env env, napi_value callback, void*, void* data) {
  NSArray<NSString*>* event = (__bridge_transfer NSArray<NSString*>*)data;
  if (!env || !callback) return;
  napi_value args[2], receiver;
  napi_get_undefined(env, &receiver);
  for (int i = 0; i < 2; ++i) {
    if (napi_create_string_utf8(env, event[i].UTF8String, NAPI_AUTO_LENGTH, &args[i]) != napi_ok) return;
  }
  napi_call_function(env, receiver, callback, 2, args, nullptr);
}

void detachDelegate(void* data) {
  CogSeedNotificationDelegate* delegate = (__bridge_transfer CogSeedNotificationDelegate*)data;
  @synchronized (delegate) {
    if (delegate.callback) napi_release_threadsafe_function(delegate.callback, napi_tsfn_abort);
    delegate.callback = nullptr;
  }
}

napi_value startNotifications(napi_env env, napi_callback_info info) {
  napi_value callback, name, result;
  size_t argc = 1;
  napi_get_cb_info(env, info, &argc, &callback, nullptr, nullptr);
  napi_valuetype type;
  if (argc != 1 || napi_typeof(env, callback, &type) != napi_ok || type != napi_function) {
    napi_throw_type_error(env, nullptr, "notification handler required");
    return nullptr;
  }
  UNUserNotificationCenter* center = [UNUserNotificationCenter currentNotificationCenter];
  if (center.delegate) {
    napi_throw_error(env, nullptr, "notification delegate already registered");
    return nullptr;
  }
  napi_threadsafe_function events;
  napi_create_string_utf8(env, "notificationEvents", NAPI_AUTO_LENGTH, &name);
  if (napi_create_threadsafe_function(env, callback, nullptr, name, 0, 1, nullptr, nullptr,
                                      nullptr, deliverEvent, &events) != napi_ok) {
    napi_throw_error(env, nullptr, "notification event bridge unavailable");
    return nullptr;
  }
  CogSeedNotificationDelegate* delegate = [CogSeedNotificationDelegate new];
  delegate.callback = events;
  // UNUserNotificationCenter.delegate is weak. Own it until the JS env exits.
  void* retained = (__bridge_retained void*)delegate;
  if (napi_unref_threadsafe_function(env, events) != napi_ok ||
      napi_add_env_cleanup_hook(env, detachDelegate, retained) != napi_ok) {
    detachDelegate(retained);
    napi_throw_error(env, nullptr, "notification lifecycle unavailable");
    return nullptr;
  }
  center.delegate = delegate;
  napi_get_undefined(env, &result);
  return result;
}

NSString* readText(napi_env env, napi_value value) {
  size_t length = 0;
  if (napi_get_value_string_utf8(env, value, nullptr, 0, &length) != napi_ok) return nil;
  NSMutableData* buffer = [NSMutableData dataWithLength:length + 1];
  if (napi_get_value_string_utf8(env, value, (char*)buffer.mutableBytes, length + 1, &length) != napi_ok) return nil;
  return [[NSString alloc] initWithBytes:buffer.bytes length:length encoding:NSUTF8StringEncoding];
}

napi_value postNotification(napi_env env, napi_callback_info info) {
  napi_value args[3], result;
  size_t argc = 3;
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  NSString* identifier = argc == 3 ? readText(env, args[0]) : nil;
  NSString* title = argc == 3 ? readText(env, args[1]) : nil;
  NSString* body = argc == 3 ? readText(env, args[2]) : nil;
  UNUserNotificationCenter* center = [UNUserNotificationCenter currentNotificationCenter];
  CogSeedNotificationDelegate* delegate = (CogSeedNotificationDelegate*)center.delegate;
  if (!identifier.length || !title || !body || ![delegate isKindOfClass:[CogSeedNotificationDelegate class]]) {
    napi_throw_error(env, nullptr, "invalid notification or missing delegate");
    return nullptr;
  }
  UNMutableNotificationContent* content = [UNMutableNotificationContent new];
  content.title = title;
  content.body = body;
  content.sound = [UNNotificationSound defaultSound];
  UNNotificationRequest* request = [UNNotificationRequest requestWithIdentifier:identifier content:content trigger:nil];
  // Only a real, eligible send can trigger the initial OS consent dialog.
  [center requestAuthorizationWithOptions:UNAuthorizationOptionAlert | UNAuthorizationOptionSound | UNAuthorizationOptionBadge
    completionHandler:^(BOOL granted, NSError* error) {
      if (error || !granted) {
        [delegate emit:error ? @"failed" : @"denied" identifier:identifier];
        return;
      }
      [center addNotificationRequest:request withCompletionHandler:^(NSError* failure) {
        // Acceptance is not proof that the user saw a banner.
        if (failure) [delegate emit:@"failed" identifier:identifier];
      }];
    }];
  napi_get_undefined(env, &result);
  return result;
}

struct PermissionQuery {
  napi_deferred deferred;
  napi_async_work work;
  char state[24];
};

const char* permissionState(NSInteger authorizationStatus) {
  switch (authorizationStatus) {
    case 0: return "not_determined";
    case 1: return "denied";
    case 2: return "granted";
    // Provisional and ephemeral authorization can both deliver notifications.
    case 3:
    case 4: return "granted";
    default: return "unknown";
  }
}

void executePermissionQuery(napi_env, void* data) {
  PermissionQuery* query = static_cast<PermissionQuery*>(data);
  @autoreleasepool {
    NSBundle* bundle = [NSBundle mainBundle];
    if (bundle.bundleIdentifier.length == 0 || ![bundle.bundleURL.pathExtension isEqualToString:@"app"]) {
      snprintf(query->state, sizeof(query->state), "%s", "unknown");
      return;
    }
    @try {
      dispatch_semaphore_t completed = dispatch_semaphore_create(0);
      __block NSString* resolvedState = @"unknown";
      [[UNUserNotificationCenter currentNotificationCenter]
        getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings* settings) {
          resolvedState = [NSString stringWithUTF8String:
            permissionState(static_cast<NSInteger>(settings.authorizationStatus))];
          dispatch_semaphore_signal(completed);
        }];

      const dispatch_time_t deadline = dispatch_time(
        DISPATCH_TIME_NOW,
        static_cast<int64_t>(2) * NSEC_PER_SEC
      );
      if (dispatch_semaphore_wait(completed, deadline) == 0) {
        snprintf(query->state, sizeof(query->state), "%s", resolvedState.UTF8String);
      }
    } @catch (NSException*) {
      // If the framework rejects the current application context, keep the UI
      // non-authoritative instead of crashing the Electron main process.
      snprintf(query->state, sizeof(query->state), "%s", "unknown");
    }
  }
}

void completePermissionQuery(napi_env env, napi_status status, void* data) {
  PermissionQuery* query = static_cast<PermissionQuery*>(data);
  const char* result = status == napi_ok ? query->state : "unknown";
  napi_value value;
  napi_create_string_utf8(env, result, NAPI_AUTO_LENGTH, &value);
  napi_resolve_deferred(env, query->deferred, value);
  napi_delete_async_work(env, query->work);
  delete query;
}

napi_value getPermissionState(napi_env env, napi_callback_info) {
  PermissionQuery* query = new PermissionQuery{
    nullptr,
    nullptr,
    "unknown",
  };

  napi_value promise;
  if (napi_create_promise(env, &query->deferred, &promise) != napi_ok) {
    delete query;
    return nullptr;
  }

  napi_value resourceName;
  napi_create_string_utf8(
    env,
    "cogseed.notificationPermission",
    NAPI_AUTO_LENGTH,
    &resourceName
  );
  if (napi_create_async_work(
        env,
        nullptr,
        resourceName,
        executePermissionQuery,
        completePermissionQuery,
        query,
        &query->work
      ) != napi_ok || napi_queue_async_work(env, query->work) != napi_ok) {
    napi_value fallback;
    napi_create_string_utf8(env, "unknown", NAPI_AUTO_LENGTH, &fallback);
    napi_resolve_deferred(env, query->deferred, fallback);
    if (query->work) napi_delete_async_work(env, query->work);
    delete query;
  }

  return promise;
}

}  // namespace

NAPI_MODULE_INIT() {
  napi_property_descriptor properties[] = {
    { "startNotifications", nullptr, startNotifications, nullptr, nullptr, nullptr, napi_default, nullptr },
    { "postNotification", nullptr, postNotification, nullptr, nullptr, nullptr, napi_default, nullptr },
    {
      "getPermissionState",
      nullptr,
      getPermissionState,
      nullptr,
      nullptr,
      nullptr,
      napi_default,
      nullptr,
    },
  };
  napi_define_properties(
    env,
    exports,
    sizeof(properties) / sizeof(properties[0]),
    properties
  );
  return exports;
}
