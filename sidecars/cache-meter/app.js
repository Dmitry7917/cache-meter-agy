import { mountCacheMeter } from '/controller.js';

const root = document.getElementById('app');
const params = new URLSearchParams(location.search);

let workspaceUris = [];
if (window.sidecar?.getWorkspaceUris) {
  window.sidecar.getWorkspaceUris().then((uris) => {
    workspaceUris = uris || [];
    void ui.refresh(false);
  });
  window.sidecar.onWorkspaceChange((uris) => {
    workspaceUris = uris || [];
    void ui.refresh(false);
  });
}

async function sidecarFetch(path, body) {
  const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
  const res = await f(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return res.json();
}

const initialConvId = window.sidecar?.conversationId || params.get('conversationId') || '';

const ui = mountCacheMeter(root, {
  initialConvId,
  allowConvSelect: !initialConvId,
  canAttachContext: false,
  getConversationId(state) {
    return window.sidecar?.conversationId || state.selectedConvId || initialConvId;
  },
  async fetchState({ conversationId, includeStats }) {
    return sidecarFetch('/api/state', {
      conversationId,
      workspaceUris,
      includeStats: Boolean(includeStats),
    });
  },
  async saveSettings(patch) {
    const res = await sidecarFetch('/api/settings', patch);
    return res?.settings || null;
  },
});

void ui.refresh(false);
