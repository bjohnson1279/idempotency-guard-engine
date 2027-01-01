import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    exclude: ['tests/integration/**', 'node_modules/**'],
    globals: false,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      // Separate CI jobs test these: test:dynamodb, smoke:lambda and smoke:docker.
      exclude: ['src/adapters/dynamodb.ts', 'src/lambda.ts', 'src/server.ts'],
      reporter: ['text'],
      // Just below current coverage. Raise these as tests are added.
      thresholds: { statements: 91, branches: 78, functions: 93, lines: 91 },
    },
  }
});
