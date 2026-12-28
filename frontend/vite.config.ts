import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { previewMockPlugin } from './vite-preview-mock'

const proxyTarget = process.env.VITE_PROXY_TARGET || 'http://localhost:3000'
const usePreviewMock = process.env.VITE_PREVIEW_MOCK === '1'

export default defineConfig({
  plugins: [react(), tailwindcss(), ...(usePreviewMock ? [previewMockPlugin()] : [])],
  build: {
    rollupOptions: {
      output: {
        manualChunks: {
          'vendor-react': ['react', 'react-dom', 'react-router-dom'],
          'vendor-firebase': ['firebase/app', 'firebase/auth'],
          'vendor-query': ['@tanstack/react-query', 'axios'],
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: proxyTarget,
        changeOrigin: true,
        headers: { 'X-Forwarded-Proto': 'https' },
      },
      '/graphql': {
        target: proxyTarget,
        changeOrigin: true,
        headers: { 'X-Forwarded-Proto': 'https' },
      },
    },
  },
})
