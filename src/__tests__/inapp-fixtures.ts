import { find, loadContractExamples } from './contract/parser';

const contract = loadContractExamples();

/** The contract's `GET .../in-app-messages` 200 example. */
export const IN_APP_LIST = find(contract, 'GET', '/api/v1/sdk/devices/{{subscriber_id}}/in-app-messages', 200).response as { messages: Record<string, unknown>[] };

/** The contract's example message with overrides (top-level fields and `content` fields). */
export function rawMessage(overrides: Record<string, unknown> = {}, content: Record<string, unknown> = {}): Record<string, unknown> {
  const base = JSON.parse(JSON.stringify(IN_APP_LIST.messages[0])) as Record<string, unknown>;
  return { ...base, id: 'm1', ...overrides, content: { ...(base.content as object), ...content } };
}
