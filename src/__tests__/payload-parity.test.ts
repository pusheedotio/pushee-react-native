/** Launch URL, silent pushes, Android large icon / grouping and the iOS badge (contract, "Push options in the payload"). */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { loadContractExamples } from './contract/parser';
import { rig } from './harness';
import { parseAndroidPayload, parseIosPayload, safeLaunchUrl } from '../payload';

const contract = loadContractExamples();
const ios = contract.examples['payload-ios'] as Record<string, unknown> & { pushee: Record<string, unknown> };
const android = (contract.examples['payload-android'] as { data: Record<string, string> }).data;
const ROOT = join(__dirname, '..', '..');
const read = (...parts: string[]) => readFileSync(join(ROOT, ...parts), 'utf8');
const KOTLIN = ['android', 'src', 'main', 'java', 'expo', 'modules', 'pushee'];

const iosWithUrl = (url: unknown) => ({ ...ios, pushee: { ...ios.pushee, url } });
const androidWithUrl = (url: string) => ({ ...android, pushee_url: url });

describe('launch URL safety filter', () => {
  it.each([
    'https://example.com/orders/1042',
    'http://example.com',
    'HTTPS://Example.com/path?q=1#frag',
    'acme://orders/1042',
    'mailto:help@example.com',
    'tel:+491234',
    '  https://example.com/trimmed  ',
  ])('accepts %s', (url) => {
    expect(safeLaunchUrl(url)).toBe(url.trim());
  });

  it.each([
    ['javascript:alert(1)', 'javascript'],
    ['JavaScript:alert(1)', 'javascript, any case'],
    ['data:text/html;base64,PHNjcmlwdD4=', 'data'],
    ['file:///etc/passwd', 'file'],
    ['vbscript:msgbox', 'vbscript'],
    ['', 'empty'],
    ['   ', 'blank'],
    ['/relative/path', 'no scheme'],
    ['example.com', 'no scheme'],
    ['https://', 'no host'],
    ['https:///path', 'no host'],
    ['http:example.com', 'no //'],
    ['https://exa mple.com', 'whitespace'],
    ['acme://x\u0000y', 'control character'],
    ['1http://example.com', 'invalid scheme'],
  ])('refuses %j (%s)', (url) => {
    expect(safeLaunchUrl(url)).toBeNull();
  });

  it('refuses non-strings', () => {
    expect(safeLaunchUrl(undefined)).toBeNull();
    expect(safeLaunchUrl(42)).toBeNull();
    expect(safeLaunchUrl({ url: 'https://example.com' })).toBeNull();
  });
});

describe('payload parsing', () => {
  it('reads pushee.url on iOS', () => {
    expect(parseIosPayload(iosWithUrl('https://example.com/o/1')).launchUrl).toBe('https://example.com/o/1');
    expect(parseIosPayload(iosWithUrl('javascript:alert(1)')).launchUrl).toBeNull();
    expect(parseIosPayload(ios).launchUrl).toBeNull();
  });

  it('reads pushee_url on Android and keeps it in data', () => {
    const n = parseAndroidPayload(androidWithUrl('acme://orders/1042'));
    expect(n.launchUrl).toBe('acme://orders/1042');
    expect(n.data).toEqual({ order_id: '1042', deep_link: 'acme://orders/1042', pushee_url: 'acme://orders/1042' });
  });

  it('still drops the other pushee_ keys from data on Android', () => {
    const n = parseAndroidPayload({ ...android, pushee_silent: 'true', pushee_group: 'orders', pushee_large_icon: 'ic_big' });
    expect(Object.keys(n.data).filter((k) => k.startsWith('pushee'))).toEqual([]);
  });

  it('flags a silent push on Android (pushee_silent)', () => {
    expect(parseAndroidPayload({ pushee_id: 'n1', pushee_silent: 'true', order_id: '7' })).toMatchObject({ silent: true, title: null, body: null, data: { order_id: '7' } });
    expect(parseAndroidPayload(android).silent).toBe(false);
    expect(parseAndroidPayload({ ...android, pushee_silent: 'false' }).silent).toBe(false);
  });

  it('flags a silent push on iOS (content-available without alert)', () => {
    const silent = { aps: { 'content-available': 1 }, pushee: { id: 'n1' }, order_id: '7' };
    expect(parseIosPayload(silent)).toMatchObject({ silent: true, title: null, body: null, data: { order_id: '7' } });
    expect(parseIosPayload({ ...silent, aps: { 'content-available': 1, alert: { title: 'Hi' } } }).silent).toBe(false);
    expect(parseIosPayload(ios).silent).toBe(false);
  });
});

