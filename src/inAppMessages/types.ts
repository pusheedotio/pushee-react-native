/** In-app message model as the SDK sees it (docs/in-app-messages.md, sdk-contract.md "In-app messages"). */

export type InAppTriggerValue = string | number | boolean;

export type InAppTriggerOp = 'eq' | 'neq' | 'gt' | 'lt' | 'exists';

export type InAppCondition =
  | { type: 'session_start' }
  | { type: 'event'; name: string }
  | { type: 'trigger'; key: string; op: InAppTriggerOp; value: InAppTriggerValue | null }
  | { type: 'session_time'; seconds: number };

export interface InAppFrequency {
  type: 'once' | 'every_session' | 'interval';
  hours: number | null;
  maxTimes: number | null;
}

export type InAppLayout = 'modal' | 'banner_top' | 'banner_bottom' | 'fullscreen' | 'card';

export interface InAppColors {
  background: string;
  text: string;
  buttonBackground: string;
  buttonText: string;
  overlay: string;
}

export type InAppAction =
  | { type: 'dismiss' }
  | { type: 'open_url'; url: string }
  | { type: 'deep_link'; url: string }
  | { type: 'request_push_permission' }
  | { type: 'set_tag'; key: string; value: string | number | boolean | null }
  | { type: 'track_event'; name: string };

export interface InAppButton {
  id: string;
  label: string;
  style: 'primary' | 'secondary';
  action: InAppAction;
}

export interface InAppContent {
  layout: InAppLayout;
  title: string | null;
  body: string | null;
  imageUrl: string | null;
  colors: InAppColors;
  /** `null`: `colors` is used in dark mode too. */
  darkColors: InAppColors | null;
  buttons: InAppButton[];
  closeButton: boolean;
  dismissAfterSeconds: number | null;
}

export interface InAppMessage {
  id: string;
  priority: number;
  triggers: InAppCondition[];
  frequency: InAppFrequency;
  /** Epoch milliseconds, `null` for an open end. */
  startsAt: number | null;
  endsAt: number | null;
  content: InAppContent;
  /** What the server knows about this device (impressions it received). */
  serverShownCount: number;
  serverLastShownAt: number | null;
}

/** What the device itself counted for one message. */
export interface LocalMessageState {
  count: number;
  /** Epoch milliseconds of the last impression. */
  last: number | null;
  /** The session number of the last impression. */
  session: number;
}

/** Passed to the click listener before the SDK performs the button's action. */
export interface InAppClickEvent {
  messageId: string;
  buttonId: string;
  action: InAppAction;
}

export const DEFAULT_COLORS: InAppColors = {
  background: '#FFFFFF',
  text: '#111827',
  buttonBackground: '#4F46E5',
  buttonText: '#FFFFFF',
  overlay: '#00000080',
};
