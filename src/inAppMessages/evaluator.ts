import type { InAppCondition, InAppMessage, InAppTriggerValue, LocalMessageState } from './types';

/**
 * The client algorithm of docs/in-app-messages.md, step 3, as pure functions: which message (if
 * any) to show at one evaluation point.
 */

/** What caused the evaluation. Moments (`session_start`, `event`) hold only during their own evaluation. */
export type EvaluationMoment = { type: 'session_start' } | { type: 'event'; name: string } | null;

export interface EvaluationContext {
  now: number;
  moment: EvaluationMoment;
  triggers: ReadonlyMap<string, InAppTriggerValue>;
  /** Epoch milliseconds the current session started, `null` outside a session. */
  sessionStartedAt: number | null;
  session: number;
  local: Readonly<Record<string, LocalMessageState>>;
}

const NUMERIC = /^-?[0-9]+(\.[0-9]+)?$/;

/** `eq` / `neq` compare as strings: numbers in their shortest decimal form (`7.0` is `7`), booleans `true` / `false`. */
export function triggerString(value: InAppTriggerValue): string {
  if (typeof value === 'number') return Object.is(value, -0) ? '0' : String(value);
  return String(value);
}

/** `gt` / `lt` compare numerically; a value that is not a number (or a numeric string) never matches. */
export function triggerNumber(value: InAppTriggerValue | undefined | null): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && NUMERIC.test(value)) return Number(value);
  return null;
}

export function conditionHolds(condition: InAppCondition, ctx: EvaluationContext): boolean {
  switch (condition.type) {
    case 'session_start':
      return ctx.moment?.type === 'session_start';
    case 'event':
      return ctx.moment?.type === 'event' && ctx.moment.name === condition.name;
    case 'session_time':
      return ctx.sessionStartedAt !== null && ctx.now - ctx.sessionStartedAt >= condition.seconds * 1000;
    case 'trigger': {
      const local = ctx.triggers.get(condition.key);
      switch (condition.op) {
        case 'exists':
          return local !== undefined;
        case 'eq':
          return local !== undefined && condition.value !== null && triggerString(local) === triggerString(condition.value);
        case 'neq':
          return local === undefined || condition.value === null || triggerString(local) !== triggerString(condition.value);
        case 'gt':
        case 'lt': {
          const a = triggerNumber(local);
          const b = triggerNumber(condition.value);
          if (a === null || b === null) return false;
          return condition.op === 'gt' ? a > b : a < b;
        }
      }
    }
  }
  return false;
}

export function withinSchedule(message: InAppMessage, now: number): boolean {
  if (message.startsAt !== null && now < message.startsAt) return false;
  if (message.endsAt !== null && now >= message.endsAt) return false;
  return true;
}

/** Frequency with `max(local, server)` of the shown count and the later of the two last-shown times. */
export function frequencyAllows(message: InAppMessage, local: LocalMessageState | undefined, session: number, now: number): boolean {
  const count = Math.max(local?.count ?? 0, message.serverShownCount);
  const lastLocal = local?.last ?? null;
  const last = lastLocal === null ? message.serverLastShownAt : message.serverLastShownAt === null ? lastLocal : Math.max(lastLocal, message.serverLastShownAt);
  const { type, hours, maxTimes } = message.frequency;
  if (type === 'once') return count === 0;
  if (maxTimes !== null && count >= maxTimes) return false;
  if (type === 'every_session') return local === undefined || local.session !== session;
  return last === null || now - last >= (hours ?? 0) * 3_600_000;
}

/** Ids compare numerically when both are digits, else as strings. */
export function compareIds(a: string, b: string): number {
  if (/^\d+$/.test(a) && /^\d+$/.test(b) && a.length !== b.length) return a.length - b.length;
  return a < b ? -1 : a > b ? 1 : 0;
}

export function isEligible(message: InAppMessage, ctx: EvaluationContext): boolean {
  return (
    withinSchedule(message, ctx.now) &&
    message.triggers.every((c) => conditionHolds(c, ctx)) &&
    frequencyAllows(message, ctx.local[message.id], ctx.session, ctx.now)
  );
}

/** The message to show now: highest `priority` among the eligible ones, ties to the smallest id. */
export function selectMessage(messages: readonly InAppMessage[], ctx: EvaluationContext): InAppMessage | null {
  let best: InAppMessage | null = null;
  for (const message of messages) {
    if (!isEligible(message, ctx)) continue;
    if (best === null || message.priority > best.priority || (message.priority === best.priority && compareIds(message.id, best.id) < 0)) {
      best = message;
    }
  }
  return best;
}

/** `session_time` thresholds (milliseconds into the session) at which an evaluation must run. */
export function sessionTimeThresholds(messages: readonly InAppMessage[]): number[] {
  const set = new Set<number>();
  for (const m of messages) for (const c of m.triggers) if (c.type === 'session_time') set.add(c.seconds * 1000);
  return [...set].sort((a, b) => a - b);
}