describe('opening the launch URL', () => {
  it('opens a safe URL when the notification itself is tapped and still reports clicked', async () => {
    const r = rig('ios');
    await r.init();
    const opened = jest.fn();
    r.client.addNotificationOpenedListener(opened);
    r.native.emit('onNotificationOpened', { payload: iosWithUrl('https://example.com/o/1'), title: null, body: null, actionId: null });
    await r.settle();
    expect(r.openedUrls).toEqual(['https://example.com/o/1']);
    expect(opened).toHaveBeenCalledWith({ notification: expect.objectContaining({ launchUrl: 'https://example.com/o/1' }), actionId: null });
    expect(r.server.of('/api/v1/sdk/events').map((e) => (e.body as { type: string }).type)).toEqual(['clicked']);
  });

  it('opens deep links on Android', async () => {
    const r = rig('android');
    await r.init();
    r.native.emit('onNotificationOpened', { payload: androidWithUrl('acme://orders/1042'), title: null, body: null, actionId: null });
    expect(r.openedUrls).toEqual(['acme://orders/1042']);
  });

  it('does not open it for an action button', async () => {
    const r = rig('ios');
    await r.init();
    r.native.emit('onNotificationOpened', { payload: iosWithUrl('https://example.com/o/1'), title: null, body: null, actionId: 'track' });
    await r.settle();
    expect(r.openedUrls).toEqual([]);
    expect(r.server.of('/api/v1/sdk/events').map((e) => e.body)).toEqual([expect.objectContaining({ type: 'clicked', action: 'track' })]);
  });

  it('does not open it with openLaunchUrl: false, but still exposes launchUrl', async () => {
    const r = rig('ios');
    await r.init({ openLaunchUrl: false });
    const opened = jest.fn();
    r.client.addNotificationOpenedListener(opened);
    r.native.emit('onNotificationOpened', { payload: iosWithUrl('https://example.com/o/1'), title: null, body: null, actionId: null });
    expect(r.openedUrls).toEqual([]);
    expect(opened).toHaveBeenCalledWith(expect.objectContaining({ notification: expect.objectContaining({ launchUrl: 'https://example.com/o/1' }) }));
  });

  it('refuses an unsafe URL, logs it without the URL, and still reports clicked', async () => {
    const r = rig('android');
    await r.init();
    r.native.emit('onNotificationOpened', { payload: androidWithUrl('javascript:alert(1)'), title: null, body: null, actionId: null });
    await r.settle();
    expect(r.openedUrls).toEqual([]);
    expect(r.logs.some((l) => l.level === 'warn' && /not a safe URL/.test(l.message))).toBe(true);
    expect(r.logs.some((l) => l.message.includes('javascript:'))).toBe(false);
    expect(r.server.of('/api/v1/sdk/events')).toHaveLength(1);
  });

  it('opens nothing for a push without a URL', async () => {
    const r = rig('ios');
    await r.init();
    r.native.emit('onNotificationOpened', { payload: ios, title: null, body: null, actionId: null });
    expect(r.openedUrls).toEqual([]);
  });
});

describe('silent pushes', () => {
  it('reach the received listener with silent: true on Android and iOS', async () => {
    for (const [platform, payload] of [
      ['android', { pushee_id: 'n1', pushee_silent: 'true', order_id: '7' }],
      ['ios', { aps: { 'content-available': 1 }, pushee: { id: 'n1' }, order_id: '7' }],
    ] as const) {
      const r = rig(platform);
      await r.init();
      const received = jest.fn();
      r.client.addNotificationReceivedListener(received);
      r.native.emit('onNotificationReceived', { payload, title: null, body: null, actionId: null });
      await r.settle();
      expect(received).toHaveBeenCalledWith(expect.objectContaining({ notificationId: 'n1', silent: true, data: { order_id: '7' } }));
      expect(r.server.of('/api/v1/sdk/events').map((e) => (e.body as { type: string }).type)).toEqual(['received']);
    }
  });
});

