// Compiles the web app's stylesheet for the design system. Run by ../build.mjs.
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';

const here = (path) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  // Tailwind scans from the root, so this picks up every class the app uses.
  root: here('../../packages/web/src'),
  publicDir: false,
  logLevel: 'warn',
  plugins: [tailwindcss()],
  build: {
    outDir: here('dist/css'),
    emptyOutDir: true,
    cssMinify: false,
    rollupOptions: {
      input: here('styles.css'),
      output: { assetFileNames: '[name][extname]' },
    },
  },
});
