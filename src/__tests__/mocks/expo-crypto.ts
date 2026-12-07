import { randomBytes, randomUUID as nodeRandomUUID } from 'node:crypto';

export function getRandomBytes(n: number): Uint8Array {
  return new Uint8Array(randomBytes(n));
}

export function randomUUID(): string {
  return nodeRandomUUID();
}
