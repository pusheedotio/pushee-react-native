import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Exchange {
  method: string;
  path: string;
  /** Extra words after the path, e.g. `X-Pushee-App-Key=pk_not_a_real_key` or `state=...`. */
  modifiers: string[];
  request: unknown;
  status: number;
  response: unknown;
}

export interface ContractExamples {
  exchanges: Exchange[];
  examples: Record<string, unknown>;
}

/** The monorepo's contract, when the SDK is checked out inside it (not in the mirrored public repo). */
export const CONTRACT_PATH = join(__dirname, '..', '..', '..', '..', '..', 'docs', 'sdk-contract.md');
export const FIXTURE_PATH = join(__dirname, 'contract-examples.json');

/** Same block syntax that the server's ContractExamplesTest reads. */
export function parseContract(markdown: string): ContractExamples {
  const blocks = [...markdown.matchAll(/```(json|text) (request|response|example) ?([^\n]*)\n([\s\S]*?)```/g)];
  const exchanges: Exchange[] = [];
  const examples: Record<string, unknown> = {};
  let pending: Omit<Exchange, 'status' | 'response'> | null = null;
  for (const [, lang, kind, header, content] of blocks) {
    const body = lang === 'json' && content.trim() !== '' ? JSON.parse(content) : null;
    const words = header.trim().split(/\s+/);
    if (kind === 'example') {
      examples[words[0]] = body;
    } else if (kind === 'request') {
      pending = { method: words[0], path: words[1], modifiers: words.slice(2), request: body };
    } else if (pending !== null) {
      exchanges.push({ ...pending, status: Number(words[0]), response: body });
      pending = null;
    }
  }
  return { exchanges, examples };
}

export function loadContractExamples(): ContractExamples {
  return JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as ContractExamples;
}

export function contractAvailable(): boolean {
  return existsSync(CONTRACT_PATH);
}

export function find(examples: ContractExamples, method: string, pathPrefix: string, status: number, predicate: (e: Exchange) => boolean = () => true): Exchange {
  const hit = examples.exchanges.find((e) => e.method === method && e.path.startsWith(pathPrefix) && e.status === status && predicate(e));
  if (hit === undefined) throw new Error(`No contract example for ${method} ${pathPrefix} ${status}`);
  return hit;
}
