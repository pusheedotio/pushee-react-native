import { readFileSync, writeFileSync } from 'node:fs';

import { CONTRACT_PATH, contractAvailable, FIXTURE_PATH, loadContractExamples, parseContract } from './contract/parser';

/**
 * The wire-format tests read contract-examples.json, a copy of the example blocks of
 * docs/sdk-contract.md, so they also run in the mirrored public repository. Inside the monorepo
 * this test fails when the copy is stale. Refresh it with: UPDATE_CONTRACT_FIXTURES=1 npm test
 */
const maybe = contractAvailable() ? describe : describe.skip;

maybe('contract fixture', () => {
  it('equals the example blocks of docs/sdk-contract.md', () => {
    const fresh = parseContract(readFileSync(CONTRACT_PATH, 'utf8'));
    if (process.env.UPDATE_CONTRACT_FIXTURES === '1') {
      writeFileSync(FIXTURE_PATH, JSON.stringify(fresh, null, 2) + '\n');
    }
    expect(loadContractExamples()).toEqual(fresh);
  });
});
