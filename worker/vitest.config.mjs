// Keep the Worker's tests self-contained: without this, Vite walks up to the
// website's postcss.config.js and fails when the site's deps aren't installed.
import { defineConfig } from 'vitest/config';

export default defineConfig({
  css: { postcss: {} },
  test: { include: ['test/**/*.test.ts'] },
});
