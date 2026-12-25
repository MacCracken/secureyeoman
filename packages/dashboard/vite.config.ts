import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import { readdirSync, readFileSync } from 'fs';
import { createRequire } from 'module';
import { dirname, resolve } from 'path';

/**
 * Serves the drawing fonts of Excalidraw at /excalidraw/fonts/, where ExcalidrawEditorLazy.tsx
 * tells it to look. They are not imported by its code, so Vite does not know about them.
 */
function excalidrawFonts(): Plugin {
  const entry = createRequire(import.meta.url).resolve('@excalidraw/excalidraw');
  const fonts = resolve(dirname(entry), 'fonts');
  return {
    name: 'excalidraw-fonts',
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        req.url = req.url?.replace(/^\/excalidraw\/fonts\//, `/@fs/${fonts}/`);
        next();
      });
    },
    generateBundle() {
      for (const file of readdirSync(fonts, { recursive: true, encoding: 'utf8' })) {
        if (!file.endsWith('.woff2')) continue;
        this.emitFile({
          type: 'asset',
          fileName: `excalidraw/fonts/${file.replaceAll('\\', '/')}`,
          source: readFileSync(resolve(fonts, file)),
        });
      }
    },
  };
}

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => {
  const env = { ...loadEnv(mode, resolve(import.meta.dirname, '../..'), ''), ...process.env };
  const GATEWAY_URL = env.VITE_GATEWAY_URL || 'http://127.0.0.1:18789';

  // Derive allowed hosts from SECUREYEOMAN_EXTERNAL_URL if VITE_ALLOWED_HOSTS not set
  let allowedHosts: string[] = [];
  if (env.VITE_ALLOWED_HOSTS) {
    allowedHosts = env.VITE_ALLOWED_HOSTS.split(',');
  } else if (env.SECUREYEOMAN_EXTERNAL_URL) {
    try {
      allowedHosts = [new URL(env.SECUREYEOMAN_EXTERNAL_URL).hostname];
    } catch {
      // Invalid URL — skip
    }
  }

  return {
    plugins: [
      react(),
      excalidrawFonts(),
      VitePWA({
        registerType: 'prompt',
        includeAssets: ['favicon.svg'],
        manifest: false, // Use public/manifest.webmanifest
        workbox: {
          globPatterns: ['**/*.{js,css,html,svg,png,woff2}'],
          // Xiaolai, the font for Chinese text in drawings, is 13 MB in 200 parts, of which a
          // drawing needs a few.
          globIgnores: ['excalidraw/fonts/Xiaolai/**'],
          maximumFileSizeToCacheInBytes: 8 * 1024 * 1024, // 8 MB — Monaco workers are ~7 MB
          // Only the app itself is cached. API answers hold the user's data and always come from
          // the server.
          navigateFallback: '/index.html',
          navigateFallbackDenylist: [/^\/api\//, /^\/ws/, /^\/health/, /^\/prom/],
        },
      }),
    ],
    resolve: {
      alias: {
        '@': resolve(import.meta.dirname, './src'),
      },
      dedupe: ['react', 'react-dom', '@tanstack/react-virtual'],
    },
    optimizeDeps: {
      include: [
        'monaco-editor',
        '@tanstack/react-virtual',
        '@tanstack/virtual-core',
        '@excalidraw/excalidraw',
      ],
    },
    server: {
      // Bind to all interfaces for external access
      host: env.VITE_HOST || '0.0.0.0',
      port: 3000,
      strictPort: true,
      allowedHosts,
      watch: {
        // Required for file change detection inside Docker containers
        usePolling: true,
        interval: 300,
      },
      https: (() => {
        // Explicit VITE_TLS_* vars take precedence, then derive from TLS_CERT_PATH (strip /app/ container prefix)
        const cert = env.VITE_TLS_CERT || (env.TLS_CERT_PATH ?? '').replace(/^\/app\//, '');
        const key = env.VITE_TLS_KEY || (env.TLS_KEY_PATH ?? '').replace(/^\/app\//, '');
        return cert && key
          ? {
              cert: resolve(import.meta.dirname, '../..', cert),
              key: resolve(import.meta.dirname, '../..', key),
            }
          : undefined;
      })(),
      // Proxy API requests to the gateway
      proxy: {
        '/api': {
          target: GATEWAY_URL,
          changeOrigin: true,
          secure: false,
          configure: (proxy) => {
            proxy.on('error', (err, _req, res) => {
              // eslint-disable-next-line no-console
              console.error('[vite proxy /api] error:', err.message);
              if ('writeHead' in res && !res.headersSent) {
                res.writeHead(502, {
                  'Content-Type': 'application/json',
                });
                res.end(JSON.stringify({ error: `Proxy error: ${err.message}` }));
              }
            });
          },
        },
        '/terminal': {
          target: `${GATEWAY_URL}/api/v1/terminal`,
          changeOrigin: true,
          secure: false,
          rewrite: (path) => path.replace(/^\/terminal/, ''),
        },
        '/health': {
          target: GATEWAY_URL,
          changeOrigin: true,
          secure: false,
        },
        '/prom': {
          target: GATEWAY_URL,
          changeOrigin: true,
          secure: false,
        },
        '/ws': {
          target: GATEWAY_URL.replace('https', 'wss').replace('http', 'ws'),
          ws: true,
          secure: false,
          configure: (proxy) => {
            // Suppress transient ECONNREFUSED / ENOTFOUND errors that occur while
            // the core container is starting up or being recreated.  Any other
            // error (unexpected protocol issues, etc.) is still logged.
            proxy.on('error', (err) => {
              const code = (err as NodeJS.ErrnoException).code ?? '';
              if (!['ECONNREFUSED', 'ENOTFOUND', 'ECONNRESET'].includes(code)) {
                // eslint-disable-next-line no-console
                console.error('[vite proxy /ws] error:', err.message);
              }
            });
          },
        },
      },
    },
    preview: {
      host: '127.0.0.1',
      port: 3000,
    },
    build: {
      outDir: 'dist',
      sourcemap: false,
      rolldownOptions: {
        output: {
          codeSplitting: {
            // Each group also takes the static dependencies of the modules it matches.
            groups: [
              // Every dynamic import needs this helper. In a chunk of its own, no page has to
              // load Mermaid or Excalidraw, which use it too, to get it.
              { name: 'preload-helper', test: /vite[\\/]preload-helper/ },
              {
                name: 'react-vendor',
                test: /[\\/]node_modules[\\/](react|react-dom|react-router-dom)[\\/]/,
              },
              {
                name: 'query-vendor',
                test: /[\\/]node_modules[\\/]@tanstack[\\/]react-query[\\/]/,
              },
              { name: 'charts-vendor', test: /[\\/]node_modules[\\/]recharts[\\/]/ },
              { name: 'flow-vendor', test: /[\\/]node_modules[\\/]@xyflow[\\/]react[\\/]/ },
              {
                name: 'dnd-vendor',
                test: /[\\/]node_modules[\\/]@dnd-kit[\\/](core|sortable|utilities)[\\/]/,
              },
              // These two load parts of themselves on demand (diagram types, locales), so
              // match only the entry module and leave the rest in separate chunks.
              { name: 'mermaid', test: /[\\/]node_modules[\\/]mermaid[\\/]dist[\\/]index\.js$/ },
              {
                name: 'excalidraw',
                test: /[\\/]@excalidraw[\\/]excalidraw[\\/]dist[\\/]prod[\\/]index\.js$/,
              },
            ],
          },
        },
      },
    },
  };
});
