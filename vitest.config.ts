import { defineConfig } from 'vitest/config';

const integrationTests = '{apps,packages}/*/test/**/*.integration.test.ts';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['{apps,packages}/*/test/**/*.test.ts'],
          exclude: [integrationTests],
        },
      },
      {
        test: {
          name: 'integration',
          include: [integrationTests],
          testTimeout: 20_000,
          hookTimeout: 20_000,
        },
      },
    ],
  },
});