describe('badge count', () => {
  it('passes a non-negative integer to the native module', async () => {
    const r = rig('ios');
    await r.client.setBadgeCount(3);
    await r.client.setBadgeCount(-2);
    await r.client.setBadgeCount(4.7);
    expect(r.native.badgeCounts).toEqual([3, 0, 4]);
  });

  it('rejects a non-finite count', async () => {
    const r = rig('ios');
    await expect(r.client.setBadgeCount(Number.NaN)).rejects.toMatchObject({ code: 'invalid_argument' });
    expect(r.native.badgeCounts).toEqual([]);
  });

  it('is a no-op on Android natively and does not fail on an older native build', async () => {
    expect(read(...KOTLIN, 'PusheeModule.kt')).toMatch(/AsyncFunction\("setBadgeCount"\) \{ _: Int -> \}/);
    const r = rig('android');
    (r.native as { setBadgeCount?: unknown }).setBadgeCount = undefined;
    await expect(r.client.setBadgeCount(1)).resolves.toBeUndefined();
  });
});

// The native layers have no test harness in this package: their wiring is checked in source.
describe('native sources', () => {
  const notifications = read(...KOTLIN, 'PusheeNotifications.kt');

  it('android: large icon from a drawable name or an https URL', () => {
    expect(notifications).toMatch(/largeIconSource\(data\["pushee_large_icon"\]\)/);
    expect(notifications).toMatch(/if \(v\.startsWith\("https:\/\/"\)\) return LargeIcon\.Remote\(v\)/);
    expect(notifications).toMatch(/resources\.getIdentifier\(name, "drawable", context\.packageName\)/);
    expect(notifications).toMatch(/is LargeIcon\.Remote -> downloadBitmap\(source\.url\)/);
  });

  it('android: group and a stable group summary when more than one is active', () => {
    expect(notifications).toMatch(/data\["pushee_group"\][\s\S]*builder\.setGroup\(group\)/);
    expect(notifications).toMatch(/postGroupSummary\(context, manager, group, data\["pushee_group_summary"\]\)/);
    expect(notifications).toMatch(/fun groupSummaryId\(group: String\): Int = \("pushee_group:" \+ group\)\.hashCode\(\)/);
    expect(notifications).toMatch(/fun needsGroupSummary\(activeInGroup: Int\): Boolean = activeInGroup > 1/);
    expect(notifications).toMatch(/activeNotifications\.count/);
    expect(notifications).toMatch(/\.setGroupSummary\(true\)/);
    expect(notifications).toMatch(/InboxStyle\(\)\.setSummaryText\(text\)/);
  });

  it('android: a silent push still reaches JS', () => {
    const service = read(...KOTLIN, 'PusheeMessagingService.kt');
    expect(service).toMatch(/\}\s*PusheeEvents\.emitReceived\(/);
  });

  it('ios: background pushes are routed to the received listener and the completion handler is called', () => {
    const subscriber = read('ios', 'PusheeAppDelegateSubscriber.swift');
    expect(subscriber).toMatch(/didReceiveRemoteNotification userInfo[\s\S]*PusheeCore\.shared\.didReceiveRemoteNotification\(userInfo, completionHandler: completionHandler\)/);
    const core = read('ios', 'PusheeCore.swift');
    expect(core).toMatch(/guard Self\.isPushee\(userInfo\), Self\.isSilent\(userInfo\) else \{\s*completionHandler\(\.noData\)/);
    expect(core).toMatch(/emit\("onNotificationReceived"[\s\S]*kind: "received"\)\s*DispatchQueue\.main\.asyncAfter[\s\S]*completionHandler\(\.newData\)/);
  });

  it('ios: setBadgeCount stores pushee.badgeCount in the App Group and sets the icon badge', () => {
    expect(read('ios', 'PusheeShared.swift')).toMatch(/badgeCountDefaultsKey = "pushee\.badgeCount"/);
    const module = read('ios', 'PusheeModule.swift');
    expect(module).toMatch(/AsyncFunction\("setBadgeCount"\)[\s\S]*PusheeShared\.setBadgeCount\(value\)[\s\S]*UNUserNotificationCenter\.current\(\)\.setBadgeCount\(value\)/);
  });

  it('ios extension: applies badge_increment (never below 0) or records aps.badge, and sets the badge', () => {
    const nse = read('plugin', 'ios-extension', 'NotificationService.swift');
    expect(nse).toMatch(/badgeCountDefaultsKey = "pushee\.badgeCount"/);
    expect(nse).toMatch(/if let badge = Self\.applyBadge\(userInfo: content\.userInfo\) \{\s*content\.badge = NSNumber\(value: badge\)/);
    expect(nse).toMatch(/increment: integer\(pushee\?\["badge_increment"\]\), badge: integer\(aps\?\["badge"\]\)/);
    expect(nse).toMatch(/return overflow \? \(increment > 0 \? Int\.max : 0\) : max\(0, sum\)/);
    expect(nse).toMatch(/if let badge \{ return max\(0, badge\) \}/);
  });
});
