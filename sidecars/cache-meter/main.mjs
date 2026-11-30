/**
 * Antigravity Sidecar UI backend for cache-meter.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Response, SidecarApp } from 'sidecar_sdk';
import { buildLiveMeterState } from '../../lib/antigravity.mjs';
import { buildGlobalStats } from '../../lib/stats.mjs';
import { loadSettings, saveSettings } from '../../lib/store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = dirname(dirname(__dirname));

function readText(relPath) {
  return readFileSync(join(root, relPath), 'utf-8');
}

const app = new SidecarApp();

app.page(
  '/',
  () =>
    new Response(readText('sidecars/cache-meter/index.html'), {
      contentType: 'text/html; charset=utf-8',
    }),
);
app.page(
  '/styles.css',
  () =>
    new Response(readText('src/ui/styles.css'), {
      contentType: 'text/css; charset=utf-8',
    }),
);
app.page(
  '/render.js',
  () =>
    new Response(readText('src/ui/render.js'), {
      contentType: 'application/javascript; charset=utf-8',
    }),
);
app.page(
  '/controller.js',
  () =>
    new Response(readText('src/ui/controller.js'), {
      contentType: 'application/javascript; charset=utf-8',
    }),
);
app.page(
  '/app.js',
  () =>
    new Response(readText('sidecars/cache-meter/app.js'), {
      contentType: 'application/javascript; charset=utf-8',
    }),
);

async function handleState(data = {}) {
  const settings = loadSettings();
  const convId = data.conversationId || app.config.conversationId || '';
  const workspaceUris = Array.isArray(data.workspaceUris) ? data.workspaceUris : [];
  const live = await buildLiveMeterState({
    conversationId: convId,
    workspaceUris,
    settings,
  });
  const stats = data.includeStats ? buildGlobalStats(settings) : null;
  return { live, stats };
}

app.api('/api/state', handleState, 'POST');
app.api('/api/state', handleState, 'GET');

app.api(
  '/api/settings',
  (data = {}) => {
    const settings = saveSettings(data);
    return { settings };
  },
  'POST',
);

await app.run();
