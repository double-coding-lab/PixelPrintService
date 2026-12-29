import type { FunctionComponent } from 'react';

type Factory = (type: unknown, ...args: unknown[]) => unknown;
type Vendor = {
  React: typeof import('react');
  client: typeof import('react-dom/client');
  jsx: { jsx: Factory; jsxs: Factory };
};

/** Runs only inside a sandboxed edit document. The host never supplies JavaScript text. */
function installEditRefresh(nonce: string) {
  const scope = window as Window & { __ppVendor?: Vendor; __ppEdit?: unknown };
  const vendor = scope.__ppVendor;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="pp-refresh"]');
  if (!vendor || !meta || parent === window) return;
  const [signature, runtime, initial, style, digest] = meta.content.split(',');
  const { React, client, jsx } = vendor;
  let active = digest;
  let revision = -1;
  let updates = 0;
  let root: ReturnType<typeof client.createRoot> | undefined;
  let pending: { src: string; finish: (ok: boolean) => void } | undefined;
  let sheet = document.querySelector('link[rel="stylesheet"][href="./' + style + '"]');

  // Stable function types let React reconcile children by key and preserve their hooks.
  const registered = new WeakMap<FunctionComponent, FunctionComponent>();
  const families = new Map<string, FunctionComponent>();
  const versions = new Map<string, FunctionComponent>();
  const initialSrc = new URL(initial, location.href).href;
  function register(component: FunctionComponent, id: string, src: string) {
    // Ignore late modules after cancellation, even when their network request could not be stopped.
    if (src !== (root ? pending?.src : initialSrc)) return;
    versions.set(id, component);
    if (!families.has(id)) families.set(id, (props) => versions.get(id)!(props));
    registered.set(component, families.get(id)!);
  }
  function wrap(factory: Factory): Factory {
    return (type, ...args) => factory(registered.get(type as FunctionComponent) ?? type, ...args);
  }
  function Commit({ done }: { done?: () => void }) {
    React.useLayoutEffect(() => done?.(), [done]);
    return null;
  }
  scope.__ppEdit = {
    register,
    jsx: { ...jsx, jsx: wrap(jsx.jsx), jsxs: wrap(jsx.jsxs) },
    mount(Page: FunctionComponent, src: string) {
      const request = pending;
      if (src !== (root ? request?.src : initialSrc)) return;
      if (typeof Page === 'function' && !Page.prototype?.isReactComponent && !registered.has(Page))
        register(Page, 'default', src);
      root ??= client.createRoot(document.getElementById('root')!, {
        onUncaughtError(error) {
          pending?.finish(false);
          console.error(error);
        },
      });
      root.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(registered.get(Page) ?? Page),
          React.createElement(Commit, { done: request && (() => request.finish(true)) }),
        ),
      );
    },
  };

  window.addEventListener('message', (event) => {
    if (
      event.source !== parent ||
      event.origin !== location.origin ||
      event.data?.type !== 'pixelprint:edit-refresh' ||
      event.ports.length !== 1
    )
      return;
    const port = event.ports[0];
    // Prove which document received the port before the host sends the next ticket.
    port.postMessage(location.pathname);
    port.onmessage = ({ data }) => {
      port.onmessage = null;
      function reply(ok: boolean) {
        port.postMessage(ok);
        port.close();
      }
      if (
        !root ||
        pending ||
        updates >= 50 ||
        data?.signature !== signature ||
        data.runtime !== runtime ||
        !Number.isSafeInteger(data.revision) ||
        data.revision <= revision ||
        typeof data.css !== 'string' ||
        data.css.length > 2 * 1024 * 1024 ||
        typeof data.digest !== 'string' ||
        !/^[a-f0-9]{64}$/.test(data.digest) ||
        typeof data.path !== 'string' ||
        !/^\/(H5|RN)_Preview\/(edit|workedit|plazaedit)-[a-f0-9-]{36}\/[a-f0-9]{64}\/pp-page-[\w-]+\.js$/.test(
          data.path,
        ) ||
        data.path.split('/').slice(0, 3).join('/') !==
          location.pathname.split('/').slice(0, 3).join('/')
      )
        return reply(false);
      revision = data.revision;
      function commit() {
        const next = document.createElement('style');
        next.textContent = data.css;
        if (sheet) sheet.replaceWith(next);
        else document.head.append(next);
        sheet = next;
        active = data.digest;
        reply(true);
      }
      if (active === data.digest) return commit();
      updates++;
      const script = document.createElement('script');
      script.type = 'module';
      script.nonce = nonce;
      const bytes = data.digest.match(/../g).map((hex: string) => parseInt(hex, 16));
      script.integrity = 'sha256-' + btoa(String.fromCharCode(...bytes));
      script.crossOrigin = 'anonymous';
      script.src = location.origin + data.path;
      const request = {
        src: script.src,
        finish(ok: boolean) {
          if (pending !== request) return;
          pending = undefined;
          script.remove();
          if (ok) commit();
          else reply(false);
        },
      };
      pending = request;
      script.onerror = () => request.finish(false);
      port.onmessage = () => request.finish(false);
      document.head.append(script);
    };
  });
}

/** Only a fixed build manifest under an edit ticket enables the nonce-bearing bridge. */
export function injectEditRefresh(html: string, nonce: string, assetUrl?: string) {
  if (
    !assetUrl ||
    !/^\/(H5|RN)_Preview\/(edit|workedit|plazaedit)-[a-f0-9-]{36}\/[a-f0-9]{64}\//.test(
      new URL(assetUrl).pathname,
    )
  )
    return html;
  return html.replace(
    /<meta name="pp-refresh" content="[a-f0-9]{64},pp-runtime-[a-f0-9]{64}\.js,pp-page-[\w-]+\.js,(?:pp-[\w-]+\.css|-),[a-f0-9]{64}">/,
    (tag) =>
      tag +
      `<script nonce="${nonce}">{const __name=(value)=>value;(${installEditRefresh.toString()})(document.currentScript.nonce);}</script>`,
  );
}
