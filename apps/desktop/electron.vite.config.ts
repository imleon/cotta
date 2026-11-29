import { resolve } from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'electron-vite'

// main and preload run in Node (Electron); the renderer is the shared UI in a sandboxed page with no Node access.
export default defineConfig({
  // Everything is bundled, so the packaged app carries no node_modules (and no workspace links).
  main: { build: { externalizeDeps: false, rollupOptions: { input: resolve(import.meta.dirname, 'src/main/index.ts') } } },
  preload: { build: { externalizeDeps: false, rollupOptions: { input: resolve(import.meta.dirname, 'src/preload/index.ts'), output: { format: 'cjs', entryFileNames: '[name].cjs' } } } },
  renderer: {
    root: resolve(import.meta.dirname, 'src/renderer'),
    build: { rollupOptions: { input: resolve(import.meta.dirname, 'src/renderer/index.html') } },
    plugins: [react(), tailwindcss()],
    // One copy of React and the query cache for the app and the shared UI package.
    resolve: { dedupe: ['react', 'react-dom', '@tanstack/react-query'] },
  },
})
