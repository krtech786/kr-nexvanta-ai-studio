import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const api = `http://127.0.0.1:${env.NEXVANTA_PORT || '7777'}`;

  return {
    plugins: [react()],
    server: {
      host: '127.0.0.1',
      port: 5173,
      strictPort: true,
      proxy: {
        '/api': { target: api, changeOrigin: false },
        '/preview': { target: api, changeOrigin: false },
      },
      watch: {
        ignored: ['**/data/**', '**/dist/**', '**/.git/**', '**/.nexvanta/**'],
      },
    },
    build: {
      outDir: 'dist',
      sourcemap: false,
      target: 'es2022',
      chunkSizeWarningLimit: 700,
      rollupOptions: {
        output: {
          manualChunks: {
            codemirror: [
              'codemirror',
              '@codemirror/state',
              '@codemirror/view',
              '@codemirror/theme-one-dark',
              '@codemirror/lang-javascript',
              '@codemirror/lang-html',
              '@codemirror/lang-css',
              '@codemirror/lang-json',
              '@codemirror/lang-markdown',
              '@codemirror/lang-python',
            ],
            react: ['react', 'react-dom'],
          },
        },
      },
    },
  };
});
