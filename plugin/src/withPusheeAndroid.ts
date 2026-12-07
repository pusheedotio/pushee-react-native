import { AndroidConfig, type ConfigPlugin, withAndroidColors, withAndroidManifest, withDangerousMod, WarningAggregator } from '@expo/config-plugins';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { CHANNEL_ID, type PusheePluginProps } from './options';

const PKG = '@pushee/react-native-expo';
const ICON_RESOURCE = 'pushee_notification_icon';
const COLOR_RESOURCE = 'pushee_notification_color';
// expo-secure-store ships these resources; they exclude its SharedPreferences from Auto Backup and
// device-to-device transfer, so a restore on another phone does not bring the device secret along.
const BACKUP_RULES = '@xml/secure_store_backup_rules';
const EXTRACTION_RULES = '@xml/secure_store_data_extraction_rules';

const { addMetaDataItemToMainApplication, getMainApplicationOrThrow } = AndroidConfig.Manifest;

/**
 * Firebase: google-services.json, the Gradle classpath and the plugin. Uses Expo's own
 * implementation (the same one `android.googleServicesFile` triggers), so running both is harmless.
 */
const withFirebase: ConfigPlugin<PusheePluginProps> = (config, props) => {
  if (props.googleServicesFile !== undefined) {
    config.android = { ...config.android, googleServicesFile: props.googleServicesFile };
  }
  if (!config.android?.googleServicesFile) {
    WarningAggregator.addWarningAndroid(
      PKG,
      'No google-services.json: set expo.android.googleServicesFile (or the plugin option googleServicesFile). Android cannot get an FCM token without it.',
    );
    return config;
  }
  config = AndroidConfig.GoogleServices.withClassPath(config);
  config = AndroidConfig.GoogleServices.withApplyPlugin(config);
  config = AndroidConfig.GoogleServices.withGoogleServicesFile(config);
  return config;
};

const withManifest: ConfigPlugin<PusheePluginProps> = (config, props) =>
  withAndroidManifest(config, (c) => {
    const app = getMainApplicationOrThrow(c.modResults);
    // No channel is sent with the push (contract): FCM uses these defaults for pushes it shows itself.
    addMetaDataItemToMainApplication(app, 'com.google.firebase.messaging.default_notification_channel_id', CHANNEL_ID);
    if (props.androidNotificationIcon) {
      addMetaDataItemToMainApplication(app, 'com.google.firebase.messaging.default_notification_icon', `@drawable/${ICON_RESOURCE}`, 'resource');
    }
    if (props.androidNotificationColor) {
      addMetaDataItemToMainApplication(app, 'com.google.firebase.messaging.default_notification_color', `@color/${COLOR_RESOURCE}`, 'resource');
    }
    if (props.androidChannelName) {
      addMetaDataItemToMainApplication(app, 'io.pushee.default_channel_name', props.androidChannelName);
    }

    const backup = app.$['android:fullBackupContent'];
    const extraction = app.$['android:dataExtractionRules'];
    if ((!backup || backup === BACKUP_RULES) && (!extraction || extraction === EXTRACTION_RULES)) {
      app.$['android:fullBackupContent'] = BACKUP_RULES;
      app.$['android:dataExtractionRules'] = EXTRACTION_RULES;
    } else {
      WarningAggregator.addWarningAndroid(
        PKG,
        'The app has its own Auto Backup rules: exclude expo-secure-store\'s SharedPreferences (SecureStore) from backup and device transfer, otherwise a restore on another phone clones the Pushee device secret.',
      );
    }
    return c;
  });

const withColor: ConfigPlugin<PusheePluginProps> = (config, props) => {
  if (!props.androidNotificationColor) return config;
  if (!/^#[0-9a-fA-F]{6}$/.test(props.androidNotificationColor)) {
    throw new Error(`[${PKG}] androidNotificationColor must be #RRGGBB.`);
  }
  return withAndroidColors(config, (c) => {
    c.modResults = AndroidConfig.Colors.assignColorValue(c.modResults, { name: COLOR_RESOURCE, value: props.androidNotificationColor });
    return c;
  });
};

const withIcon: ConfigPlugin<PusheePluginProps> = (config, props) => {
  if (!props.androidNotificationIcon) return config;
  return withDangerousMod(config, [
    'android',
    async (c) => {
      const source = resolve(c.modRequest.projectRoot, props.androidNotificationIcon!);
      if (!existsSync(source)) throw new Error(`[${PKG}] androidNotificationIcon not found: ${props.androidNotificationIcon}`);
      const dir = join(c.modRequest.platformProjectRoot, 'app', 'src', 'main', 'res', 'drawable');
      mkdirSync(dir, { recursive: true });
      copyFileSync(source, join(dir, `${ICON_RESOURCE}.png`));
      return c;
    },
  ]);
};

export const withPusheeAndroid: ConfigPlugin<PusheePluginProps> = (config, props) => {
  config = withFirebase(config, props);
  config = withManifest(config, props);
  config = withColor(config, props);
  config = withIcon(config, props);
  return config;
};
