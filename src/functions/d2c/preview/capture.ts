import { setTimeout as delay } from 'node:timers/promises';
import { browserTimingSchema, measureToolPhase } from '../run/toolTiming';
import {
  auditSlices,
  sliceProbeSchema,
  type SliceAudit,
  type SliceTarget,
  type SliceProbe,
} from './sliceAudit';
import { imageReferences } from './imageReferences';
import { prefetchFontAssets } from './fontAssets';
import type { FontFace } from '@/config/fontFaces';
import {
  previewAnimationResultSchema,
  type PreviewAnimationResult,
  previewInspectionOptionsSchema,
  previewInteractionResultSchema,
  previewCoverageSchema,
  previewLayoutResultSchema,
  visualProbeSchema,
  type VisualProbe,
  type PreviewLayoutResult,
  type PreviewInspectionOptions,
  type PreviewInteractionResult,
  type PreviewCoverage,
} from './interaction';
import { previewAssetBase } from './assetPolicy';
import { previewBrowserRoot } from './paths';
import { execFileSync, spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';

const BROWSER_ROOT = previewBrowserRoot;
const MAX_IMAGE = 10 * 1024 * 1024;
const MAX_PROTOCOL = 20 * 1024 * 1024;
const TIMEOUT = 75_000;
const MAX_HEIGHT = 12_000;

const MAX_ASSETS = 2000;

export interface PreviewCaptureResult {
  timing?: { screenshotMs?: number; actionsMs?: number };
  image: Buffer;
  mimeType: 'image/png';
  width: number;
  height: number;
  errors: Array<{ code: string; message?: string }>;
  missingAssets: string[];
  truncated: boolean;
  interaction?: PreviewInteractionResult;
  coverage?: PreviewCoverage;
  layout?: PreviewLayoutResult;
  animation?: PreviewAnimationResult;
  visual?: VisualProbe;
  sliceAudit?: SliceAudit;
}

/** Fixed safe failures never expose stderr, generated code or host configuration. */
export class PreviewCaptureError extends Error {
  cleanupFailed = false;
  constructor(public readonly reason: string) {
    super(reason);
    this.name = 'PreviewCaptureError';
  }
}

/** Run trusted Node in a POSIX process group; every exit kills surviving browser descendants. */
function captureProcess(input: string, signal: AbortSignal) {
  return new Promise<Buffer>((resolveOutput, reject) => {
    if (signal.aborted) return reject(new PreviewCaptureError('PREVIEW_CAPTURE_CANCELLED'));
    if (process.platform === 'win32')
      return reject(new PreviewCaptureError('PREVIEW_CAPTURE_PROCESS_UNAVAILABLE'));
    const child = spawn(process.execPath, [resolve(BROWSER_ROOT, 'capture.mjs')], {
      cwd: BROWSER_ROOT,
      detached: true,
      stdio: ['pipe', 'pipe', 'ignore'],
      /** Deliberate values only: no business secrets, NODE_OPTIONS, proxies or host profiles. */
      env: {
        PATH: '/usr/bin:/bin',
        HOME: tmpdir(),
        TMPDIR: tmpdir(),
        LANG: 'en_US.UTF-8',
        PLAYWRIGHT_BROWSERS_PATH: resolve(BROWSER_ROOT, '.browsers'),
      },
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let failure: string | undefined;
    let cleanupFailed = false;
    let cleaned = false;
    /** Playwright detaches Chromium into its own group: snapshot descendants before killing Node. */
    const cleanup = () => {
      if (!child.pid || cleaned) return;
      cleaned = true;
      /** Freeze the launcher before enumerating: it cannot detach a new browser after the snapshot. */
      try {
        process.kill(child.pid, 'SIGSTOP');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') cleanupFailed = true;
      }
      const descendants = new Set<number>([child.pid]);
      try {
        const rows = execFileSync('/bin/ps', ['-axo', 'pid=,ppid='], {
          encoding: 'utf8',
          timeout: 1000,
          maxBuffer: 4 * 1024 * 1024,
          env: { PATH: '/usr/bin:/bin', LANG: 'C' },
        })
          .trim()
          .split('\n')
          .map((row) => row.trim().split(/\s+/).map(Number));
        for (let changed = true; changed; ) {
          changed = false;
          for (const [pid, parent] of rows)
            if (descendants.has(parent) && !descendants.has(pid)) {
              descendants.add(pid);
              changed = true;
            }
        }
      } catch {
        cleanupFailed = true;
      }
      for (const pid of [...descendants].reverse()) {
        for (const target of [-pid, pid]) {
          try {
            process.kill(target, 'SIGKILL');
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ESRCH') cleanupFailed = true;
          }
        }
      }
    };
    const stop = (reason: string) => {
      failure ??= reason;
      cleanup();
    };
    const timer = setTimeout(() => stop('PREVIEW_CAPTURE_TIMEOUT'), TIMEOUT);
    const abort = () => stop('PREVIEW_CAPTURE_CANCELLED');
    signal.addEventListener('abort', abort, { once: true });
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_PROTOCOL) stop('PREVIEW_CAPTURE_OUTPUT_LIMIT');
      else chunks.push(chunk);
    });
    child.stdin.on('error', () => {});
    child.once('error', () => {
      failure ??= 'PREVIEW_CAPTURE_PROCESS_UNAVAILABLE';
      cleanup();
    });
    /** Exit precedes close: reap descendants even when they still hold inherited pipe FDs. */
    child.once('exit', cleanup);
    child.once('close', (code) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      cleanup();
      const reason =
        failure ??
        (code === 124
          ? 'PREVIEW_CAPTURE_TIMEOUT'
          : code !== 0
            ? 'PREVIEW_CAPTURE_FAILED'
            : undefined);
      if (reason || cleanupFailed) {
        const error = new PreviewCaptureError(reason ?? 'PREVIEW_CAPTURE_CLEANUP_FAILED');
        error.cleanupFailed = cleanupFailed;
        reject(error);
      } else resolveOutput(Buffer.concat(chunks));
    });
    if (signal.aborted) abort();
    child.stdin.end(input);
  });
}

