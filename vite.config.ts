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
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
