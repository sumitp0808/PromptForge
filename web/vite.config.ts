import react from '@vitejs/plugin-react';
import { loadEnv } from 'vite';
import { defineConfig } from 'vitest/config';

export default defineConfig(({ mode }) => {
  const serverUrl = loadEnv(mode, process.cwd(), 'SERVER_URL').SERVER_URL?.trim();
  let apiBase = '/api';
  if (serverUrl) {
    const url = URL.canParse(serverUrl) ? new URL(serverUrl) : undefined;
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('SERVER_URL must be an HTTP(S) base URL without credentials, a query, or a fragment.');
    }
    apiBase = url.href.replace(/\/+$/, '');
  }

  return {
    plugins: [react()],
    define: { __API_BASE_URL__: JSON.stringify(apiBase) },
    server: {
      proxy: {
        '/api': {
          target: 'http://127.0.0.1:4000',
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/api/, ''),
        },
      },
    },
    test: { environment: 'jsdom' },
  };
});