/** Accept only canonical dist paths; no filesystem paths, aliases or URL encodings. */
function validPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 512 &&
    !/[\\\x00-\x1f\x7f:%?#]/.test(value) &&
    value.split('/').every((part) => part && !part.startsWith('.'))
  );
}

/** 直链、静态拼接和登记切图复用同一来源校验与数量限制。 */
function enumerateCdn(literals: Iterable<string>, limit = MAX_ASSETS) {
  const publicBase = previewAssetBase();
  const publicOrigin = new URL(publicBase).origin;
  const urls = new Set<string>();
  let limited = false;
  for (const literal of literals) {
    /** 仅接受配置的服务来源，拒绝凭据及其他外部地址。 */
    if (!literal.startsWith(publicBase) || literal.length > 2048 || literal.includes('${'))
      continue;
    try {
      const url = new URL(literal);
      if (
        url.origin !== publicOrigin ||
        !url.href.startsWith(publicBase) ||
        /%(?:2e|2f|5c|25)/i.test(url.pathname) ||
        url.username ||
        url.password
      )
        continue;
      url.hash = '';
      if (urls.size >= limit && !urls.has(url.href)) {
        limited = true;
        continue;
      }
      urls.add(url.href);
    } catch {
      /** Malformed literals cannot become network requests. */
    }
  }
  return { urls: [...urls], limited };
}

/** 只在浏览器启动操作前补取瞬时失败的图片，共用单图时限、总预算和取消信号。 */
async function fetchImage(url: URL, signal: AbortSignal, retries: { remaining: number }) {
  const init = {
    method: 'GET',
    redirect: 'error',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    headers: { Accept: 'image/*' },
    signal,
  } as const;
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    const response = await fetch(url, init).catch((error: unknown) => {
      const code = (error as { cause?: { code?: string } })?.cause?.code;
      if (!code || !['ECONNRESET', 'EAI_AGAIN', 'ETIMEDOUT', 'UND_ERR_SOCKET'].includes(code))
        throw error;
      return undefined;
    });
    if (response && ![408, 502, 503, 504].includes(response.status)) return response;
    await response?.body?.cancel().catch(() => {});
    if (attempt || retries.remaining <= 0) return;
    retries.remaining--;
    await delay(150, undefined, { signal });
  }
}

