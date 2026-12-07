/**
 * Runs the config plugin through @expo/config-plugins' real mod compiler against a copy of Expo's
 * bare template (fixtures/project: expo-template-bare-minimum 58, MIT), then inspects the native
 * files it wrote. On macOS it also asks Xcode to read the generated project; with
 * PUSHEE_XCODEBUILD=1 it builds the extension target for the simulator.
 */
import { compileModsAsync, type ExportedConfig } from '@expo/config-plugins';
import plist from '@expo/plist';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const xcode = require('xcode');

import withPushee from '../index';
import { NSE_TARGET } from '../options';

const FIXTURE = join(__dirname, 'fixtures', 'project');
const EXTENSION_SOURCE = join(__dirname, '..', '..', 'ios-extension', 'NotificationService.swift');
// 1x1 transparent PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

let root: string;
const dirs: string[] = [];

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pushee-plugin-'));
  dirs.push(dir);
  cpSync(FIXTURE, dir, { recursive: true });
  writeFileSync(join(dir, 'google-services.json'), JSON.stringify({ project_info: { project_id: 'acme-test' }, client: [] }));
  writeFileSync(join(dir, 'notification-icon.png'), PNG);
  return dir;
}

function baseConfig(): ExportedConfig {
  return {
    name: 'HelloWorld',
    slug: 'hello-world',
    version: '1.2.3',
    ios: { bundleIdentifier: 'com.acme.app', buildNumber: '42', appleTeamId: 'ABCDE12345' },
    android: { package: 'com.acme.app' },
  } as ExportedConfig;
}

async function run(dir: string, config: ExportedConfig, props: Parameters<typeof withPushee>[1] = {}) {
  const withPlugin = withPushee(config, props);
  return compileModsAsync(withPlugin, { projectRoot: dir, platforms: ['ios', 'android'], assertMissingModProviders: false });
}

function readProject(dir: string) {
  const project = xcode.project(join(dir, 'ios', 'HelloWorld.xcodeproj', 'project.pbxproj'));
  project.parseSync();
  return project;
}

const read = (dir: string, ...p: string[]) => readFileSync(join(dir, ...p), 'utf8');

