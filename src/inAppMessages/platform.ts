import { AppState, Linking } from 'react-native';

import type { AppLifecycle } from './controller';

/**
 * React Native's AppState as the controller's lifecycle. iOS passes through `inactive` (control
 * center, the app switcher, a system alert) without leaving the app: only `background` counts as
 * leaving, only `active` as coming back.
 */
export const appStateLifecycle: AppLifecycle = {
  isForeground: () => AppState.currentState === 'active',
  subscribe(listener) {
    const subscription = AppState.addEventListener('change', (status) => {
      if (status === 'active') listener(true);
      else if (status === 'background') listener(false);
    });
    return { remove: () => subscription.remove() };
  },
};

export const openUrl = (url: string): Promise<unknown> => Linking.openURL(url);
