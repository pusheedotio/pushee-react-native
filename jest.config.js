/** @type {import('jest').Config} */
module.exports = {
  testEnvironment: 'node',
  roots: ['<rootDir>/src', '<rootDir>/plugin/src'],
  testMatch: ['**/__tests__/**/*.test.ts'],
  transform: {
    '^.+\\.ts$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.test.json' }],
  },
  // The Expo packages need their native halves; unit tests run in Node with in-memory stand-ins.
  moduleNameMapper: {
    '^expo-crypto$': '<rootDir>/src/__tests__/mocks/expo-crypto.ts',
    '^expo-secure-store$': '<rootDir>/src/__tests__/mocks/expo-secure-store.ts',
    '^expo-modules-core$': '<rootDir>/src/__tests__/mocks/expo-modules-core.ts',
  },
  clearMocks: true,
};
