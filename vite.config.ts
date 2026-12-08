import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { changelogPlugin } from './scripts/changelog.mjs';

export default defineConfig({
  root: 'web',
  plugins: [react(), changelogPlugin()],
  build: {
    outDir: '../dist/public',
    emptyOutDir: false,
  },
});
