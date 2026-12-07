import { type ConfigPlugin, withDangerousMod, withEntitlementsPlist, withInfoPlist, withXcodeProject } from '@expo/config-plugins';
import plist from '@expo/plist';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { type IosOptions, NSE_FILES, NSE_TARGET, type PusheePluginProps, resolveIosOptions } from './options';

const EXTENSION_SOURCE = join(__dirname, '..', 'ios-extension', 'NotificationService.swift');

function addUnique(list: unknown, ...values: string[]): string[] {
  const current = Array.isArray(list) ? (list as string[]) : [];
  return [...current, ...values.filter((v) => !current.includes(v))];
}

/** Entitlements shared by the app and the extension. */
function sharedEntitlements(o: IosOptions): Record<string, string[]> {
  return {
    'com.apple.security.application-groups': [o.appGroup],
    'keychain-access-groups': [`$(AppIdentifierPrefix)${o.keychainGroup}`],
  };
}

const withAppEntitlements: ConfigPlugin<IosOptions> = (config, o) =>
  withEntitlementsPlist(config, (c) => {
    c.modResults['aps-environment'] = o.apsEnvironment;
    c.modResults['com.apple.security.application-groups'] = addUnique(c.modResults['com.apple.security.application-groups'], o.appGroup);
    // The app's own group stays first: it remains the default group for Keychain items written
    // without an explicit group (expo-secure-store's), so adding the shared group moves nothing.
    c.modResults['keychain-access-groups'] = addUnique(
      c.modResults['keychain-access-groups'],
      `$(AppIdentifierPrefix)${o.bundleId}`,
      `$(AppIdentifierPrefix)${o.keychainGroup}`,
    );
    return c;
  });

const withAppInfoPlist: ConfigPlugin<IosOptions> = (config, o) =>
  withInfoPlist(config, (c) => {
    c.modResults.UIBackgroundModes = addUnique(c.modResults.UIBackgroundModes, 'remote-notification');
    c.modResults.PusheeAppGroup = o.appGroup;
    c.modResults.PusheeKeychainGroup = `$(AppIdentifierPrefix)${o.keychainGroup}`;
    return c;
  });

export function extensionInfoPlist(o: IosOptions, version: string, buildNumber: string): string {
  return plist.build({
    CFBundleDevelopmentRegion: '$(DEVELOPMENT_LANGUAGE)',
    CFBundleDisplayName: NSE_TARGET,
    CFBundleExecutable: '$(EXECUTABLE_NAME)',
    CFBundleIdentifier: '$(PRODUCT_BUNDLE_IDENTIFIER)',
    CFBundleInfoDictionaryVersion: '6.0',
    CFBundleName: '$(PRODUCT_NAME)',
    CFBundlePackageType: '$(PRODUCT_BUNDLE_PACKAGE_TYPE)',
    // Must equal the app's, or App Store Connect rejects the upload.
    CFBundleShortVersionString: version,
    CFBundleVersion: buildNumber,
    NSExtension: {
      NSExtensionPointIdentifier: 'com.apple.usernotifications.service',
      NSExtensionPrincipalClass: '$(PRODUCT_MODULE_NAME).NotificationService',
    },
    PusheeAppGroup: o.appGroup,
    PusheeKeychainGroup: `$(AppIdentifierPrefix)${o.keychainGroup}`,
  });
}

const withExtensionFiles: ConfigPlugin<IosOptions> = (config, o) =>
  withDangerousMod(config, [
    'ios',
    async (c) => {
      const dir = join(c.modRequest.platformProjectRoot, NSE_TARGET);
      mkdirSync(dir, { recursive: true });
      copyFileSync(EXTENSION_SOURCE, join(dir, 'NotificationService.swift'));
      writeFileSync(join(dir, `${NSE_TARGET}-Info.plist`), extensionInfoPlist(o, c.version ?? '1.0.0', c.ios?.buildNumber ?? '1'));
      writeFileSync(join(dir, `${NSE_TARGET}.entitlements`), plist.build(sharedEntitlements(o)));
      return c;
    },
  ]);