/** 两轮合用下载时限、字节和数量上限。只下载调用侧已校验的地址。 */
async function prefetchCdn(
  { urls, limited }: ReturnType<typeof enumerateCdn>,
  signal: AbortSignal,
  budget: AbortSignal,
  bytes: { remaining: number; retries: { remaining: number } },
) {
  const assets: Array<{ url: string; content: string; mimeType: string }> = [];
  const missingAssets: string[] = [];
  const errors = new Set<string>(limited ? ['CDN_ENUMERATION_LIMIT'] : []);
  let index = 0;

  /** Bound each fetch and cancel unread response bodies, including invalid headers and redirects. */
  async function worker() {
    while (index < urls.length) {
      const url = urls[index++];
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      let response: Response | undefined;
      let code = 'CDN_ASSET_FETCH_FAILED';
      try {
        if (signal.aborted) throw new PreviewCaptureError('PREVIEW_CAPTURE_CANCELLED');
        if (budget.aborted) {
          code = 'CDN_PREFETCH_TIMEOUT';
          throw new Error();
        }
        if (bytes.remaining <= 0) {
          code = 'CDN_TOTAL_LIMIT';
          throw new Error();
        }
        const deadline = AbortSignal.any([signal, budget, AbortSignal.timeout(8000)]);
        response = await fetchImage(new URL(url), deadline, bytes.retries).catch(
          (error: unknown) => {
            if (deadline.aborted) code = 'CDN_PREFETCH_TIMEOUT';
            throw error;
          },
        );
        if (
          !response ||
          !response.ok ||
          response.redirected ||
          (response.url && response.url !== url)
        ) {
          if (!response) code = 'CDN_ASSET_UNAVAILABLE';
          else if ([404, 410].includes(response.status)) code = 'CDN_ASSET_NOT_FOUND';
          throw new Error();
        }
        const mimeType = (response.headers.get('content-type') ?? '')
          .split(';')[0]
          .trim()
          .toLowerCase();
        if (!/^image\/[a-z0-9.+-]+$/.test(mimeType)) {
          code = 'CDN_ASSET_MIME_INVALID';
          throw new Error();
        }
        const length = Number(response.headers.get('content-length'));
        if (length > MAX_IMAGE) {
          code = 'CDN_ASSET_SIZE_LIMIT';
          throw new Error();
        }
        if (length > bytes.remaining) {
          code = 'CDN_TOTAL_LIMIT';
          throw new Error();
        }
        if (!response.body) throw new Error();
        reader = response.body.getReader();
        const chunks: Buffer[] = [];
        let size = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > MAX_IMAGE) {
            code = 'CDN_ASSET_SIZE_LIMIT';
            throw new Error();
          }
          if (value.byteLength > bytes.remaining) {
            code = 'CDN_TOTAL_LIMIT';
            throw new Error();
          }
          bytes.remaining -= value.byteLength;
          chunks.push(Buffer.from(value));
        }
        if (!size) throw new Error();
        assets.push({ url, mimeType, content: Buffer.concat(chunks).toString('base64') });
      } catch {
        missingAssets.push(url);
        errors.add(code);
      } finally {
        try {
          if (reader) await reader.cancel();
          else await response?.body?.cancel();
        } catch {
          /** Already aborted. */
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, urls.length) }, worker));
  return { assets, missingAssets, errors };
}

