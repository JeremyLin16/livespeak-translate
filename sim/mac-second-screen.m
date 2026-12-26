// 真机测试用：在 Mac 上造一个虚拟的第二屏幕（1920×1080），这个程序开着它就在，关掉就像拔掉了线。
// 用的是 macOS 里没有公开说明的 CGVirtualDisplay，只给 sim/launchers-e2e.js 测试用，正常使用时不会运行。
//   clang -fobjc-arc -framework Foundation -framework CoreGraphics sim/mac-second-screen.m -o /tmp/second-screen
#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>

@interface CGVirtualDisplayMode : NSObject
- (instancetype)initWithWidth:(unsigned int)width height:(unsigned int)height refreshRate:(double)rate;
@end
@interface CGVirtualDisplaySettings : NSObject
@property(retain, nonatomic) NSArray<CGVirtualDisplayMode *> *modes;
@property(nonatomic) unsigned int hiDPI;
@end
@interface CGVirtualDisplayDescriptor : NSObject
@property(retain, nonatomic) dispatch_queue_t queue;
@property(copy, nonatomic) NSString *name;
@property(nonatomic) unsigned int maxPixelsWide;
@property(nonatomic) unsigned int maxPixelsHigh;
@property(nonatomic) CGSize sizeInMillimeters;
@property(nonatomic) unsigned int vendorID;
@property(nonatomic) unsigned int productID;
@property(nonatomic) unsigned int serialNum;
@end
@interface CGVirtualDisplay : NSObject
@property(readonly, nonatomic) unsigned int displayID;
- (instancetype)initWithDescriptor:(CGVirtualDisplayDescriptor *)descriptor;
- (BOOL)applySettings:(CGVirtualDisplaySettings *)settings;
@end

int main(void) {
  @autoreleasepool {
    CGVirtualDisplayDescriptor *d = [[NSClassFromString(@"CGVirtualDisplayDescriptor") alloc] init];
    d.queue = dispatch_get_main_queue();
    d.name = @"Second screen";
    d.maxPixelsWide = 1920;
    d.maxPixelsHigh = 1080;
    d.sizeInMillimeters = CGSizeMake(600, 340);
    d.vendorID = 0x3456;
    d.productID = 0x1234;
    d.serialNum = 1;
    CGVirtualDisplay *v = [[NSClassFromString(@"CGVirtualDisplay") alloc] initWithDescriptor:d];
    CGVirtualDisplaySettings *s = [[NSClassFromString(@"CGVirtualDisplaySettings") alloc] init];
    s.hiDPI = 0;
    s.modes = @[ [[NSClassFromString(@"CGVirtualDisplayMode") alloc] initWithWidth:1920 height:1080 refreshRate:60] ];
    if (!v || !s || ![v applySettings:s]) {
      puts("no virtual display on this machine");
      return 1;
    }
    printf("display %u\n", v.displayID);
    fflush(stdout);
    dispatch_main();
  }
}
