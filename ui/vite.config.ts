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
      // The merchant cockpit (ui/merchant.html) is served by the Salla host, not the owner dashboard.
      input: {
        main: fileURLToPath(new URL('./index.html', import.meta.url)),
        merchant: fileURLToPath(new URL('./merchant.html', import.meta.url)),
      },
      output: {
        codeSplitting: {
          groups: [
            { name: 'vendor-react', test: /\/node_modules\/(react|react-dom|scheduler)\// },
            { name: 'public-funnel', test: /\/ui\/src\/marketing\// },
            { name: 'vendor-radix', test: /\/node_modules\/(@radix-ui|@floating-ui)\// },
          ],
        },
      },
    },
  },
});