/** Validate the bounded, trusted browser protocol before exposing the original PNG bytes. */
function decode(
  output: Buffer,
  width: number,
  nodeId?: string,
): PreviewCaptureResult & { sliceProbe?: SliceProbe; pageResourcesReady?: boolean } {
  const fail = () => new PreviewCaptureError('PREVIEW_CAPTURE_INVALID_OUTPUT');
  let value;
  try {
    value = JSON.parse(output.toString('utf8'));
  } catch {
    throw fail();
  }
  if (value?.error && typeof value.error === 'string') {
    throw new PreviewCaptureError(
      [
        'PREVIEW_CAPTURE_UNSUPPORTED',
        'PREVIEW_CAPTURE_INVALID_INPUT',
        'PREVIEW_CAPTURE_TIMEOUT',
        'PREVIEW_CAPTURE_DEPENDENCY_UNAVAILABLE',
        'PREVIEW_CAPTURE_BROWSER_NOT_INSTALLED',
        'PREVIEW_CAPTURE_BROWSER_LAUNCH_FAILED',
      ].includes(value.error)
        ? value.error
        : 'PREVIEW_CAPTURE_FAILED',
    );
  }
  if (
    !value ||
    typeof value.image !== 'string' ||
    !Number.isInteger(value.width) ||
    !Number.isInteger(value.height) ||
    value.height < 1 ||
    value.height > MAX_HEIGHT ||
    typeof value.truncated !== 'boolean' ||
    !Array.isArray(value.errors) ||
    value.errors.length > 100 ||
    !value.errors.every(
      (item: { code?: unknown }) =>
        item && typeof item.code === 'string' && /^[A-Z_]{1,80}$/.test(item.code),
    ) ||
    !Array.isArray(value.missingAssets) ||
    value.missingAssets.length > MAX_ASSETS ||
    !value.missingAssets.every((item: unknown) => typeof item === 'string' && item.length <= 2048)
  )
    throw fail();
  const interaction =
    value.interaction === undefined
      ? undefined
      : previewInteractionResultSchema.safeParse(value.interaction);
  const animation = previewAnimationResultSchema.optional().safeParse(value.animation);
  if (!animation.success) throw fail();
  const probe = sliceProbeSchema.optional().safeParse(value.sliceProbe);
  if (
    !probe.success ||
    (probe.data && new Set(probe.data.map((row) => row.id)).size !== probe.data.length)
  )
    throw fail();
  const visual =
    width === 375 && value.visual ? visualProbeSchema.safeParse(value.visual) : undefined;
  const layout =
    value.layout === undefined ? undefined : previewLayoutResultSchema.safeParse(value.layout);
  const coverage =
    value.coverage === undefined ? undefined : previewCoverageSchema.safeParse(value.coverage);
  const area = coverage?.success ? coverage.data : undefined;
  if (area?.comparison) {
    if (
      width !== 375 ||
      area.comparison.nodeId !== nodeId ||
      area.mode !== 'focused' ||
      area.x + area.width > width ||
      area.height > 900 ||
      area.y + area.height > 12000 ||
      value.width !== area.width * 4 + 4 ||
      value.height !== area.height * 2
    )
      throw fail();
  } else if (
    value.width !== width ||
    (area && (area.width !== width || area.height !== value.height))
  )
    throw fail();
  if (
    (layout && !layout.success) ||
    (interaction && !interaction.success) ||
    (coverage && !coverage.success)
  )
    throw fail();
  const image = Buffer.from(value.image, 'base64');
  if (image.length > MAX_IMAGE) throw new PreviewCaptureError('PREVIEW_CAPTURE_OUTPUT_LIMIT');
  if (
    image.length < 33 ||
    image.toString('hex', 0, 8) !== '89504e470d0a1a0a' ||
    image.toString('ascii', 12, 16) !== 'IHDR' ||
    image.readUInt32BE(16) !== value.width ||
    image.readUInt32BE(20) !== value.height
  )
    throw fail();
  const timing = browserTimingSchema.safeParse(value.timing);
  return {
    ...(timing.success ? { timing: timing.data } : {}),
    pageResourcesReady: value.pageResourcesReady === true,
    image,
    mimeType: 'image/png',
    width: value.width,
    height: value.height,
    truncated: value.truncated,
    ...(animation.data ? { animation: animation.data } : {}),
    ...(probe.data ? { sliceProbe: probe.data } : {}),
    ...(visual?.success ? { visual: visual.data } : {}),
    ...(layout?.success ? { layout: layout.data } : {}),
    ...(interaction?.success ? { interaction: interaction.data } : {}),
    ...(coverage?.success ? { coverage: coverage.data } : {}),
    errors: value.errors.map((item: { code: string }) => ({ code: item.code })),
    missingAssets: value.missingAssets,
  };
}

export interface PreviewCaptureInput {
  sliceTargets?: SliceTarget[];
  registeredImages?: readonly string[];
  fontProxyUrl?: string;
  visualNodeId?: string;
  region?: import('./editRegion').EditRegion;
  fontFaces?: readonly FontFace[];
  files: Array<{ path: string; content: Buffer; mimeType: string }>;
  target: 'h5' | 'rn';
  signal: AbortSignal;
  width?: number;
  inspection?: PreviewInspectionOptions;
}

type CaptureTransport = (input: string, signal: AbortSignal) => Promise<Buffer>;

