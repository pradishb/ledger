// @ts-expect-error The app's tsconfig leaves out Node's types; only this file runs in Node.
import { execSync } from 'node:child_process';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';

/** Short commit id, with a + when the build has uncommitted changes. Shown on the More page. */
function commit() {
  try {
    const run = (cmd: string) => execSync(cmd, { encoding: 'utf8' }).trim();
    return run('git rev-parse --short HEAD') + (run('git status --porcelain --untracked-files=no') ? '+' : '');
  } catch { return 'unknown'; }
}

export default defineConfig({
  define: { __BUILD__: JSON.stringify({ commit: commit(), time: new Date().toISOString() }) },
  resolve: { alias: { '@': '/src' } },
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['favicon.svg', 'favicon.ico', 'apple-touch-icon-180x180.png'],
      manifest: {
        name: 'Ledger',
        short_name: 'Ledger',
        description: 'Personal finance tracker',
        theme_color: '#2f6b4a',
        background_color: '#f4f5f2',
        display: 'fullscreen',
        display_override: ['fullscreen', 'standalone'],
        start_url: '/',
        icons: [
          { src: 'pwa-64x64.png', sizes: '64x64', type: 'image/png' },
          { src: 'pwa-192x192.png', sizes: '192x192', type: 'image/png' },
          { src: 'pwa-512x512.png', sizes: '512x512', type: 'image/png' },
          { src: 'maskable-icon-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,png,ico,woff2}'],
        // The Tampermonkey script is a download, not part of the app.
        globIgnores: ['**/*.user.js'],
        navigateFallback: '/index.html',
        navigateFallbackDenylist: [/\.user\.js$/],
      },
    }),
  ],
});
