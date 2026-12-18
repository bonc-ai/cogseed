import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { rendererBoundary } from './rendererBoundary';

const contentSecurityPolicy = [
  "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: chat-media://output kb-file://kb kb-file://space", "font-src 'self'",
  'media-src kb-file://kb kb-file://space',
  'frame-src cogseed-plugin: chat-media://output chat-app://cid kb-file://kb kb-file://space',
  "base-uri 'none'", "form-action 'none'",
].join('; ');

export default defineConfig({
  base: './',
  // Shared contracts live outside this package and must use its Zod copy.
  resolve: { dedupe: ['zod'] },
  plugins: [react(), rendererBoundary(), {
    name: 'cogseed-renderer-content-policy',
    apply: 'build',
    transformIndexHtml: () => [{
      tag: 'meta',
      attrs: { 'http-equiv': 'Content-Security-Policy', content: contentSecurityPolicy },
      injectTo: 'head-prepend',
    }],
  }],
  build: {
    commonjsOptions: { include: [/node_modules/, /vendor\/qrcode-generator\/qrcode\.js$/] },
    outDir: 'dist',
    emptyOutDir: true,
    target: 'chrome128',
  },
});