/** Validate and capture dist with shared CDN, deadline, diagnostics and PNG protocol rules. */
async function runCapture(
  input: PreviewCaptureInput,
  transport: CaptureTransport,
): Promise<PreviewCaptureResult> {
  const invalid = () => new PreviewCaptureError('PREVIEW_CAPTURE_INVALID_INPUT');
  const width = input?.width ?? 375;
  const inspection = previewInspectionOptionsSchema.safeParse(
    input?.inspection === undefined ? {} : input.inspection,
  );
  if (!inspection.success) throw invalid();
  if (
    !input ||
    !['h5', 'rn'].includes(input.target) ||
    !(input.signal instanceof AbortSignal) ||
    !Number.isInteger(width) ||
    width < 320 ||
    width > 1440 ||
    !Array.isArray(input.files) ||
    input.files.length < 1 ||
    input.files.length > 2000
  )
    throw invalid();
  const names = new Set<string>();
  let total = 0;
  for (const file of input.files) {
    if (
      !file ||
      !validPath(file.path) ||
      !Buffer.isBuffer(file.content) ||
      typeof file.mimeType !== 'string' ||
      file.mimeType.length > 100 ||
      !/^[\w.+-]+\/[\w.+-]+(?:; charset=utf-8)?$/.test(file.mimeType) ||
      names.has(file.path.toLowerCase())
    )
      throw invalid();
    names.add(file.path.toLowerCase());
    total += file.content.length;
    if (total > 64 * 1024 * 1024) throw invalid();
  }
  if (
    !input.files.some((file) => file.path === 'index.html' && file.mimeType.startsWith('text/html'))
  )
    throw invalid();
  if (input.signal.aborted) throw new PreviewCaptureError('PREVIEW_CAPTURE_CANCELLED');
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, TIMEOUT);
  const abort = () => controller.abort();
  input.signal.addEventListener('abort', abort, { once: true });
  try {
    const budget = AbortSignal.timeout(30_000);
    const references = enumerateCdn(imageReferences(input.files, MAX_ASSETS));
    const bytes = { remaining: 64 * 1024 * 1024, retries: { remaining: 4 } };
    const [cdn, fonts] = await Promise.all([
      prefetchCdn(references, controller.signal, budget, bytes),
      prefetchFontAssets(
        input.files,
        input.fontFaces,
        controller.signal,
        bytes,
        input.fontProxyUrl,
      ),
    ]);
    cdn.assets.push(...fonts.assets);
    if (controller.signal.aborted) throw new PreviewCaptureError('PREVIEW_CAPTURE_CANCELLED');
    const region = input.region;
    const { fullPage, ...options } = inspection.data;
    const targets =
      width === 375 && !options.actions?.some((action) => action.type !== 'expect')
        ? input.sliceTargets
        : undefined;
    const sliceIds = targets?.slice(0, 96).map((t) => t.id);
    const files = input.files.map((file) => ({
      path: file.path,
      mimeType: file.mimeType,
      content: file.content.toString('base64'),
    }));
    const attempt = async (local: boolean, scoped = true) => {
      const payload = JSON.stringify({
        assets: cdn.assets,
        fontUrls: fonts.assets.map((asset) => asset.url),
        ...(input.inspection === undefined && !local && !(scoped && sliceIds?.length)
          ? {}
          : {
              inspection: {
                ...options,
                ...(scoped && sliceIds?.length ? { sliceIds } : {}),
                ...(scoped && input.visualNodeId && !local
                  ? { visualNodeId: input.visualNodeId }
                  : {}),
                ...(local && region
                  ? { comparison: { ...region, image: region.image.toString('base64') } }
                  : {}),
              },
            }),
        assetBase: previewAssetBase(),
        width,
        target: input.target,
        files,
      });
      const output = await measureToolPhase('browserMs', () =>
        transport(payload, controller.signal),
      );
      if (controller.signal.aborted) throw new PreviewCaptureError('PREVIEW_CAPTURE_CANCELLED');
      return decode(output, width, local ? region?.nodeId : undefined);
    };
    const local = !!region && !fullPage && !options.focusSelector && width === 375;
    const render = () =>
      attempt(local).catch((error) => {
        // Older renderers may reject either optional field. Keep server-side scope on fallback.
        if (
          controller.signal.aborted ||
          !(error instanceof PreviewCaptureError) ||
          error.cleanupFailed
        )
          throw error;
        const unsupported =
          error.reason === 'PREVIEW_CAPTURE_INVALID_INPUT' &&
          (local || input.visualNodeId || sliceIds?.length);
        // Legacy sandbox workers translate unknown renderer fields into INVALID_OUTPUT.
        const legacyProbe = !!sliceIds?.length && error.reason === 'PREVIEW_CAPTURE_INVALID_OUTPUT';
        if (!unsupported && !legacyProbe && !(local && error.reason === 'PREVIEW_CAPTURE_FAILED'))
          throw error;
        return attempt(false, false);
      });
    let result = await render();
    // 动态索引、函数等无法静态展开。仅补取当前任务已登记且浏览器实际缺少的切图。
    if (result.missingAssets.length && input.registeredImages?.length && !budget.aborted) {
      const missing = new Set(result.missingAssets);
      for (const url of references.urls) missing.delete(url);
      for (const url of fonts.assets) missing.delete(url.url);
      const extra = enumerateCdn(
        input.registeredImages.filter((url) => missing.has(url)),
        Math.max(0, MAX_ASSETS - references.urls.length - fonts.assets.length),
      );
      if (extra.urls.length) {
        const recovered = await prefetchCdn(extra, controller.signal, budget, bytes);
        for (const error of recovered.errors) cdn.errors.add(error);
        if (recovered.assets.length) {
          cdn.assets.push(...recovered.assets);
          result = await render();
        }
      }
    }
    // 旧版截图服务可能只回传 PNG。保留有效截图，缺失采样不能作为播放证据。
    if (inspection.data.animation && !result.animation)
      result.animation = { status: 'unavailable' };
    if (!inspection.data.animation && result.animation)
      throw new PreviewCaptureError('PREVIEW_CAPTURE_INVALID_OUTPUT');
    if (input.inspection !== undefined) {
      const actions = inspection.data.actions ?? [];
      if (
        !result.interaction ||
        !result.coverage ||
        result.interaction.steps.length !== actions.length ||
        result.interaction.steps.some(
          (step, index) => step.step !== index + 1 || step.type !== actions[index].type,
        ) ||
        Boolean(result.interaction.focus) !== Boolean(inspection.data.focusSelector)
      )
        throw new PreviewCaptureError('PREVIEW_CAPTURE_INVALID_OUTPUT');
    }
    // 构建产物含未激活分支的静态地址。仅在新采集器确认当前整页资源齐备时区分未使用的预取失败。
    // 字体、预算上限、实际缺失和切图核验仍独立生效。
    if (
      input.inspection &&
      result.pageResourcesReady &&
      result.coverage?.mode === 'page' &&
      !result.coverage.reason &&
      !result.truncated &&
      !result.errors.length &&
      !result.missingAssets.length &&
      [...cdn.errors].every((code) =>
        ['CDN_ASSET_FETCH_FAILED', 'CDN_ASSET_UNAVAILABLE', 'CDN_ASSET_NOT_FOUND'].includes(code),
      )
    ) {
      cdn.errors.clear();
      cdn.missingAssets.length = 0;
    }
    delete result.pageResourcesReady;
    cdn.missingAssets.push(...fonts.missingAssets);
    for (const error of fonts.errors) cdn.errors.add(error);
    result.errors = [...new Set([...cdn.errors, ...result.errors.map((item) => item.code)])]
      .slice(0, 100)
      .map((code) => ({ code }));
    result.missingAssets = [...new Set([...cdn.missingAssets, ...result.missingAssets])].slice(
      0,
      MAX_ASSETS,
    );
    if (targets?.length) {
      const audit = auditSlices(targets, result.sliceProbe, cdn.assets, result);
      result.sliceAudit = audit;
      if (audit.failures || audit.unverified || audit.truncated)
        result.errors.push({
          code: audit.failures ? 'SLICE_VISUAL_FAILED' : 'SLICE_VISUAL_UNVERIFIED',
        });
    }
    delete result.sliceProbe;
    return result;
  } catch (error) {
    const failure = new PreviewCaptureError(
      input.signal.aborted
        ? 'PREVIEW_CAPTURE_CANCELLED'
        : timedOut
          ? 'PREVIEW_CAPTURE_TIMEOUT'
          : error instanceof PreviewCaptureError
            ? error.reason
            : 'PREVIEW_CAPTURE_FAILED',
    );
    if (error instanceof PreviewCaptureError) failure.cleanupFailed = error.cleanupFailed;
    throw failure;
  } finally {
    clearTimeout(timer);
    input.signal.removeEventListener('abort', abort);
  }
}

/** Capture directly with the pinned local browser, independent of the configured engine. */
export function runLocalPreviewCapture(input: PreviewCaptureInput): Promise<PreviewCaptureResult> {
  return runCapture(input, captureProcess);
}

/** 截图固定使用本地 Chromium，保留构建与审查调用 API。 */
export function runPreviewCapture(input: PreviewCaptureInput): Promise<PreviewCaptureResult> {
  return runLocalPreviewCapture(input);
}
