import { PusheeClient } from './client';
import type { FetchLike } from './http';
import { InAppController } from './inAppMessages/controller';
import { appStateLifecycle, openUrl } from './inAppMessages/platform';
import { getNativeModule } from './native';
import { secureStore } from './storage';
import type { PusheeInboxListOptions, PusheeInboxMessage, PusheeInboxPage, Subscription } from './types';

/** The app-wide SDK objects, created on first use (shared by `Pushee`, the hooks, the in-app message host and `<PusheeInbox />`). */

let client: PusheeClient | null = null;
let inApp: InAppController | null = null;

export function instance(): PusheeClient {
  if (client === null) {
    client = new PusheeClient({
      native: getNativeModule(),
      fetch: ((input, init) => fetch(input, init)) as FetchLike,
      store: secureStore,
      openUrl,
    });
  }
  return client;
}

export function inAppController(): InAppController {
  if (inApp === null) {
    const c = instance();
    inApp = new InAppController({
      api: {
        fetch: (request) => c.fetchInAppMessages(request),
        sendEvent: (messageId, type, buttonId) => c.trackInAppEvent(messageId, type, buttonId),
        setTag: (key, value) => c.setTags({ [key]: value }),
        requestPermission: () => c.requestPermission(),
        language: () => c.getLanguage(),
        onRegistered: (listener) => c.addRegisteredListener(listener),
      },
      store: secureStore,
      lifecycle: appStateLifecycle,
      openUrl,
      logger: c.log,
    });
  }
  return inApp;
}

/** `Pushee.inbox`: the Message Center of this device's owner (its verified user, else the device). */
export const inbox = {
  /** One page, newest first: `{ messages, nextCursor, unreadCount }`. Pass `nextCursor` as `cursor` for older messages. */
  list: (options?: PusheeInboxListOptions): Promise<PusheeInboxPage> => instance().inboxList(options),
  /** Unread messages in the whole inbox. */
  unreadCount: (): Promise<number> => instance().inboxUnreadCount(),
  /** Idempotent; resolves with the message. Does not report a push `opened` event. */
  markRead: (id: string): Promise<PusheeInboxMessage> => instance().inboxMarkRead(id),
  markUnread: (id: string): Promise<PusheeInboxMessage> => instance().inboxMarkUnread(id),
  markAllRead: (): Promise<void> => instance().inboxMarkAllRead(),
  /** Deletes the message on every device of its owner; an id that is already gone resolves too. */
  delete: (id: string): Promise<void> => instance().inboxDelete(id),
  /** Called with the unread count now (when known) and whenever it changes. */
  addUnreadCountListener: (listener: (count: number) => void): Subscription => instance().addInboxUnreadCountListener(listener),
};
