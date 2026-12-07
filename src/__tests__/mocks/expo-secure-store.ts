export const AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY = 1;
export type SecureStoreOptions = Record<string, unknown>;

export const items = new Map<string, string>();
export const calls: { op: 'get' | 'set' | 'delete'; key: string; options: SecureStoreOptions | undefined }[] = [];

export async function getItemAsync(key: string, options?: SecureStoreOptions): Promise<string | null> {
  calls.push({ op: 'get', key, options });
  return items.get(key) ?? null;
}

export async function setItemAsync(key: string, value: string, options?: SecureStoreOptions): Promise<void> {
  calls.push({ op: 'set', key, options });
  items.set(key, value);
}

export async function deleteItemAsync(key: string, options?: SecureStoreOptions): Promise<void> {
  calls.push({ op: 'delete', key, options });
  items.delete(key);
}
