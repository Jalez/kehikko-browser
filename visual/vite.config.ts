import { resolve } from 'node:path'

import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

/**
 * Builds the fixture page `shoot.mjs` photographs (`.github/workflows/visual.yml`) with the module's own React,
 * Tailwind and theme, and none of its doors: the page is static, so nothing registers, listens or asks a host.
 *
 * Rooted at the module, as its own build is, with `visual/index.html` as the page: Tailwind finds the classes it
 * generates under the root, and a root of `visual/` left every class in `src/` out — the canvas had no height and
 * the pictures showed an unstyled page.
 *
 *   bunx vite build --config visual/vite.config.ts     # writes visual/out/, the page at visual/out/visual/index.html
 */
const module = resolve(import.meta.dirname, '..')

export default defineConfig({
  root: module,
  base: './',
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@': resolve(module, 'src') } },
  build: {
    outDir: resolve(import.meta.dirname, 'out'),
    emptyOutDir: true,
    rollupOptions: { input: resolve(import.meta.dirname, 'index.html') },
  },
})
