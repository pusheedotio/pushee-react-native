import { type ConfigPlugin, createRunOncePlugin } from '@expo/config-plugins';

import type { PusheePluginProps } from './options';
import { withPusheeAndroid } from './withPusheeAndroid';
import { withPusheeIos } from './withPusheeIos';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const pkg = require('../../package.json') as { name: string; version: string };

/**
 * iOS: push entitlement, `remote-notification` background mode, App Group + Keychain group, and the
 * Notification Service Extension target (image, action buttons, `received`).
 * Android: google-services.json + Gradle plugin, FCM default channel/icon/color, backup exclusion.
 */
const withPushee: ConfigPlugin<PusheePluginProps | void> = (config, props) => {
  const options = props ?? {};
  config = withPusheeIos(config, options);
  config = withPusheeAndroid(config, options);
  return config;
};

export type { PusheePluginProps } from './options';
export default createRunOncePlugin(withPushee, pkg.name, pkg.version);
