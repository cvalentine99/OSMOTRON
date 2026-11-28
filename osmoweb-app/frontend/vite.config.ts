import { defineConfig } from 'vite';
import type { ProxyOptions } from 'vite';
import vue from '@vitejs/plugin-vue';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const srcPath = path.resolve(__dirname, 'src');
const frontendRoot = __dirname;
const workspaceNodeModules = path.resolve(__dirname, '../node_modules');
const localWebsdrRoot = path.resolve(__dirname, '../..');
const localOsmowebRoot = path.resolve(__dirname, '../../osmoweb');

function createProxyRule(target: string): ProxyOptions {
    return {
        target,
        changeOrigin: true,
        secure: false,
        ws: true,
        configure(proxy) {
            proxy.on('proxyRes', (proxyRes, req) => {
                try {
                    const url = req.url || '';
                    console.log(`[vite proxy] ${req.method} ${url} -> upstream ${proxyRes.statusCode}`);
                } catch (e) {
                    console.error('[vite proxy] failed to log proxy response', e);
                }
            });

            proxy.on('error', (err, _req, res) => {
                console.error('[vite proxy] proxy error:', err && err.stack ? err.stack : err);
                try {
                    if (res && 'headersSent' in res && !res.headersSent) {
                        res.writeHead(502, { 'content-type': 'text/plain' });
                    }
                    if (res && 'end' in res && typeof res.end === 'function') {
                        res.end('Proxy error');
                    }
                } catch (e) {
                    console.error('[vite proxy] failed to send error response', e);
                }
            });
        },
    };
}

export default defineConfig(({ mode }) => {
    const devMode = mode === 'development';
    const backendPort = Number(process.env.PORT) || 4000;
    const backendTarget = process.env.VITE_API_URL || `http://localhost:${backendPort}`;
    const devPort = Number(process.env.VITE_DEV_PORT) || 5173;
    console.log(devMode ? `Development mode (Vite :${devPort} -> backend ${backendTarget})` : 'Production mode');

    return {
        plugins: [
            vue(),
            tailwindcss(),
            VitePWA({
                devOptions: {
                    enabled: devMode,
                    navigateFallback: 'index.html',
                    type: 'module',
                },
                workbox: {
                    skipWaiting: true,
                    clientsClaim: true,
                    cleanupOutdatedCaches: true,
                    globPatterns: ['**/*.{css,js,html,wasm,svg,png,woff2}'],
                    maximumFileSizeToCacheInBytes: Number.MAX_SAFE_INTEGER,
                    navigateFallback: '/index.html',
                    navigateFallbackDenylist: [
                        /^\/api(?:\/|$)/,
                        /^\/wsdr\//,
                    ],
                    runtimeCaching: [
                        {
                            urlPattern: ({ url }) => url.pathname.startsWith('/api/') || url.pathname.startsWith('/wsdr/'),
                            handler: 'NetworkOnly',
                        },
                    ],
                },
                registerType: 'autoUpdate',
                injectRegister: 'auto',
                filename: 'claims-sw.js',
                includeAssets: [
                    'favicon.svg',
                    'pwa-icon.svg',
                    'pwa-maskable-icon.svg',
                    'pwa-icon-192.png',
                    'pwa-icon-512.png',
                    'pwa-maskable-icon-512.png',
                ],
                manifest: {
                    name: 'OSMOTRON — Valentine RF',
                    short_name: 'OSMOTRON',
                    description: 'OSMOTRON by Valentine RF — Multi-RAT Cellular & Wavelet SDR Instrument Panel',
                    start_url: '/',
                    scope: '/',
                    display: 'standalone',
                    background_color: '#050507',
                    theme_color: '#0a0a0d',
                    icons: [
                        {
                            src: '/pwa-icon-192.png',
                            sizes: '192x192',
                            type: 'image/png',
                            purpose: 'any',
                        },
                        {
                            src: '/pwa-icon-512.png',
                            sizes: '512x512',
                            type: 'image/png',
                            purpose: 'any',
                        },
                        {
                            src: '/pwa-maskable-icon-512.png',
                            sizes: '512x512',
                            type: 'image/png',
                            purpose: 'maskable',
                        },
                    ],
                },
            }),
        ],
        optimizeDeps: {
            exclude: [
                '@websdr/frontend-core',
                '@osmoweb/frontend-core',
            ],
        },
        server: {
            // Default to 5173 (overridable via VITE_DEV_PORT) so `npm run dev` does not collide with backend PORT (4000).
            port: devPort,
            headers: {
                // These headers enable SharedArrayBuffer and accurate performance.now().
                // Check window.crossOriginIsolated === true to confirm.
                // See also:
                // * https://web.dev/coop-coep/
                // * https://developer.chrome.com/blog/enabling-shared-array-buffer/
                'Cross-Origin-Embedder-Policy': 'require-corp',
                'Cross-Origin-Opener-Policy': 'same-origin',
            },
            open: true,
            // Proxy API and WebSocket (/wsdr) calls to backend (avoids CORS during local development).
            proxy: {
                '/api': createProxyRule(backendTarget),
                '/wsdr': createProxyRule(backendTarget),
            },
            fs: {
                // Allow serving linked local packages and their generated WASM assets in development.
                allow: [
                    frontendRoot,
                    workspaceNodeModules,
                    localWebsdrRoot,
                    localOsmowebRoot,
                ],
            },
        },
        build: {
            outDir: 'dist',
            rollupOptions: {
                external: [
                    'http',
                    'net',
                    'fs',
                    'dgram',
                    'module',
                ],
            },
        },
        resolve: {
            alias: [
                {
                    find: '@',
                    replacement: srcPath,
                },
            ],
        },
    };
});
