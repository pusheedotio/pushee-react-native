/**
 * Replays contract-rules.json, the canonical SDK contract fixtures (sdks/contract in the Pushee
 * repository, where the server test replays the same cases against the real API): retry rules,
 * tag and event validation, push payload parsing and launch URL safety.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { parseRetryAfter } from '../backoff';
import { validateCustomEvent } from '../events';
import { classify, send } from '../http';
import { parseAndroidPayload, parseIosPayload, safeLaunchUrl } from '../payload';
import { validateTags } from '../tags';
import type { PusheeNotification, TagValue } from '../types';

import { loadContractExamples } from './contract/parser';

interface RetryCase {
  name: string;
  status: number | null;
  retry_after?: string;
  body_example?: string;
  outcome: string;
  retry_after_seconds?: number | null;
  code?: string;
}

interface PayloadCase {
  name: string;
  ios: Record<string, unknown>;
  android: { notification?: { title?: string; body?: string }; data: Record<string, unknown> };
  expect: {
    notification_id: string;
    title: string | null;
    body: string | null;
    image: string | null;
    actions: { id: string; title: string }[];
    data: Record<string, string>;
    launch_url: string | null;
    silent: boolean;
  };
}

interface Rules {
  retry: { cases: RetryCase[] };
  tags: { cases: { name: string; tags: Record<string, TagValue>; valid: boolean }[] };
  events: { cases: { name: string; event: { name: unknown; properties?: unknown; value?: unknown }; valid: boolean }[] };
  payloads: { cases: PayloadCase[] };
  launch_urls: { cases: { url: string; safe: boolean }[] };
}

const rules = JSON.parse(readFileSync(join(__dirname, 'contract', 'contract-rules.json'), 'utf8')) as Rules;
const examples = loadContractExamples().examples;

/** The SDK's outcome kinds, in the fixture's words. */
const OUTCOMES: Record<string, string> = { ok: 'success', retry: 'retry', unauthenticated: 'unauthenticated', limit: 'plan_limit', fail: 'fail' };

describe('contract fixtures: retry rules', () => {
  for (const c of rules.retry.cases) {
    it(c.name, async () => {
      const outcome =
        c.status === null
          ? await send(() => Promise.reject(new Error('offline')), 'pk_test', { method: 'POST', path: '/api/v1/sdk/ping' })
          : classify(c.status, c.body_example !== undefined ? examples[c.body_example] : null, c.retry_after ?? null);
      expect(OUTCOMES[outcome.kind]).toBe(c.outcome);
      if (outcome.kind === 'retry') expect(outcome.retryAfterSeconds).toBe(c.retry_after_seconds ?? null);
      if (outcome.kind === 'limit') expect(outcome.code).toBe(c.code);
    });
  }

  it('reads Retry-After as integer seconds', () => {
    expect(parseRetryAfter('30')).toBe(30);
  });
});

describe('contract fixtures: tag validation', () => {
  for (const c of rules.tags.cases) {
    it(c.name, () => {
      const run = () => validateTags(c.tags);
      if (c.valid) expect(run).not.toThrow();
      else expect(run).toThrow();
    });
  }
});

describe('contract fixtures: custom event validation', () => {
  for (const c of rules.events.cases) {
    it(c.name, () => {
      const run = () => validateCustomEvent(c.event.name, c.event.properties, c.event.value);
      if (c.valid) expect(run).not.toThrow();
      else expect(run).toThrow();
    });
  }
});

describe('contract fixtures: push payloads', () => {
  function expectParsed(parsed: PusheeNotification, c: PayloadCase): void {
    const { data, ...exact } = c.expect;
    expect({
      notification_id: parsed.notificationId,
      title: parsed.title,
      body: parsed.body,
      image: parsed.imageUrl,
      actions: parsed.actions,
      launch_url: parsed.launchUrl,
      silent: parsed.silent,
    }).toEqual(exact);
    expect(parsed.data).toMatchObject(data);
  }

  for (const c of rules.payloads.cases) {
    it(`parses the iOS payload of ${c.name}`, () => {
      expectParsed(parseIosPayload(c.ios), c);
    });

    it(`parses the Android payload of ${c.name}`, () => {
      // The native layer hands over the data map and, for a shown notification, its title and body.
      expectParsed(parseAndroidPayload(c.android.data, c.android.notification?.title ?? null, c.android.notification?.body ?? null), c);
    });
  }
});

describe('contract fixtures: launch URLs', () => {
  for (const c of rules.launch_urls.cases) {
    it(c.url, () => {
      expect(safeLaunchUrl(c.url) !== null).toBe(c.safe);
    });
  }
});
