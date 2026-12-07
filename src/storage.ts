import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';

import { PusheeError } from './errors';

/**
 * Keychain (iOS) / Keystore-encrypted SharedPreferences (Android) via expo-secure-store.
 * AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: registration and events run while the phone may be locked,
 * and a backup restored to another phone must not clone the device's identity (contract, Storage).
 * Android Auto Backup exclusion is set up by the config plugin (expo-secure-store's backup rules).
 */
export const SECURE_STORE_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainService: 'pushee',
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

export const KEYS = {
  deviceSecret: 'pushee_device_secret',
  deviceId: 'pushee_device_id',
  subscriberId: 'pushee_subscriber_id',
  externalId: 'pushee_external_id',
  identityHash: 'pushee_identity_hash',
  /** '0' while a login/logout has not reached the server yet; it is sent again at the next launch. */
  identitySynced: 'pushee_identity_synced',
  blockedUntil: 'pushee_registration_blocked_until',
  /** JSON `{ id, at }`: the last notification the user opened, for custom event attribution. */
  lastOpened: 'pushee_last_opened_notification',
  /** Local only, never sent: the privacy consent decision, '1' / '0'. */
  consentGiven: 'pushee_consent_given',
} as const;

export interface KeyValueStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export const secureStore: KeyValueStore = {
  get: (key) => SecureStore.getItemAsync(key, SECURE_STORE_OPTIONS),
  set: (key, value) => SecureStore.setItemAsync(key, value, SECURE_STORE_OPTIONS),
  delete: (key) => SecureStore.deleteItemAsync(key, SECURE_STORE_OPTIONS),
};

const BASE64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export function base64url(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const n = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64URL[(n >> 18) & 63] + BASE64URL[(n >> 12) & 63];
    if (i + 1 < bytes.length) out += BASE64URL[(n >> 6) & 63];
    if (i + 2 < bytes.length) out += BASE64URL[n & 63];
  }
  return out;
}

/** 32 CSPRNG bytes as base64url: 43 characters from [A-Za-z0-9_-] (contract rule 1). */
export function generateDeviceSecret(randomBytes: (n: number) => Uint8Array = Crypto.getRandomBytes): string {
  for (;;) {
    const secret = base64url(randomBytes(32));
    // The server rejects secrets with fewer than 8 different characters; 32 random bytes
    // practically never hit that, but never send something the server would refuse.
    if (new Set(secret).size >= 8) return secret;
  }
}

export interface DeviceCredentials {
  deviceSecret: string;
  deviceId: string;
}

/**
 * Loads the device secret and device id, creating them on first launch. The new values are written
 * and read back BEFORE the caller may register (contract rule 2): a secret that only exists in memory
 * would be lost when the app is killed, and the server would hold a hash nobody can match.
 *
 * A storage READ error is never treated as "no secret": regenerating the secret for a token the server
 * already knows locks the device out (rule 3). The caller skips registration and tries next launch.
 */
export async function loadOrCreateCredentials(
  store: KeyValueStore,
  randomBytes: (n: number) => Uint8Array = Crypto.getRandomBytes,
  randomUUID: () => string = Crypto.randomUUID,
): Promise<DeviceCredentials> {
  let deviceSecret: string | null;
  let deviceId: string | null;
  try {
    deviceSecret = await store.get(KEYS.deviceSecret);
    deviceId = await store.get(KEYS.deviceId);
  } catch {
    throw new PusheeError('storage_failed', 'Secure storage could not be read; registration is skipped until the next launch.');
  }

  try {
    if (deviceSecret === null) {
      const fresh = generateDeviceSecret(randomBytes);
      await store.set(KEYS.deviceSecret, fresh);
      deviceSecret = await store.get(KEYS.deviceSecret);
      if (deviceSecret !== fresh) throw new Error('read-back mismatch');
    }
    if (deviceId === null) {
      const freshId = randomUUID();
      await store.set(KEYS.deviceId, freshId);
      deviceId = await store.get(KEYS.deviceId);
      if (deviceId !== freshId) throw new Error('read-back mismatch');
    }
  } catch {
    throw new PusheeError('storage_failed', 'The device secret could not be stored; registration is skipped until the next launch.');
  }
  return { deviceSecret, deviceId };
}
