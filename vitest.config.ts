import { defineConfig } from 'vitest/config';
export default defineConfig({ test: { setupFiles: ['test/setup.ts'], include: ['src/**/*.test.ts'], testTimeout: 20_000 } });
