import { data } from './api';
import type { TimelineEntry } from './types';

type Snapshot = { text: string | null; loading: boolean; error: string };
export async function readReasoningDetail(entry: TimelineEntry, root: string, signal: AbortSignal) {
  const seq = entry.data.detailSeq;
  if (!Number.isSafeInteger(seq) || !seq || seq < 1) throw new Error('思考详情标识无效');
  const result = await data<{ entry: TimelineEntry }>(`${root}/timeline/${seq}/detail`, { signal });
  const detail = result?.entry;
  if (
    detail?.sessionId !== entry.sessionId ||
    detail.seq !== seq ||
    detail.kind !== 'reasoning_delta' ||
    detail.runId !== entry.runId ||
    detail.data?.streamId !== entry.data.streamId ||
    typeof detail.data.text !== 'string'
  )
    throw new Error('思考详情响应无效');
  return detail.data.text;
}

/** One visible reader at a time; coalesce streaming revisions, abort and ignore late replies on close. */
export function createReasoningDetailReader(
  root: string,
  notify: (snapshot: Snapshot) => void,
  read = readReasoningDetail,
  intervalMs = 400,
) {
  let latest: TimelineEntry | null = null;
  let requested: number | undefined;
  let disposed = false,
    busy = false,
    nextAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let snapshot: Snapshot = { text: null, loading: false, error: '' };
  const controller = new AbortController();
  function schedule() {
    if (disposed || busy || timer || !latest || requested === latest.data.detailSeq) return;
    const remaining = nextAt - Date.now();
    if (remaining > 0)
      timer = setTimeout(() => {
        timer = undefined;
        void load();
      }, remaining);
    else void load();
  }
  async function load() {
    if (disposed || !latest) return;
    const entry = latest;
    busy = true;
    requested = entry.data.detailSeq;
    snapshot = { ...snapshot, loading: true, error: '' };
    notify(snapshot);
    try {
      const text = await read(entry, root, controller.signal);
      if (disposed) return;
      snapshot = { text, loading: false, error: '' };
    } catch {
      if (disposed) return;
      snapshot = { ...snapshot, loading: false, error: '思考详情读取失败，请重试' };
    }
    busy = false;
    nextAt = Date.now() + intervalMs;
    notify(snapshot);
    schedule();
  }
  return {
    refresh(entry: TimelineEntry) {
      if (disposed) return;
      latest = entry;
      schedule();
    },
    retry() {
      requested = undefined;
      nextAt = 0;
      schedule();
    },
    dispose() {
      disposed = true;
      if (timer) clearTimeout(timer);
      controller.abort();
    },
  };
}
