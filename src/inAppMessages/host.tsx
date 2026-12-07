import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { Image, Modal, PanResponder, Pressable, ScrollView, StyleSheet, Text, useColorScheme, View } from 'react-native';

import { inAppController } from '../instance';
import type { PresentedMessage } from './controller';
import type { InAppColors, InAppContent } from './types';

export interface PusheeInAppMessageHostProps {
  /** Your app. Without children, render the host as the LAST child of a full-screen root view. */
  children?: ReactNode;
  /** Safe-area insets (e.g. from react-native-safe-area-context's `useSafeAreaInsets()`). */
  insets?: { top?: number; bottom?: number; left?: number; right?: number };
}

interface Insets {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

/**
 * Shows Pushee in-app messages. Mount it once, near the root:
 * `<PusheeInAppMessageHost insets={useSafeAreaInsets()}><App /></PusheeInAppMessageHost>`.
 * Banners are drawn in an overlay that lets touches through to the app; modal, card and fullscreen
 * use React Native's `Modal`.
 */
export function PusheeInAppMessageHost({ children, insets }: PusheeInAppMessageHostProps) {
  const [presented, setPresented] = useState<PresentedMessage | null>(null);

  useEffect(() => {
    const subscription = inAppController().attachPresenter({
      present: (p) => setPresented(p),
      dismiss: () => setPresented(null),
    });
    return () => subscription.remove();
  }, []);

  const pad: Insets = { top: insets?.top ?? 0, bottom: insets?.bottom ?? 0, left: insets?.left ?? 0, right: insets?.right ?? 0 };
  const overlay = presented === null ? null : <MessageView key={presented.message.id} presented={presented} insets={pad} />;
  if (children === undefined) return overlay;
  return (
    <View style={styles.fill}>
      {children}
      {overlay}
    </View>
  );
}

function MessageView({ presented, insets }: { presented: PresentedMessage; insets: Insets }) {
  const scheme = useColorScheme();
  const { content } = presented.message;
  const colors = scheme === 'dark' && content.darkColors !== null ? content.darkColors : content.colors;
  const { onDismiss } = presented;

  switch (content.layout) {
    case 'banner_top':
    case 'banner_bottom':
      return <Banner presented={presented} colors={colors} insets={insets} />;
    case 'fullscreen':
      return (
        <Modal visible animationType="slide" statusBarTranslucent onRequestClose={onDismiss}>
          <View style={[styles.fill, { backgroundColor: colors.background, paddingTop: insets.top, paddingBottom: insets.bottom, paddingLeft: insets.left, paddingRight: insets.right }]}>
            <ScrollView contentContainerStyle={styles.fullscreenContent}>
              <Body presented={presented} colors={colors} imageHeight={260} />
            </ScrollView>
            {content.closeButton ? <CloseButton color={colors.text} onPress={onDismiss} style={{ top: 8, right: 8 }} /> : null}
          </View>
        </Modal>
      );
    case 'modal':
    case 'card': {
      const card = content.layout === 'card';
      return (
        <Modal visible transparent animationType={card ? 'slide' : 'fade'} statusBarTranslucent onRequestClose={onDismiss}>
          <View
            style={[
              styles.fill,
              {
                backgroundColor: colors.overlay,
                justifyContent: card ? 'flex-end' : 'center',
                paddingTop: insets.top + 24,
                paddingBottom: insets.bottom + (card ? 12 : 24),
                paddingLeft: insets.left + (card ? 12 : 24),
                paddingRight: insets.right + (card ? 12 : 24),
              },
            ]}
          >
            {/* A tap outside the message dismisses it. */}
            <Pressable style={StyleSheet.absoluteFill} onPress={onDismiss} accessibilityLabel="Dismiss" />
            <View style={[styles.panel, { backgroundColor: colors.background }]}>
              <ScrollView bounces={false}>
                <Body presented={presented} colors={colors} imageHeight={card ? 140 : 180} />
              </ScrollView>
              {content.closeButton ? <CloseButton color={colors.text} onPress={onDismiss} style={{ top: 4, right: 4 }} /> : null}
            </View>
          </View>
        </Modal>
      );
    }
  }
}

function Banner({ presented, colors, insets }: { presented: PresentedMessage; colors: InAppColors; insets: Insets }) {
  const { content } = presented.message;
  const top = content.layout === 'banner_top';
  const { onDismiss } = presented;
  // A swipe towards the screen edge the banner sits at dismisses it.
  const responder = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_, g) => Math.abs(g.dy) > 8 && Math.abs(g.dy) > Math.abs(g.dx),
        onPanResponderRelease: (_, g) => {
          if ((top && g.dy < -30) || (!top && g.dy > 30)) onDismiss();
        },
      }),
    [top, onDismiss],
  );

  return (
    <View
      style={[
        StyleSheet.absoluteFill,
        {
          pointerEvents: 'box-none',
          justifyContent: top ? 'flex-start' : 'flex-end',
          paddingTop: insets.top + 8,
          paddingBottom: insets.bottom + 8,
          paddingLeft: insets.left + 12,
          paddingRight: insets.right + 12,
        },
      ]}
    >
      <View {...responder.panHandlers} style={[styles.panel, styles.banner, { backgroundColor: colors.background }]} accessibilityRole="alert">
        <View style={styles.bannerRow}>
          {content.imageUrl !== null ? <Image source={{ uri: content.imageUrl }} style={styles.bannerImage} resizeMode="cover" accessibilityIgnoresInvertColors /> : null}
          <View style={styles.bannerText}>
            <Texts content={content} colors={colors} />
          </View>
          {content.closeButton ? <CloseButton color={colors.text} onPress={onDismiss} /> : null}
        </View>
        <Buttons presented={presented} colors={colors} />
      </View>
    </View>
  );
}

