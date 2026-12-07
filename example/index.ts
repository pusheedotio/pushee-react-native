import { Pushee } from '@pushee/react-native-expo';
import Constants from 'expo-constants';
import { registerRootComponent } from 'expo';

import App from './App';

const extra = (Constants.expoConfig?.extra ?? {}) as { pusheeAppKey?: string };

// Initialise outside React, before the first render, so a tap that launched the app is not missed.
void Pushee.init({
  appKey: extra.pusheeAppKey ?? '',
  logLevel: 'debug',
  // In a real app: fetch the identity hash for the signed-in user from YOUR backend.
  identityHashProvider: async () => null,
});

registerRootComponent(App);
