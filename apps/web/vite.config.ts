import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const apiProxyTarget = process.env.API_PROXY_TARGET ?? 'http://localhost:3000'

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // One copy of React and the query cache for the app and the shared UI package.
  resolve: { dedupe: ['react', 'react-dom', '@tanstack/react-query'] },
  server: {
    proxy: {
      // xfwd: send x-forwarded-host so the server's same-origin terminal gate sees the browser host (changeOrigin rewrites Host to the target).
      '/api': { target: apiProxyTarget, changeOrigin: true, ws: true, xfwd: true },
    },
  },
})
