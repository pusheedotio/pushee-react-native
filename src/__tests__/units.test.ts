import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { requested, setNativeModule } from './mocks/expo-modules-core';
import { base64url, generateDeviceSecret, loadOrCreateCredentials } from '../storage';
import { validateTags } from '../tags';
import { SDK_VERSION } from '../version';
import { MemoryStore } from './harness';

describe('package', () => {
  it('sends the package version as sdk_version', () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')) as { version: string };
    expect(SDK_VERSION).toBe(pkg.version);
    expect(SDK_VERSION).toMatch(/^[0-9A-Za-z.+_-]{1,32}$/);
  });

  it('resolves the native module named Pushee (expo-module.config.json)', async () => {
    setNativeModule({ marker: true });
    const { getNativeModule } = await import('../native');
    expect(getNativeModule()).toEqual({ marker: true });
    expect(requested).toContain('Pushee');
    const config = JSON.parse(readFileSync(join(__dirname, '..', '..', 'expo-module.config.json'), 'utf8'));
    expect(config.apple.modules).toContain('PusheeModule');
    expect(config.android.modules).toContain('expo.modules.pushee.PusheeModule');
  });
});

describe('android messaging service', () => {
  // The Kotlin service has no JVM test harness here, so its silent-push guard is checked in source:
  // a silent push (no `notification` block, `pushee_silent`) must show nothing (contract, push options).
  it('shows a foreground notification only when the push has a title or body and is not silent', () => {
    const source = readFileSync(
      join(__dirname, '..', '..', 'android', 'src', 'main', 'java', 'expo', 'modules', 'pushee', 'PusheeMessagingService.kt'),
      'utf8',
    );
    expect(source).toMatch(/if \(data\["pushee_silent"\] != "true" && \(title != null \|\| body != null\)\) \{\s*PusheeNotifications\.show\(/);
    expect(source.match(/PusheeNotifications\.show\(/g)).toHaveLength(1);
  });
});

describe('device secret', () => {
  it('encodes base64url without padding', () => {
    expect(base64url(new Uint8Array([0xfb, 0xff]))).toBe('-_8');
    expect(base64url(new Uint8Array([102, 111, 111, 98, 97, 114]))).toBe('Zm9vYmFy');
  });

  it('never returns a secret with fewer than 8 distinct characters', () => {
    let calls = 0;
    const secret = generateDeviceSecret((n) => (++calls === 1 ? new Uint8Array(n) : new Uint8Array(n).map((_, i) => i * 7)));
    expect(calls).toBe(2);
    expect(new Set(secret).size).toBeGreaterThanOrEqual(8);
  });

  it('keeps an existing secret and device id', async () => {
    const store = new MemoryStore();
    const a = await loadOrCreateCredentials(store);
    const b = await loadOrCreateCredentials(store);
    expect(b).toEqual(a);
    expect(a.deviceId).toMatch(/^[A-Za-z0-9-]{8,64}$/);
  });
});

describe('tag validation', () => {
  it.each([
    [{}, 'empty'],
    [Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`k${i}`, 'v'])), 'more than 100 keys'],
    [{ 'bad key': 'v' }, 'space in key'],
    [{ ['k'.repeat(65)]: 'v' }, 'key too long'],
    [{ PUSHEE_x: 'v' }, 'reserved prefix, any case'],
    [{ k: 'v'.repeat(257) }, 'value too long'],
    [{ k: { nested: true } }, 'nested object'],
    [{ k: ['a'] }, 'array'],
    [{ k: Number.NaN }, 'NaN'],
    [{ k: 'a\u0000b' }, 'NUL byte'],
  ] as [unknown, string][])('rejects %j (%s)', (tags) => {
    expect(() => validateTags(tags as never)).toThrow();
  });

  it('accepts the contract\'s value types', () => {
    expect(() => validateTags({ plan: 'pro', logged_in: true, level: 7, removed: null, 'a.b:c-d_e': '   ' })).not.toThrow();
    expect(() => validateTags(Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`k${i}`, null])))).not.toThrow();
  });
});
