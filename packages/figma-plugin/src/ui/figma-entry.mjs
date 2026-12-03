import { mount } from './app.mjs';
const pending = new Map();
let listener;
window.addEventListener('message', (event) => {
  if (event.source !== parent || !event.data?.pluginMessage) return;
  const m = event.data.pluginMessage;
  if (m.type === 'selection') listener?.(m.value);
  const p = pending.get(m.id);
  if (m.type === 'reply' && p) {
    clearTimeout(p.timer);
    pending.delete(m.id);
    m.error ? p.reject(new Error(m.error)) : p.resolve(m.value);
  }
});
function call(type, value) {
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('设计宿主响应超时'));
    }, 10000);
    pending.set(id, { resolve, reject, timer });
    parent.postMessage({ pluginMessage: { id, type, value } }, '*');
  });
}
mount({
  provider: 'figma',
  selection: () => call('selection'),
  load: () => call('load'),
  save: (v) => call('save', v),
  open: (url) => call('open', url),
  subscribe: (fn) => {
    listener = fn;
    return () => (listener = undefined);
  },
});
