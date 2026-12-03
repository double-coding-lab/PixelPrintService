import { cleanSettings } from '../core/settings.mjs';
/** Read-only selection descriptor; no serialization of the full Figma scene graph. */
export function selectionDescriptor(api) {
  const selected = api.currentPage.selection;
  let fileKey = null;
  try {
    if (typeof api.fileKey === 'string') fileKey = api.fileKey;
  } catch {}
  return {
    ids: selected.map((n) => n.id),
    name: selected[0]?.name || '',
    fileKey,
  };
}

/** Restricted UI bridge, with replies correlated to requests from this plugin's own UI. */
export function startFigma(api, html, allowed) {
  api.showUI(html, { width: 420, height: 640, themeColors: true });
  const publish = () => api.ui.postMessage({ type: 'selection', value: selectionDescriptor(api) });
  api.on('selectionchange', publish);
  publish();
  api.ui.onmessage = async (message) => {
    if (!message || typeof message.id !== 'string') return;
    try {
      let value;
      if (message.type === 'selection') value = selectionDescriptor(api);
      else if (message.type === 'load')
        value = (await api.clientStorage.getAsync('pixelprint.community.settings.v1')) || {};
      else if (message.type === 'save') {
        value = cleanSettings(message.value);
        await api.clientStorage.setAsync('pixelprint.community.settings.v1', value);
      } else if (message.type === 'open' && allowed(message.value)) api.openExternal(message.value);
      else throw new Error('不支持的插件操作');
      api.ui.postMessage({ id: message.id, type: 'reply', value });
    } catch {
      api.ui.postMessage({
        id: message.id,
        type: 'reply',
        error: '插件操作失败，请刷新选区或重新打开插件',
      });
    }
  };
}