/** Native target by name; names may be stored quoted. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function findTarget(p: any, name: string): any {
  const section = p.pbxNativeTargetSection();
  return Object.values(section).find((t: unknown) => typeof t === 'object' && String((t as { name: string }).name).replace(/"/g, '') === name) ?? null;
}

afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

describe('iOS', () => {
  let config: ExportedConfig;

  beforeAll(async () => {
    root = project();
    config = await run(root, baseConfig(), { googleServicesFile: './google-services.json' });
  });

  it('adds the push entitlement, the App Group and the Keychain groups to the app', () => {
    const entitlements = plist.parse(read(root, 'ios', 'HelloWorld', 'HelloWorld.entitlements'));
    expect(entitlements['aps-environment']).toBe('development');
    expect(entitlements['com.apple.security.application-groups']).toEqual(['group.com.acme.app.pushee']);
    expect(entitlements['keychain-access-groups']).toEqual(['$(AppIdentifierPrefix)com.acme.app', '$(AppIdentifierPrefix)com.acme.app.pushee']);
  });

  it('adds the remote-notification background mode and the Pushee Info.plist keys', () => {
    const info = plist.parse(read(root, 'ios', 'HelloWorld', 'Info.plist'));
    expect(info.UIBackgroundModes).toContain('remote-notification');
    expect(info.PusheeAppGroup).toBe('group.com.acme.app.pushee');
    expect(info.PusheeKeychainGroup).toBe('$(AppIdentifierPrefix)com.acme.app.pushee');
  });

  it('writes the extension source, Info.plist and entitlements', () => {
    expect(read(root, 'ios', NSE_TARGET, 'NotificationService.swift')).toBe(readFileSync(EXTENSION_SOURCE, 'utf8'));
    const info = plist.parse(read(root, 'ios', NSE_TARGET, `${NSE_TARGET}-Info.plist`));
    expect(info.NSExtension).toEqual({
      NSExtensionPointIdentifier: 'com.apple.usernotifications.service',
      NSExtensionPrincipalClass: '$(PRODUCT_MODULE_NAME).NotificationService',
    });
    expect(info.CFBundleShortVersionString).toBe('1.2.3');
    expect(info.CFBundleVersion).toBe('42');
    expect(info.PusheeAppGroup).toBe('group.com.acme.app.pushee');
    const entitlements = plist.parse(read(root, 'ios', NSE_TARGET, `${NSE_TARGET}.entitlements`));
    expect(entitlements).toEqual({
      'com.apple.security.application-groups': ['group.com.acme.app.pushee'],
      'keychain-access-groups': ['$(AppIdentifierPrefix)com.acme.app.pushee'],
    });
  });

  it('adds a Notification Service Extension target that the app embeds', () => {
    const p = readProject(root);
    const target = findTarget(p, NSE_TARGET);
    expect(target).toBeTruthy();
    expect(target.productType).toBe('"com.apple.product-type.app-extension"');

    const configs = Object.values(p.pbxXCBuildConfigurationSection()).filter(
      (c: unknown) => typeof c === 'object' && (c as { buildSettings?: { PRODUCT_NAME?: string } }).buildSettings?.PRODUCT_NAME === `"${NSE_TARGET}"`,
    ) as { buildSettings: Record<string, string> }[];
    expect(configs).toHaveLength(2);
    for (const { buildSettings } of configs) {
      expect(buildSettings.PRODUCT_BUNDLE_IDENTIFIER).toBe('"com.acme.app.PusheeNotificationService"');
      expect(buildSettings.CODE_SIGN_ENTITLEMENTS).toBe(`${NSE_TARGET}/${NSE_TARGET}.entitlements`);
      expect(buildSettings.INFOPLIST_FILE).toBe(`${NSE_TARGET}/${NSE_TARGET}-Info.plist`);
      expect(buildSettings.IPHONEOS_DEPLOYMENT_TARGET).toBe('16.4');
      expect(buildSettings.DEVELOPMENT_TEAM).toBe('ABCDE12345');
    }

    const objects = p.hash.project.objects;
    const app = findTarget(p, 'HelloWorld');
    const embed = app.buildPhases
      .map((ph: { value: string }) => objects.PBXCopyFilesBuildPhase[ph.value])
      .filter((ph: unknown) => ph !== undefined);
    expect(embed).toHaveLength(1);
    expect(embed[0].dstSubfolderSpec).toBe(13);
    expect(embed[0].name).toBe('"Embed Foundation Extensions"');
    expect(embed[0].files).toHaveLength(1);
    expect(embed[0].files[0].comment).toMatch(new RegExp(`^${NSE_TARGET}\\.appex in `));
    const dependency = app.dependencies.map((d: { value: string }) => objects.PBXTargetDependency[d.value]);
    expect(dependency.some((d: { target_comment?: string }) => String(d.target_comment).replace(/"/g, '') === NSE_TARGET)).toBe(true);

    const sources = target.buildPhases.map((ph: { value: string }) => objects.PBXSourcesBuildPhase[ph.value]).find(Boolean);
    expect(sources.files.map((f: { comment: string }) => f.comment.replace(/"/g, ''))).toEqual(['NotificationService.swift in Sources']);
  });

  it('registers the extension for EAS Build credentials', () => {
    expect(config.extra?.eas?.build?.experimental?.ios?.appExtensions).toEqual([
      {
        targetName: NSE_TARGET,
        bundleIdentifier: 'com.acme.app.PusheeNotificationService',
        entitlements: {
          'com.apple.security.application-groups': ['group.com.acme.app.pushee'],
          'keychain-access-groups': ['$(AppIdentifierPrefix)com.acme.app.pushee'],
        },
      },
    ]);
  });

  it('is idempotent: a second prebuild without --clean adds nothing twice', async () => {
    await run(root, baseConfig(), { googleServicesFile: './google-services.json' });
    const p = readProject(root);
    const targets = Object.values(p.pbxNativeTargetSection()).filter((t: unknown) => typeof t === 'object' && (t as { name: string }).name === `"${NSE_TARGET}"`);
    expect(targets).toHaveLength(1);
    const entitlements = plist.parse(read(root, 'ios', 'HelloWorld', 'HelloWorld.entitlements'));
    expect(entitlements['keychain-access-groups']).toHaveLength(2);
    expect(plist.parse(read(root, 'ios', 'HelloWorld', 'Info.plist')).UIBackgroundModes).toEqual(['remote-notification']);
    expect(read(root, 'android', 'app', 'build.gradle').match(/com\.google\.gms\.google-services/g)).toHaveLength(1);
  });

  it('honours apsEnvironment, appGroup, keychainGroup and the deployment target', async () => {
    const dir = project();
    await run(dir, baseConfig(), { apsEnvironment: 'production', appGroup: 'group.acme.shared', keychainGroup: 'acme.shared', iosDeploymentTarget: '17.0' });
    const entitlements = plist.parse(read(dir, 'ios', 'HelloWorld', 'HelloWorld.entitlements'));
    expect(entitlements['aps-environment']).toBe('production');
    expect(entitlements['com.apple.security.application-groups']).toEqual(['group.acme.shared']);
    expect(read(dir, 'ios', 'HelloWorld.xcodeproj', 'project.pbxproj')).toContain('IPHONEOS_DEPLOYMENT_TARGET = 17.0;');
  });

  it('requires ios.bundleIdentifier', () => {
    const config = baseConfig();
    delete config.ios!.bundleIdentifier;
    expect(() => withPushee(config, {})).toThrow(/bundleIdentifier/);
  });

  const darwin = process.platform === 'darwin' && spawnSync('xcodebuild', ['-version']).status === 0;

  (darwin ? it : it.skip)('produces a project Xcode can read, with the extension target and scheme-less build', () => {
    const out = execFileSync('xcodebuild', ['-list', '-project', join(root, 'ios', 'HelloWorld.xcodeproj')], { encoding: 'utf8' });
    expect(out).toContain(NSE_TARGET);
    expect(out).toContain('HelloWorld');
    for (const file of [`${NSE_TARGET}-Info.plist`, `${NSE_TARGET}.entitlements`]) {
      execFileSync('plutil', ['-lint', join(root, 'ios', NSE_TARGET, file)]);
    }
  }, 60_000);

  (darwin && process.env.PUSHEE_XCODEBUILD === '1' ? it : it.skip)('builds the extension target for the simulator', () => {
    const result = spawnSync(
      'xcodebuild',
      ['-project', join(root, 'ios', 'HelloWorld.xcodeproj'), '-target', NSE_TARGET, '-sdk', 'iphonesimulator', '-configuration', 'Debug', 'CODE_SIGNING_ALLOWED=NO', `SYMROOT=${join(root, 'build')}`, 'build'],
      { encoding: 'utf8' },
    );
    expect(result.stdout).toContain('** BUILD SUCCEEDED **');
    expect(existsSync(join(root, 'build', 'Debug-iphonesimulator', `${NSE_TARGET}.appex`))).toBe(true);
  }, 300_000);
});

describe('Android', () => {
  let dir: string;

  beforeAll(async () => {
    dir = project();
    await run(dir, baseConfig(), {
      googleServicesFile: './google-services.json',
      androidNotificationIcon: './notification-icon.png',
      androidNotificationColor: '#FF5500',
      androidChannelName: 'Order updates',
    });
  });

  it('copies google-services.json and applies the Google Services Gradle plugin', () => {
    expect(JSON.parse(read(dir, 'android', 'app', 'google-services.json')).project_info.project_id).toBe('acme-test');
    expect(read(dir, 'android', 'build.gradle')).toMatch(/classpath 'com\.google\.gms:google-services:\d+\.\d+\.\d+'/);
    expect(read(dir, 'android', 'app', 'build.gradle')).toMatch(/apply plugin: 'com\.google\.gms\.google-services'/);
  });

  it('declares FCM\'s default channel, icon and color, and the channel name', () => {
    const manifest = read(dir, 'android', 'app', 'src', 'main', 'AndroidManifest.xml');
    expect(manifest).toContain('<meta-data android:name="com.google.firebase.messaging.default_notification_channel_id" android:value="pushee_default"/>');
    expect(manifest).toContain('<meta-data android:name="com.google.firebase.messaging.default_notification_icon" android:resource="@drawable/pushee_notification_icon"/>');
    expect(manifest).toContain('<meta-data android:name="com.google.firebase.messaging.default_notification_color" android:resource="@color/pushee_notification_color"/>');
    expect(manifest).toContain('<meta-data android:name="io.pushee.default_channel_name" android:value="Order updates"/>');
    expect(read(dir, 'android', 'app', 'src', 'main', 'res', 'values', 'colors.xml')).toContain('<color name="pushee_notification_color">#FF5500</color>');
    expect(readFileSync(join(dir, 'android', 'app', 'src', 'main', 'res', 'drawable', 'pushee_notification_icon.png'))).toEqual(PNG);
  });

  it('excludes the secure storage from Auto Backup and device transfer', () => {
    const manifest = read(dir, 'android', 'app', 'src', 'main', 'AndroidManifest.xml');
    expect(manifest).toContain('android:fullBackupContent="@xml/secure_store_backup_rules"');
    expect(manifest).toContain('android:dataExtractionRules="@xml/secure_store_data_extraction_rules"');
  });

  it('warns instead of overwriting the app\'s own backup rules', async () => {
    const other = project();
    const manifestPath = join(other, 'android', 'app', 'src', 'main', 'AndroidManifest.xml');
    writeFileSync(manifestPath, readFileSync(manifestPath, 'utf8').replace('android:allowBackup="false"', 'android:allowBackup="true" android:dataExtractionRules="@xml/my_rules"'));
    const spy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await run(other, baseConfig(), { googleServicesFile: './google-services.json' });
    expect(read(other, 'android', 'app', 'src', 'main', 'AndroidManifest.xml')).toContain('android:dataExtractionRules="@xml/my_rules"');
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('Auto Backup'));
  });

  it('warns and leaves Gradle alone without google-services.json', async () => {
    const other = project();
    const spy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await run(other, baseConfig(), {});
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('google-services.json'));
    expect(read(other, 'android', 'build.gradle')).not.toContain('google-services');
  });

  it('rejects a malformed color', () => {
    expect(() => withPushee(baseConfig(), { androidNotificationColor: 'orange' })).toThrow(/#RRGGBB/);
  });
});
