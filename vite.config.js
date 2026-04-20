import { defineConfig } from 'vite';
import webExtension from 'vite-plugin-web-extension';
import { resolve } from 'path';

export default defineConfig({
  root: 'src',
  publicDir: 'public',
  build: {
    outDir: '../dist',
    emptyOutDir: true,
  },
  plugins: [
    webExtension({
      manifest: 'manifest.json',
      additionalInputs: [
        'app/app.html',
        'offscreen/offscreen.html',
        'options/options.html',
        'content/media-monitor.js',
        'content/floating-ui.js'
      ]
    }),
  ],
});