function Body({ presented, colors, imageHeight }: { presented: PresentedMessage; colors: InAppColors; imageHeight: number }) {
  const { content } = presented.message;
  return (
    <View>
      {content.imageUrl !== null ? (
        <Image source={{ uri: content.imageUrl }} style={[styles.image, { height: imageHeight }]} resizeMode="cover" accessibilityIgnoresInvertColors />
      ) : null}
      <View style={styles.body}>
        <Texts content={content} colors={colors} />
        <Buttons presented={presented} colors={colors} />
      </View>
    </View>
  );
}

function Texts({ content, colors }: { content: InAppContent; colors: InAppColors }) {
  return (
    <>
      {content.title !== null ? (
        <Text style={[styles.title, { color: colors.text }]} accessibilityRole="header">
          {content.title}
        </Text>
      ) : null}
      {content.body !== null ? <Text style={[styles.text, { color: colors.text }]}>{content.body}</Text> : null}
    </>
  );
}

function Buttons({ presented, colors }: { presented: PresentedMessage; colors: InAppColors }) {
  const { buttons } = presented.message.content;
  if (buttons.length === 0) return null;
  return (
    <View style={styles.buttons}>
      {buttons.map((b) => {
        const primary = b.style === 'primary';
        return (
          <Pressable
            key={b.id}
            accessibilityRole="button"
            onPress={() => presented.onButton(b.id)}
            style={({ pressed }) => [
              styles.button,
              primary ? { backgroundColor: colors.buttonBackground } : { borderColor: colors.buttonBackground, borderWidth: StyleSheet.hairlineWidth * 2 },
              pressed ? styles.pressed : null,
            ]}
          >
            <Text style={[styles.buttonLabel, { color: primary ? colors.buttonText : colors.text }]} numberOfLines={1}>
              {b.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function CloseButton({ color, onPress, style }: { color: string; onPress: () => void; style?: { top: number; right: number } }) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel="Close"
      hitSlop={12}
      style={({ pressed }) => [style !== undefined ? [styles.closeAbsolute, style] : styles.close, pressed ? styles.pressed : null]}
    >
      <Text style={[styles.closeLabel, { color }]}>×</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  fullscreenContent: { flexGrow: 1, justifyContent: 'center', paddingVertical: 48 },
  panel: {
    borderRadius: 16,
    overflow: 'hidden',
    maxHeight: '100%',
    shadowColor: '#000000',
    shadowOpacity: 0.2,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 4 },
    elevation: 8,
  },
  banner: { padding: 12, overflow: 'visible' },
  bannerRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  bannerImage: { width: 48, height: 48, borderRadius: 8 },
  bannerText: { flex: 1, gap: 2 },
  image: { width: '100%' },
  body: { padding: 20, gap: 8 },
  title: { fontSize: 18, fontWeight: '600' },
  text: { fontSize: 15, lineHeight: 21 },
  buttons: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 8 },
  button: { flexGrow: 1, minHeight: 44, borderRadius: 10, paddingHorizontal: 16, alignItems: 'center', justifyContent: 'center' },
  buttonLabel: { fontSize: 15, fontWeight: '600' },
  pressed: { opacity: 0.6 },
  close: { width: 32, height: 32, alignItems: 'center', justifyContent: 'center' },
  closeAbsolute: { position: 'absolute', width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },
  closeLabel: { fontSize: 24, lineHeight: 26 },
});
