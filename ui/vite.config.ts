import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3000',
        // Preserve the browser-facing Host for the API same-origin mutation guard.
        changeOrigin: false
      }
    }
  },
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'vendor-react', test: /\/node_modules\/(react|react-dom|scheduler)\// },
            { name: 'vendor-astryx', test: /\/node_modules\/(@astryxdesign|@stylexjs)\// },
            { name: 'public-funnel', test: /\/ui\/src\/marketing\// },
            { name: 'vendor-radix', test: /\/node_modules\/(@radix-ui|@floating-ui)\// },
          ],
        },
      },
    },
  },
});
