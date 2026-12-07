export const requested: string[] = [];
export let moduleImpl: unknown = {};

export function setNativeModule(impl: unknown): void {
  moduleImpl = impl;
}

export function requireNativeModule<T>(name: string): T {
  requested.push(name);
  return moduleImpl as T;
}
