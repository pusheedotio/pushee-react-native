import { PusheeError } from './errors';
import { INBOX_DEFAULT_LIMIT } from './inbox';
import type { PusheeInboxListOptions, PusheeInboxMessage, PusheeInboxPage } from './types';

/** The inbox calls the store needs (`Pushee.inbox`, or a fake in tests). */
export interface InboxApi {
  list(options?: PusheeInboxListOptions): Promise<PusheeInboxPage>;
  markRead(id: string): Promise<PusheeInboxMessage>;
  markUnread(id: string): Promise<PusheeInboxMessage>;
  markAllRead(): Promise<void>;
  delete(id: string): Promise<void>;
}

export type InboxStatus = 'idle' | 'loading' | 'refreshing' | 'loadingMore' | 'ready' | 'error';

export interface InboxState {
  /** Newest first, without duplicates. */
  messages: PusheeInboxMessage[];
  /** Unread messages in the whole inbox; `null` before the first page arrived. */
  unreadCount: number | null;
  /** `loading`: first load with nothing shown; `refreshing`: pull-to-refresh; `loadingMore`: next page. */
  status: InboxStatus;
  /** The last error of a load (shown as the error state when there are no messages). */
  error: PusheeError | null;
  /** Another (older) page exists. */
  hasMore: boolean;
}

export interface InboxStoreOptions {
  pageSize?: number;
  unreadOnly?: boolean;
}

type Listener = () => void;

function asPusheeError(e: unknown): PusheeError {
  return e instanceof PusheeError ? e : new PusheeError('request_failed', 'The inbox could not be loaded.');
}

/**
 * The state behind `useInbox()` and `<PusheeInbox />`, without React: paging by cursor, refresh,
 * and optimistic read / unread / delete that roll back when the server refuses. A refresh makes
 * the answers of older loads stale (they are dropped), so a slow page never overwrites newer data.
 */
export class InboxStore {
  private state: InboxState = { messages: [], unreadCount: null, status: 'idle', error: null, hasMore: false };
  private cursor: string | null = null;
  private generation = 0;
  private readonly listeners = new Set<Listener>();
  private readonly pageSize: number;
  private readonly unreadOnly: boolean;

  constructor(
    private readonly api: InboxApi,
    options: InboxStoreOptions = {},
  ) {
    this.pageSize = options.pageSize ?? INBOX_DEFAULT_LIMIT;
    this.unreadOnly = options.unreadOnly === true;
  }

