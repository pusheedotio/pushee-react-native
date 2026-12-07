import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';

import { type InboxState, InboxStore, type InboxStoreOptions } from './inbox-store';
import { inbox, instance } from './instance';
import type { PusheeInboxMessage } from './types';

/**
 * The inbox's unread count for a badge: 0 until the server answered, then kept current (on
 * foreground, when a push arrives, after reads and deletes). Call `Pushee.init()` first.
 */
export function useInboxUnreadCount(): number {
  const [count, setCount] = useState<number>(() => instance().getInboxUnreadCount() ?? 0);
  useEffect(() => {
    const subscription = instance().addInboxUnreadCountListener(setCount);
    instance().refreshUnreadCount();
    return () => subscription.remove();
  }, []);
  return count;
}

export interface UseInboxResult extends InboxState {
  refresh(): Promise<void>;
  loadMore(): Promise<void>;
  markRead(id: string): Promise<PusheeInboxMessage | null>;
  markUnread(id: string): Promise<PusheeInboxMessage | null>;
  markAllRead(): Promise<void>;
  delete(id: string): Promise<void>;
}

/**
 * The inbox as React state: loads the first page on mount, pages with `loadMore()`, and updates
 * read / unread / delete optimistically. Reloads when the unread count changes elsewhere (a new
 * push, another device of the same user).
 */
export function useInbox(options: InboxStoreOptions = {}): UseInboxResult {
  const { pageSize, unreadOnly } = options;
  const store = useMemo(() => new InboxStore(inbox, { pageSize, unreadOnly }), [pageSize, unreadOnly]);
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);

  useEffect(() => {
    void store.refresh();
    const subscription = instance().addInboxUnreadCountListener((count) => store.syncUnreadCount(count));
    return () => subscription.remove();
  }, [store]);

  const actions = useMemo(
    () => ({
      refresh: () => store.refresh(),
      loadMore: () => store.loadMore(),
      markRead: (id: string) => store.markRead(id),
      markUnread: (id: string) => store.markUnread(id),
      markAllRead: () => store.markAllRead(),
      delete: (id: string) => store.delete(id),
    }),
    [store],
  );
  return { ...state, ...actions };
}
