import { type ReactElement, useCallback, useMemo, useState } from 'react';
import {
  type AccessibilityActionEvent,
  ActivityIndicator,
  FlatList,
  Image,
  type ListRenderItemInfo,
  Pressable,
  RefreshControl,
  type StyleProp,
  StyleSheet,
  Text,
  type TextStyle,
  useColorScheme,
  View,
  type ViewStyle,
} from 'react-native';

import { useInbox } from './hooks';
import { formatRelativeTime } from './inbox';
import type { PusheeInboxMessage } from './types';

export interface PusheeInboxLabels {
  markAllRead: string;
  delete: string;
  empty: string;
  error: string;
  retry: string;
  loading: string;
  /** Prefix of an unread row's accessibility label. */
  unread: string;
}

const DEFAULT_LABELS: PusheeInboxLabels = {
  markAllRead: 'Mark all read',
  delete: 'Delete',
  empty: 'No messages yet.',
  error: 'The messages could not be loaded.',
  retry: 'Try again',
  loading: 'Loading messages',
  unread: 'Unread',
};

export interface PusheeInboxItemInfo {
  message: PusheeInboxMessage;
  /** Marks it read and calls `onSelect` (what a tap on the default row does). */
  select(): void;
  delete(): void;
  /** The relative time, as the default row shows it. */
  time: string;
  colorScheme: 'light' | 'dark';
}

export interface PusheeInboxProps {
  /** Called after a tapped message was marked read; navigate here (for example to `message.data?.deep_link`). */
  onSelect?: (message: PusheeInboxMessage) => void;
  /** Called when a call failed that the list could not show (marking or deleting). */
  onError?: (error: unknown) => void;
  /** Messages per page, 1 to 50 (default 20). */
  pageSize?: number;
  unreadOnly?: boolean;
  /** Show the "Mark all read" button (default true). */
  showMarkAllRead?: boolean;
  /** Show a delete button on each row (default true). */
  allowDelete?: boolean;
  /** Replaces the default row. */
  renderItem?: (info: PusheeInboxItemInfo) => ReactElement | null;
  /** Texts, for your language. */
  labels?: Partial<PusheeInboxLabels>;
  /** Formats `createdAt` (default: relative, "5 min. ago"). */
  formatTime?: (createdAt: string) => string;
  /** Overrides the system light / dark setting. */
  colorScheme?: 'light' | 'dark';
  /** The unread dot and button colour. */
  accentColor?: string;
  style?: StyleProp<ViewStyle>;
  contentContainerStyle?: StyleProp<ViewStyle>;
  itemStyle?: StyleProp<ViewStyle>;
  titleStyle?: StyleProp<TextStyle>;
  bodyStyle?: StyleProp<TextStyle>;
  timeStyle?: StyleProp<TextStyle>;
}

const PALETTE = {
  light: { background: '#ffffff', text: '#111827', muted: '#4b5563', faint: '#6b7280', separator: '#e5e7eb', unreadRow: '#f5f7ff' },
  dark: { background: '#0b0f17', text: '#f9fafb', muted: '#d1d5db', faint: '#9ca3af', separator: '#1f2937', unreadRow: '#111827' },
};

/**
 * The Message Center as a drop-in list: newest first, pull to refresh, older pages on scroll, an
 * unread dot, tap to read (then `onSelect`), delete, "Mark all read", and empty / error states.
 * Follows the system's light or dark mode. Opening a message does not report a push `opened` event.
 */
