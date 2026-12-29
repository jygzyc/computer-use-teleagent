#import <Cocoa/Cocoa.h>

// Minimal process container so macOS attributes Accessibility to cut.app, not Magpie.
int main(void) {
  @autoreleasepool {
    NSApplication *app = NSApplication.sharedApplication;
    NSString *root = [NSHomeDirectory() stringByAppendingPathComponent:@"Library/Application Support/cut/runtime"];
    NSTask *gateway = [NSTask new];
    gateway.currentDirectoryURL = [NSURL fileURLWithPath:root];
    gateway.executableURL = [gateway.currentDirectoryURL URLByAppendingPathComponent:@"node"];
    gateway.arguments = @[@"server.mjs"];
    gateway.terminationHandler = ^(NSTask *task) {
      dispatch_async(dispatch_get_main_queue(), ^{ [NSApp terminate:nil]; });
    };
    NSError *error = nil;
    if (![gateway launchAndReturnError:&error]) {
      [[NSAlert alertWithError:error] runModal];
      return 1;
    }
    NSStatusItem *item = [NSStatusBar.systemStatusBar statusItemWithLength:NSVariableStatusItemLength];
    item.button.title = @"cut";
    item.menu = [NSMenu new];
    [item.menu addItemWithTitle:@"Quit cut" action:@selector(terminate:) keyEquivalent:@"q"];
    [NSNotificationCenter.defaultCenter addObserverForName:NSApplicationWillTerminateNotification
      object:app queue:nil usingBlock:^(NSNotification *note) {
        if (gateway.running) [gateway terminate];
      }];
    [app run];
  }
  return 0;
}
