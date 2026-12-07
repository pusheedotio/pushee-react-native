import { Pushee, type PusheeNotification } from '@pushee/react-native-expo';
import { StatusBar } from 'expo-status-bar';
import { useEffect, useState } from 'react';
import { Button, Linking, SafeAreaView, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

export default function App() {
  const [subscriberId, setSubscriberId] = useState<string | null>(Pushee.getSubscriberId());
  const [externalId, setExternalId] = useState('user-42');
  const [log, setLog] = useState<string[]>([]);
  const add = (line: string) => setLog((l) => [`${new Date().toLocaleTimeString()} ${line}`, ...l].slice(0, 30));

  useEffect(() => {
    const received = Pushee.addNotificationReceivedListener((n: PusheeNotification) => add(`received: ${n.title ?? '(no title)'}`));
    const opened = Pushee.addNotificationOpenedListener(({ notification, actionId }) => {
      add(`opened: ${notification.title ?? notification.notificationId}${actionId ? ` via ${actionId}` : ''}`);
      // `deep_link` is the example's own data key, not a Pushee field.
      const link = notification.data.deep_link;
      if (link) void Linking.openURL(link).catch(() => add(`cannot open ${link}`));
    });
    void Pushee.flush().then(() => setSubscriberId(Pushee.getSubscriberId()));
    return () => {
      received.remove();
      opened.remove();
    };
  }, []);

  const run = (label: string, fn: () => Promise<unknown>) => async () => {
    try {
      const result = await fn();
      add(`${label}: ${JSON.stringify(result) ?? 'ok'}`);
    } catch (e) {
      add(`${label} failed: ${(e as Error).message}`);
    }
    setSubscriberId(Pushee.getSubscriberId());
  };

  return (
    <SafeAreaView style={styles.root}>
      <StatusBar style="auto" />
      <ScrollView contentContainerStyle={styles.content}>
        <Text style={styles.title}>Pushee example</Text>
        <Text>Subscriber: {subscriberId ?? 'not registered yet'}</Text>

        <Button title="Ask for notification permission" onPress={run('permission', () => Pushee.requestPermission())} />

        <View style={styles.row}>
          <TextInput style={styles.input} value={externalId} onChangeText={setExternalId} autoCapitalize="none" />
          <Button title="Log in" onPress={run('login', () => Pushee.login(externalId))} />
          <Button title="Log out" onPress={run('logout', () => Pushee.logout({ removeTags: ['plan'] }))} />
        </View>

        <Button title="Tag plan=pro, level=7" onPress={run('tags', () => Pushee.setTags({ plan: 'pro', level: 7 }))} />
        <Button title="Remove tag plan" onPress={run('removeTags', () => Pushee.removeTags(['plan']))} />

        <Text style={styles.subtitle}>Events</Text>
        {log.map((line, i) => (
          <Text key={i} style={styles.log}>
            {line}
          </Text>
        ))}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  content: { padding: 20, gap: 12 },
  title: { fontSize: 22, fontWeight: '600' },
  subtitle: { fontSize: 16, fontWeight: '600', marginTop: 12 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  input: { flex: 1, borderWidth: StyleSheet.hairlineWidth, borderRadius: 6, padding: 8 },
  log: { fontFamily: 'Menlo', fontSize: 12 },
});
