import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { mountCacheMeter } from './controller.js';

const root = document.getElementById('app');
const app = new App({ name: 'Cache Meter', version: '1.0.0' }, {});

function syncHostContext(ctx) {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
}

const ui = mountCacheMeter(root, {
  allowConvSelect: true,
  canAttachContext: false,
  canKeepalive: false,
  async fetchState({ conversationId, includeStats }) {
    const res = await app.callServerTool({
      name: 'app_get_state',
      arguments: { conversationId: conversationId || '', includeStats: Boolean(includeStats) },
    });
    return res?.structuredContent || null;
  },
  async saveSettings(patch) {
    const res = await app.callServerTool({
      name: 'app_save_settings',
      arguments: patch,
    });
    return res?.structuredContent?.settings || null;
  },
  async attachContext(text) {
    await app.updateModelContext({
      content: [{ type: 'text', text }],
    });
  },
  async claimAndSendKeepalive(conversationId) {
    const res = await app.callServerTool({
      name: 'app_claim_keepalive',
      arguments: { conversationId: conversationId || '' },
    });
    const sc = res?.structuredContent;
    if (sc?.granted && sc?.prompt) {
      await app.sendMessage({
        role: 'user',
        content: [{ type: 'text', text: sc.prompt }],
      });
      return true;
    }
    return false;
  },
});

app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    ui.applyInitial(result.structuredContent);
  }
};

app.onhostcontextchanged = (ctx) => syncHostContext(ctx);

(async () => {
  await app.connect();
  syncHostContext(app.getHostContext());
  const caps = app.getHostCapabilities() || {};
  ui.setAttachCapability(Boolean(caps.updateModelContext));
  ui.setKeepaliveCapability(Boolean(caps.sendMessage || caps.message));
  void ui.refresh(false);
})();
