import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
// The rules the built page tells the browser (scripts from this site only): scripts/vite-security-meta.mjs.
import { securityMeta } from '../../scripts/vite-security-meta.mjs';

// BASE_PATH lets the same build serve from a subfolder (GitHub Pages publishes
// each app under /<repo>/<app>/) or from a domain root, with no code change.
const base = process.env.BASE_PATH || '/';

export default defineConfig({
  base,
  plugins: [react(), securityMeta()],
  server: { port: 5174, host: true },
  // The workspace packages ship TypeScript source rather than a build step, so
  // one `vite dev` rebuilds everything without a watch-and-compile dance.
  optimizeDeps: { exclude: ['@snpos/core', '@snpos/ui'] },
  envDir: '../../',
});
