const editUrl =
  /^\/(?:H5|RN)_Preview\/(?:edit|workedit|plazaedit)-[a-f0-9-]{36}\/[a-f0-9]{64}\/index\.html$/;
const manifest =
  /<meta name="pp-refresh" content="([a-f0-9]{64}),(pp-runtime-[a-f0-9]{64}\.js),(pp-page-[\w-]+\.js),(pp-[\w-]+\.css|-),([a-f0-9]{64})">/;

/** Read only same-draft, ticketed build metadata. Never execute preview scripts in the editor. */
export async function updateEditFrame(
  frame: HTMLIFrameElement,
  url: string,
  revision: number,
  signal: AbortSignal,
) {
  const target = frame.contentWindow;
  const previous = frame.getAttribute('src');
  if (
    !target ||
    !previous ||
    !editUrl.test(previous) ||
    !editUrl.test(url) ||
    previous.split('/')[2] !== url.split('/')[2] ||
    previous.split('/')[1] !== url.split('/')[1] ||
    typeof MessageChannel === 'undefined'
  )
    return false;

  const options = { signal, redirect: 'error', mode: 'same-origin', cache: 'no-store' } as const;
  const response = await fetch(url, options);
  if (!response.ok || !response.headers.get('content-type')?.startsWith('text/html')) return false;
  const match = manifest.exec(await response.text());
  if (!match) return false;
  const [, signature, runtime, page, style, digest] = match;
  const base = new URL(url, location.origin);
  let css = '';
  if (style !== '-') {
    const res = await fetch(new URL(style, base), options);
    if (!res.ok || !res.headers.get('content-type')?.startsWith('text/css')) return false;
    css = await res.text();
    if (css.length > 2 * 1024 * 1024) return false;
  }
  signal.throwIfAborted();
  return new Promise<boolean>((resolve) => {
    const { port1, port2 } = new MessageChannel();
    function finish(ok: boolean) {
      signal.removeEventListener('abort', abort);
      port1.close();
      resolve(ok);
    }
    function abort() {
      port1.postMessage(null);
      finish(false);
    }
    signal.addEventListener('abort', abort, { once: true });
    port1.onmessage = (event) => {
      if (event.data !== previous || frame.contentWindow !== target || !frame.isConnected)
        return finish(false);
      port1.onmessage = (ack) => finish(ack.data === true);
      port1.postMessage({
        signature,
        runtime,
        digest,
        revision,
        css,
        path: new URL(page, base).pathname,
      });
    };
    target.postMessage({ type: 'pixelprint:edit-refresh' }, '*', [port2]);
  });
}
