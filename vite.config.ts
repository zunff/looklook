import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import type { Plugin } from 'vite';

const here = dirname(fileURLToPath(import.meta.url));
const apiTarget = process.env.API_TARGET ?? 'http://127.0.0.1:3000';

/**
 * 现有模块沿用 NodeNext 的写法互相 import（`./rtc.js`）。
 * 这些文件在源码里叫 .ts / .tsx，Vite 默认不会把 .js 映射回去，这里补上。
 */
function tsFromJs(): Plugin {
  return {
    name: 'looklook-ts-from-js',
    enforce: 'pre',
    resolveId(source, importer) {
      if (!importer || !source.startsWith('.') || !source.endsWith('.js')) return null;
      const base = resolve(dirname(importer.split('?')[0] ?? ''), source.replace(/\.js$/, ''));
      for (const candidate of [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`]) {
        if (existsSync(candidate)) return candidate;
      }
      return null;
    },
  };
}

/** 开发服务器上把页面路由改写成多页入口，和线上 Node 端的行为保持一致 */
function pageRoutes(): Plugin {
  return {
    name: 'looklook-page-routes',
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        const url = req.url ?? '';
        if (url === '/host' || url === '/host/') req.url = '/host.html';
        else if (url === '/account' || url === '/account/') req.url = '/account.html';
        else if (url.startsWith('/w/')) req.url = '/watch.html';
        next();
      });
    },
  };
}

export default defineConfig({
  root: resolve(here, 'src/app'),
  publicDir: resolve(here, 'public'),
  plugins: [tsFromJs(), react(), tailwindcss(), pageRoutes()],
  resolve: {
    alias: { '@': resolve(here, 'src') },
  },
  build: {
    outDir: resolve(here, 'dist/public'),
    emptyOutDir: true,
    target: 'es2022',
    sourcemap: false,
    rollupOptions: {
      input: {
        index: resolve(here, 'src/app/index.html'),
        host: resolve(here, 'src/app/host.html'),
        watch: resolve(here, 'src/app/watch.html'),
        account: resolve(here, 'src/app/account.html'),
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: apiTarget, changeOrigin: true },
      '/signal': { target: apiTarget, ws: true, changeOrigin: true },
    },
  },
});