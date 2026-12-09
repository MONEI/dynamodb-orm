import {defineConfig} from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/*.test.ts'],
    setupFiles: ['../dynamodb-orm/tests/setup/block-network.ts'],
    // Each run builds a TypeScript program over the fixtures.
    testTimeout: 60_000
  }
});