export function PusheeInbox(props: PusheeInboxProps): ReactElement {
  const system = useColorScheme();
  const scheme: 'light' | 'dark' = props.colorScheme ?? (system === 'dark' ? 'dark' : 'light');
  const colors = PALETTE[scheme];
  const accent = props.accentColor ?? (scheme === 'dark' ? '#818cf8' : '#4f46e5');
  const labels = useMemo(() => ({ ...DEFAULT_LABELS, ...props.labels }), [props.labels]);
  const inbox = useInbox({ pageSize: props.pageSize, unreadOnly: props.unreadOnly });
  const [refreshing, setRefreshing] = useState(false);
  const { onSelect, onError, formatTime } = props;

  const report = useCallback((e: unknown) => onError?.(e), [onError]);

  const select = useCallback(
    (message: PusheeInboxMessage) => {
      const done = (m: PusheeInboxMessage) => onSelect?.(m);
      if (message.read) {
        done(message);
        return;
      }
      inbox.markRead(message.id).then(
        (fresh) => done(fresh ?? { ...message, read: true }),
        (e: unknown) => {
          report(e);
          done(message);
        },
      );
    },
    [inbox, onSelect, report],
  );

  const remove = useCallback((message: PusheeInboxMessage) => void inbox.delete(message.id).catch(report), [inbox, report]);

  const onRefresh = useCallback(() => {
    setRefreshing(true);
    void inbox.refresh().finally(() => setRefreshing(false));
  }, [inbox]);

  const timeOf = useCallback((m: PusheeInboxMessage) => (formatTime !== undefined ? formatTime(m.createdAt) : formatRelativeTime(m.createdAt)), [formatTime]);

  const renderRow = ({ item }: ListRenderItemInfo<PusheeInboxMessage>): ReactElement | null => {
    const time = timeOf(item);
    if (props.renderItem !== undefined) {
      return props.renderItem({ message: item, select: () => select(item), delete: () => remove(item), time, colorScheme: scheme });
    }
    const label = [item.read ? null : labels.unread, item.title, item.body, time].filter((p) => p !== null && p !== '').join('. ');
    const allowDelete = props.allowDelete !== false;
    const onAction = (e: AccessibilityActionEvent) => {
      if (e.nativeEvent.actionName === 'delete') remove(item);
      if (e.nativeEvent.actionName === 'activate') select(item);
    };
    return (
      <View style={[styles.row, { borderBottomColor: colors.separator, backgroundColor: item.read ? colors.background : colors.unreadRow }, props.itemStyle]}>
        <Pressable
          onPress={() => select(item)}
          style={({ pressed }) => [styles.main, pressed && styles.pressed]}
          accessibilityRole="button"
          accessibilityLabel={label}
          accessibilityActions={allowDelete ? [{ name: 'activate' }, { name: 'delete', label: labels.delete }] : [{ name: 'activate' }]}
          onAccessibilityAction={onAction}
        >
          <View style={[styles.dot, { backgroundColor: item.read ? 'transparent' : accent }]} importantForAccessibility="no" accessibilityElementsHidden />
          {item.imageUrl !== null ? <Image source={{ uri: item.imageUrl }} style={styles.image} accessibilityIgnoresInvertColors accessible={false} /> : null}
          <View style={styles.text}>
            <View style={styles.titleLine}>
              <Text style={[styles.title, { color: colors.text }, !item.read && styles.titleUnread, props.titleStyle]} numberOfLines={2}>
                {item.title}
              </Text>
              <Text style={[styles.time, { color: colors.faint }, props.timeStyle]}>{time}</Text>
            </View>
            {item.body !== null ? (
              <Text style={[styles.body, { color: colors.muted }, props.bodyStyle]} numberOfLines={3}>
                {item.body}
              </Text>
            ) : null}
          </View>
        </Pressable>
        {allowDelete ? (
          <Pressable
            onPress={() => remove(item)}
            hitSlop={8}
            style={({ pressed }) => [styles.delete, pressed && styles.pressed]}
            accessibilityRole="button"
            accessibilityLabel={`${labels.delete}: ${item.title}`}
          >
            <Text style={[styles.deleteText, { color: colors.faint }]} importantForAccessibility="no">
              ✕
            </Text>
          </Pressable>
        ) : null}
      </View>
    );
  };

  const containerStyle = [styles.container, { backgroundColor: colors.background }, props.style];

  if (inbox.status === 'loading' || (inbox.status === 'idle' && inbox.messages.length === 0)) {
    return (
      <View style={[containerStyle, styles.center]}>
        <ActivityIndicator color={accent} accessibilityLabel={labels.loading} />
      </View>
    );
  }

  if (inbox.status === 'error' && inbox.messages.length === 0) {
    return (
      <View style={[containerStyle, styles.center]} accessibilityLiveRegion="polite">
        <Text style={[styles.stateText, { color: colors.muted }]} accessibilityRole="alert">
          {labels.error}
        </Text>
        <Pressable onPress={() => void inbox.refresh()} style={[styles.button, { borderColor: accent }]} accessibilityRole="button">
          <Text style={[styles.buttonText, { color: accent }]}>{labels.retry}</Text>
        </Pressable>
      </View>
    );
  }

  const unread = inbox.unreadCount ?? inbox.messages.filter((m) => !m.read).length;
  const header =
    props.showMarkAllRead !== false && inbox.messages.length > 0 ? (
      <View style={[styles.header, { borderBottomColor: colors.separator }]}>
        <Pressable
          onPress={() => void inbox.markAllRead().catch(report)}
          disabled={unread === 0}
          style={({ pressed }) => [styles.headerButton, pressed && styles.pressed]}
          accessibilityRole="button"
          accessibilityState={{ disabled: unread === 0 }}
        >
          <Text style={[styles.buttonText, { color: unread === 0 ? colors.faint : accent }]}>{labels.markAllRead}</Text>
        </Pressable>
      </View>
    ) : undefined;

  return (
    <FlatList
      style={containerStyle}
      contentContainerStyle={[inbox.messages.length === 0 && styles.grow, props.contentContainerStyle]}
      data={inbox.messages}
      keyExtractor={(m) => m.id}
      renderItem={renderRow}
      ListHeaderComponent={header}
      ListEmptyComponent={
        <View style={[styles.center, styles.grow]}>
          <Text style={[styles.stateText, { color: colors.muted }]}>{labels.empty}</Text>
        </View>
      }
      ListFooterComponent={inbox.status === 'loadingMore' ? <ActivityIndicator style={styles.footer} color={accent} accessibilityLabel={labels.loading} /> : undefined}
      onEndReached={() => void inbox.loadMore()}
      onEndReachedThreshold={0.5}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={accent} colors={[accent]} />}
    />
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 12 },
  grow: { flexGrow: 1 },
  row: { flexDirection: 'row', alignItems: 'flex-start', borderBottomWidth: StyleSheet.hairlineWidth },
  main: { flex: 1, flexDirection: 'row', alignItems: 'flex-start', paddingVertical: 12, paddingLeft: 12, gap: 10 },
  pressed: { opacity: 0.6 },
  dot: { width: 8, height: 8, borderRadius: 4, marginTop: 7 },
  image: { width: 48, height: 48, borderRadius: 8 },
  text: { flex: 1, minWidth: 0 },
  titleLine: { flexDirection: 'row', alignItems: 'baseline', gap: 8 },
  title: { flex: 1, fontSize: 15, fontWeight: '500' },
  titleUnread: { fontWeight: '700' },
  time: { fontSize: 12 },
  body: { fontSize: 14, marginTop: 2, lineHeight: 19 },
  delete: { paddingHorizontal: 14, paddingVertical: 12, minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  deleteText: { fontSize: 15 },
  header: { flexDirection: 'row', justifyContent: 'flex-end', borderBottomWidth: StyleSheet.hairlineWidth },
  headerButton: { paddingHorizontal: 16, paddingVertical: 10, minHeight: 44, justifyContent: 'center' },
  stateText: { fontSize: 15, textAlign: 'center' },
  button: { borderWidth: 1, borderRadius: 8, paddingHorizontal: 16, paddingVertical: 8, minHeight: 44, justifyContent: 'center' },
  buttonText: { fontSize: 15, fontWeight: '600' },
  footer: { paddingVertical: 16 },
});
