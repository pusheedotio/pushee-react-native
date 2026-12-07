import type { ExpoConfig } from '@expo/config-types';

export interface PusheePluginProps {
  /** `aps-environment` entitlement. Default `development`; Xcode / EAS re-sign App Store builds with `production`. */
  apsEnvironment?: 'development' | 'production';
  /** App Group shared with the Notification Service Extension. Default `group.<bundleIdentifier>.pushee`. */
  appGroup?: string;
  /** Keychain access group (without the team prefix). Default `<bundleIdentifier>.pushee`. */
  keychainGroup?: string;
  /** Deployment target of the extension. Default `16.4` (Expo SDK 58's minimum). */
  iosDeploymentTarget?: string;
  /** Apple team id for the extension target; defaults to `ios.appleTeamId`. */
  appleTeamId?: string;
  /** Path to google-services.json, relative to the project root. Defaults to `android.googleServicesFile`. */
  googleServicesFile?: string;
  /** Small notification icon: a white-on-transparent PNG, relative to the project root. */
  androidNotificationIcon?: string;
  /** Accent color of the notification icon, `#RRGGBB`. */
  androidNotificationColor?: string;
  /** Name of the notification channel users see in system settings. Default `Notifications`. */
  androidChannelName?: string;
}

export const NSE_TARGET = 'PusheeNotificationService';
export const NSE_FILES = ['NotificationService.swift', `${NSE_TARGET}-Info.plist`, `${NSE_TARGET}.entitlements`];
export const CHANNEL_ID = 'pushee_default';
export const GOOGLE_SERVICES_CLASSPATH = 'com.google.gms:google-services:4.4.4';

export function bundleIdentifier(config: ExpoConfig): string {
  const id = config.ios?.bundleIdentifier;
  if (!id) throw new Error('[@pushee/react-native-expo] Set expo.ios.bundleIdentifier in app.json: the Notification Service Extension and the App Group are derived from it.');
  return id;
}

export function resolveIosOptions(config: ExpoConfig, props: PusheePluginProps) {
  const bundleId = bundleIdentifier(config);
  return {
    bundleId,
    apsEnvironment: props.apsEnvironment ?? 'development',
    appGroup: props.appGroup ?? `group.${bundleId}.pushee`,
    keychainGroup: props.keychainGroup ?? `${bundleId}.pushee`,
    deploymentTarget: props.iosDeploymentTarget ?? '16.4',
    teamId: props.appleTeamId ?? config.ios?.appleTeamId,
    extensionBundleId: `${bundleId}.${NSE_TARGET}`,
  };
}

export type IosOptions = ReturnType<typeof resolveIosOptions>;