const withExtensionTarget: ConfigPlugin<IosOptions> = (config, o) =>
  withXcodeProject(config, (c) => {
    const project = c.modResults;
    // Idempotent (prebuild without --clean). The xcode library stores names quoted, so its own
    // pbxTargetByName does not find targets it created.
    const existing = Object.values(project.pbxNativeTargetSection()).some(
      (t) => typeof t === 'object' && t !== null && String((t as { name?: string }).name).replace(/"/g, '') === NSE_TARGET,
    );
    if (existing) return c;

    const objects = project.hash.project.objects;
    // The xcode library assumes these sections exist when it adds a target dependency.
    objects.PBXTargetDependency = objects.PBXTargetDependency ?? {};
    objects.PBXContainerItemProxy = objects.PBXContainerItemProxy ?? {};

    const group = project.addPbxGroup(NSE_FILES, NSE_TARGET, NSE_TARGET);
    project.addToPbxGroup(group.uuid, project.getFirstProject().firstProject.mainGroup);

    const target = project.addTarget(NSE_TARGET, 'app_extension', NSE_TARGET, o.extensionBundleId);
    project.addBuildPhase(['NotificationService.swift'], 'PBXSourcesBuildPhase', 'Sources', target.uuid);
    project.addBuildPhase([], 'PBXResourcesBuildPhase', 'Resources', target.uuid);
    project.addBuildPhase([], 'PBXFrameworksBuildPhase', 'Frameworks', target.uuid);

    const configurations = project.pbxXCBuildConfigurationSection();
    for (const key of Object.keys(configurations)) {
      const settings = configurations[key]?.buildSettings;
      if (settings === undefined || settings.PRODUCT_NAME !== `"${NSE_TARGET}"`) continue;
      Object.assign(settings, {
        CODE_SIGN_ENTITLEMENTS: `${NSE_TARGET}/${NSE_TARGET}.entitlements`,
        CODE_SIGN_STYLE: 'Automatic',
        CURRENT_PROJECT_VERSION: `"${c.ios?.buildNumber ?? '1'}"`,
        GENERATE_INFOPLIST_FILE: 'NO',
        INFOPLIST_FILE: `${NSE_TARGET}/${NSE_TARGET}-Info.plist`,
        IPHONEOS_DEPLOYMENT_TARGET: o.deploymentTarget,
        MARKETING_VERSION: `"${c.version ?? '1.0.0'}"`,
        SWIFT_VERSION: '5.0',
        TARGETED_DEVICE_FAMILY: '"1,2"',
        ...(o.teamId ? { DEVELOPMENT_TEAM: o.teamId } : {}),
      });
    }

    // Name the embed phase as Xcode does, so it is recognisable in the project.
    const copyPhases = objects.PBXCopyFilesBuildPhase ?? {};
    for (const key of Object.keys(copyPhases)) {
      const phase = copyPhases[key];
      if (typeof phase === 'object' && phase.name === '"Copy Files"' && phase.dstSubfolderSpec === 13) phase.name = '"Embed Foundation Extensions"';
    }
    return c;
  });

/** EAS Build needs to know about the extension to create its provisioning profile. */
const withEasExtension: ConfigPlugin<IosOptions> = (config, o) => {
  const extra = (config.extra ??= {});
  const eas = (extra.eas ??= {});
  const build = (eas.build ??= {});
  const experimental = (build.experimental ??= {});
  const ios = (experimental.ios ??= {});
  const extensions: { targetName: string; bundleIdentifier: string; entitlements: Record<string, unknown> }[] = (ios.appExtensions ??= []);
  if (!extensions.some((e) => e.targetName === NSE_TARGET)) {
    extensions.push({ targetName: NSE_TARGET, bundleIdentifier: o.extensionBundleId, entitlements: sharedEntitlements(o) });
  }
  return config;
};

export const withPusheeIos: ConfigPlugin<PusheePluginProps> = (config, props) => {
  const o = resolveIosOptions(config, props);
  config = withAppEntitlements(config, o);
  config = withAppInfoPlist(config, o);
  config = withExtensionFiles(config, o);
  config = withExtensionTarget(config, o);
  config = withEasExtension(config, o);
  return config;
};
