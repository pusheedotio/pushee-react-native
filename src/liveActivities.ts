import { PusheeError } from './errors';

const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const TYPE_PATTERN = /^[A-Za-z_][A-Za-z0-9_.]{0,127}$/;
const TOKEN_PATTERN = /^[0-9a-f]{16,400}$/;

/** The activity type `setupDefaultLiveActivities()` observes (the Swift struct name). */
export const DEFAULT_LIVE_ACTIVITY_TYPE = 'PusheeLiveActivityAttributes';

/** A Live Activity id: `^[A-Za-z0-9._:-]{1,128}$`. */
export function validateLiveActivityId(activityId: string): string {
  if (typeof activityId !== 'string' || !ID_PATTERN.test(activityId)) {
    throw new PusheeError('invalid_argument', 'activityId must be 1 to 128 characters from A-Z, a-z, 0-9, . _ : -');
  }
  return activityId;
}

/** The Swift name of the `ActivityAttributes` struct: `^[A-Za-z_][A-Za-z0-9_.]{0,127}$`. */
export function validateLiveActivityType(activityType: string): string {
  if (typeof activityType !== 'string' || !TYPE_PATTERN.test(activityType)) {
    throw new PusheeError('invalid_argument', 'activityType must match [A-Za-z_][A-Za-z0-9_.]{0,127} (the Swift name of the ActivityAttributes struct).');
  }
  return activityType;
}

/** Trims and lowercases an update or push-to-start token: 16 to 400 hex characters. Never echoed in errors. */
export function normalizeLiveActivityToken(token: string): string {
  const normalized = typeof token === 'string' ? token.trim().toLowerCase() : '';
  if (!TOKEN_PATTERN.test(normalized)) {
    throw new PusheeError('invalid_argument', 'The Live Activity token must be 16 to 400 hexadecimal characters.');
  }
  return normalized;
}