  getState = (): InboxState => this.state;

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Loads the first page again (the initial load, pull-to-refresh, the error state's retry). */
  async refresh(): Promise<void> {
    const generation = ++this.generation;
    this.set({ status: this.state.messages.length === 0 && this.state.unreadCount === null ? 'loading' : 'refreshing', error: null });
    try {
      const page = await this.api.list({ limit: this.pageSize, unreadOnly: this.unreadOnly });
      if (generation !== this.generation) return;
      this.cursor = page.nextCursor;
      this.set({ messages: dedupe(page.messages), unreadCount: page.unreadCount, status: 'ready', hasMore: page.nextCursor !== null, error: null });
    } catch (e) {
      if (generation !== this.generation) return;
      this.set({ status: 'error', error: asPusheeError(e) });
    }
  }

  /** Loads the next page (FlatList `onEndReached`); does nothing while loading or on the last page. */
  async loadMore(): Promise<void> {
    if (this.cursor === null || this.state.status !== 'ready') return;
    const generation = this.generation;
    const cursor = this.cursor;
    this.set({ status: 'loadingMore' });
    try {
      const page = await this.api.list({ limit: this.pageSize, cursor, unreadOnly: this.unreadOnly });
      if (generation !== this.generation) return;
      this.cursor = page.nextCursor;
      this.set({
        messages: dedupe([...this.state.messages, ...page.messages]),
        unreadCount: page.unreadCount,
        status: 'ready',
        hasMore: page.nextCursor !== null,
      });
    } catch (e) {
      if (generation !== this.generation) return;
      // The loaded messages stay; scrolling to the end again retries.
      this.set({ status: 'ready', error: asPusheeError(e) });
    }
  }

  /** Marks a message read (optimistically). Resolves with the message as the server has it. */
  markRead(id: string): Promise<PusheeInboxMessage | null> {
    return this.mark(id, true);
  }

  markUnread(id: string): Promise<PusheeInboxMessage | null> {
    return this.mark(id, false);
  }

  /** Marks everything read (optimistically); restores the previous state when the call fails. */
  async markAllRead(): Promise<void> {
    const before = this.state;
    const readAt = new Date().toISOString();
    this.set({ messages: before.messages.map((m) => (m.read ? m : { ...m, read: true, readAt })), unreadCount: 0 });
    try {
      await this.api.markAllRead();
    } catch (e) {
      this.set({ messages: before.messages, unreadCount: before.unreadCount });
      throw e;
    }
  }

  /** Removes a message (optimistically); puts it back when the call fails (a 404 is a success). */
  async delete(id: string): Promise<void> {
    const before = this.state;
    const removed = before.messages.find((m) => m.id === id);
    if (removed === undefined) return;
    this.set({
      messages: before.messages.filter((m) => m.id !== id),
      unreadCount: before.unreadCount !== null && !removed.read ? Math.max(0, before.unreadCount - 1) : before.unreadCount,
    });
    try {
      await this.api.delete(id);
    } catch (e) {
      // Put it back where it was, unless a refresh replaced the list in the meantime.
      if (this.state.messages.every((m) => m.id !== id)) {
        const index = before.messages.indexOf(removed);
        const messages = [...this.state.messages];
        messages.splice(Math.min(index, messages.length), 0, removed);
        this.set({ messages, unreadCount: this.state.unreadCount !== null && !removed.read ? this.state.unreadCount + 1 : this.state.unreadCount });
      }
      throw e;
    }
  }

  /** The server's unread count changed elsewhere (another device, a new push): reload when it differs. */
  syncUnreadCount(count: number): void {
    if (this.state.status !== 'ready' || this.state.unreadCount === null || count === this.state.unreadCount) return;
    void this.refresh();
  }

  private async mark(id: string, read: boolean): Promise<PusheeInboxMessage | null> {
    const current = this.state.messages.find((m) => m.id === id);
    if (current !== undefined && current.read !== read) {
      this.replace({ ...current, read, readAt: read ? new Date().toISOString() : null }, read ? -1 : 1);
    }
    try {
      const fresh = await (read ? this.api.markRead(id) : this.api.markUnread(id));
      const now = this.state.messages.find((m) => m.id === id);
      if (now !== undefined) this.replace(fresh, 0);
      return fresh;
    } catch (e) {
      if (current !== undefined && current.read !== read) {
        const now = this.state.messages.find((m) => m.id === id);
        if (now !== undefined) this.replace({ ...now, read: current.read, readAt: current.readAt }, read ? 1 : -1);
      }
      // 404: deleted on another device or expired. It disappears here too.
      if (e instanceof PusheeError && e.status === 404) {
        const now = this.state.messages.find((m) => m.id === id);
        this.set({
          messages: this.state.messages.filter((m) => m.id !== id),
          unreadCount: now !== undefined && !now.read && this.state.unreadCount !== null ? Math.max(0, this.state.unreadCount - 1) : this.state.unreadCount,
        });
        return null;
      }
      throw e;
    }
  }

  private replace(message: PusheeInboxMessage, unreadDelta: number): void {
    const count = this.state.unreadCount;
    this.set({
      messages: this.state.messages.map((m) => (m.id === message.id ? message : m)),
      unreadCount: count === null ? null : Math.max(0, count + unreadDelta),
    });
  }

  private set(patch: Partial<InboxState>): void {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((l) => {
      try {
        l();
      } catch {
        // a subscriber's error is not the store's
      }
    });
  }
}

function dedupe(messages: PusheeInboxMessage[]): PusheeInboxMessage[] {
  const seen = new Set<string>();
  return messages.filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)));
}
