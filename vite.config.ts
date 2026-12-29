import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const apiHost = process.env.API_HOST || '127.0.0.1';
const apiPort = process.env.API_PORT || '3052';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: `${'http'}://${apiHost}:${apiPort}`,
        // Preserve browser host for the backend same-origin check.
        changeOrigin: false,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
