import { planDesignPaint } from './designPaint';
import {
  backgroundGeometry,
  backgroundGeometrySchema,
  isBackgroundSlice,
  type BackgroundCrop,
} from './backgroundGeometry';
import { trimBackground } from './trimBackground';
import { selectSliceScale } from './sliceScale';
import { SliceDiagnosticError, type SliceDiagnostics } from './sliceDiagnostics';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { planSlices, requiredSliceNames, type FigmaSliceNode } from './slicePlan';
import { resolveWorkspacePath, assertArtifactPath } from '../utils/paths';
import { ToolIssue, toolIssue, sliceNamesRequiredFeedback } from './toolFeedback';
import type { SliceProgress } from './sliceProgress';
import { designTarget, sliceDesignSchema } from './sliceCache';
import { validateSliceNames } from './sliceNames';
import { compressImage } from '../utils/compressImage';
import { setTimeout as sleep } from 'node:timers/promises';

const hash = (content: string | Buffer) => createHash('sha256').update(content).digest('hex');
const context = { stage: 'tool', tool: 'prepare_slices' } as const;
const entrySchema = z.object({
  nodeId: z.string(),
  name: z.string(),
  parentName: z.string().nullable(),
  filename: z.string(),
  filepath: z.string(),
  renderWidth: z.number().nullable(),
  renderHeight: z.number().nullable(),
  bboxWidth: z.number().nullable(),
  bboxHeight: z.number().nullable(),
  sizeWarning: z.string().nullable(),
  background: backgroundGeometrySchema.optional(),
  scale: z.number().positive().max(4).optional(),
  scaleFallback: z.literal(true).optional(),
  coveredNodeIds: z.array(z.string()).optional(),
  decorativeTextNodeIds: z.array(z.string()).optional(),
  sharedFrom: z.string().optional(),
  sharedFromReason: z.string().optional(),
  supplemental: z.boolean().optional(),
  fingerprint: z.string().optional(),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  size: z.number().int().positive().optional(),
});
type Entry = z.infer<typeof entrySchema>;
const checkpointSchema = z.object({
  scope: z.string(),
  design: sliceDesignSchema.optional(),
  entries: z.array(
    z.object({
      entry: entrySchema,
      sha256: z.string(),
      size: z.number().positive(),
      fingerprint: z.string().optional(),
    }),
  ),
});

/** 服务端切图直接调用入口；每张先保存资产再保存进度，失败不会把部分清单标记为完整缓存。 */
export async function prepareSlices(options: {
  target?: string;
  workspace: string;
  figmaUrl: string;
  baseUrl?: string;
  names?: Record<string, string>;
  slug: string;
  assetsDir: string;
  figmaBase?: number;
  trimTransparentBackgrounds?: boolean;
  scope: string;
  signal: AbortSignal;
  request: (url: string, kind: 'json' | 'image') => Promise<Buffer>;
  assertLease: () => Promise<void>;
  saveText: (relative: string, content: string) => Promise<void>;
  saveBinary: (relative: string, content: Buffer, webpScale?: 2 | 3) => Promise<void>;
  progress?: (value: SliceProgress) => Promise<void>;
  onRootName?: (name: string) => Promise<void>;
}) {
  let target: ReturnType<typeof designTarget>;
  let base: ReturnType<typeof designTarget> | undefined;
  try {
    target = designTarget(options.figmaUrl);
    base = options.baseUrl !== undefined ? designTarget(options.baseUrl) : undefined;
    validateSliceNames(options.names ?? {});
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(options.slug)) throw new Error('Invalid slug');
  } catch {
    throw toolIssue('INVALID_ARGUMENT', 'VALIDATION_FAILED', context);
  }
  const { fileKey, rootNodeId: nodeId } = target;
  let total = 0,
    completed = 0,
    failed = 0,
    reused = 0;
  const compression = {
    beforeBytes: 0,
    afterBytes: 0,
    compressed: 0,
    unchanged: 0,
    unavailable: 0,
  };
  /** 租约及取消在网络、文件保存和进度提交边界均检查。 */
  async function guard() {
    options.signal.throwIfAborted();
    await options.assertLease();
  }
  /** 直接发送结构化计数，前端不再从终端输出解析进度。 */
  async function progress(phase: SliceProgress['phase']) {
    await guard();
    await options.progress?.({ stage: 'slices', phase, total, completed, failed, reused });
  }
  /** 业务反馈保持原分类，私有诊断通过cause传给后台日志。 */
  function invalid(
    phase: SliceDiagnostics['phase'],
    reason: SliceDiagnostics['reason'],
    nodeId?: string,
    bytes?: number,
  ) {
    return toolIssue(
      'RESOURCE_UNAVAILABLE',
      'FIGMA_REQUEST_FAILED',
      context,
      {},
      new SliceDiagnosticError({ phase, reason, nodeId, bytes }),
    );
  }
  /** 网络层已校验成功状态；解析层记录真实字节，不猜测状态码。 */
  async function jsonRequest(
    address: string,
    phase: 'fetch_node' | 'export_image',
    nodeId: string,
  ) {
    const content = await options.request(address, 'json');
    try {
      return { value: JSON.parse(content.toString()), bytes: content.length };
    } catch {
      throw invalid(phase, 'INVALID_JSON', nodeId, content.length);
    }
  }
  /** 完整读取设计根节点，版本及节点树摘要参与断点复用范围。 */
  async function fetchTree(key: string, node: string, paths = false) {
    await guard();
    const url = new URL(`https://api.figma.com/v1/files/${key}/nodes`);
    url.searchParams.set('ids', node);
    if (paths) url.searchParams.set('geometry', 'paths');
    const { value: response, bytes } = await jsonRequest(url.href, 'fetch_node', node).catch(
      async (error: unknown) => {
        // Large designs may fit the response budget only without the optional path data.
        if (
          !paths ||
          !(error instanceof ToolIssue) ||
          !(error.failure.cause instanceof SliceDiagnosticError) ||
          error.failure.cause.diagnostic.reason !== 'RESPONSE_TOO_LARGE'
        )
          throw error;
        await guard();
        url.searchParams.delete('geometry');
        return jsonRequest(url.href, 'fetch_node', node);
      },
    );
    const root = response?.nodes?.[node]?.document as FigmaSliceNode | undefined;
    if (!root || root.id !== node) throw invalid('fetch_node', 'NODE_MISSING', node, bytes);
    return { root, revision: [response.version ?? null, response.lastModified ?? null] };
  }
  await progress('fetching');
  const native = options.target === 'rn' || options.target === 'xtaro';
  const current = await fetchTree(fileKey, nodeId, native);
  if (typeof current.root.name === 'string') await options.onRootName?.(current.root.name);
  let baseline: FigmaSliceNode | undefined;
  if (base) {
    baseline =
      base.fileKey === fileKey && base.rootNodeId === nodeId
        ? current.root
        : (await fetchTree(base.fileKey, base.rootNodeId)).root;
  } else
    try {
      const file = await resolveWorkspacePath(options.workspace, '.d2c-cache/last-page.json');
      const last = JSON.parse(await fs.readFile(file, 'utf8'));
      if (last.fileKey && (last.rootNodeId || last.nodeId)) {
        if (
          !/^[a-zA-Z0-9_-]+$/.test(last.fileKey) ||
          !/^I?\d+:\d+(?:;I?\d+:\d+)*$/.test(last.rootNodeId ?? last.nodeId)
        )
          throw new Error('Invalid baseline');
        baseline =
          last.fileKey === fileKey && (last.rootNodeId ?? last.nodeId) === nodeId
            ? current.root
            : (await fetchTree(last.fileKey, last.rootNodeId ?? last.nodeId)).root;
        base = designTarget(
          `https://www.figma.com/design/${last.fileKey}/?node-id=${(last.rootNodeId ?? last.nodeId).replace(':', '-')}`,
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  const design = {
    figmaUrl: target.figmaUrl,
    ...(base ? { baseUrl: base.figmaUrl } : {}),
    ...(options.names ? { names: options.names } : {}),
  };
  const needsNames = requiredSliceNames(current.root, baseline, options.names);
  if (needsNames.length) {
    const issue = toolIssue('SLICE_NAMES_REQUIRED', 'TOOL_FAILED', context);
    throw new ToolIssue(sliceNamesRequiredFeedback(needsNames), issue.failure);
  }
  const plan = planSlices(current.root, baseline, options.names);
  const paint = planDesignPaint(current.root, options.target ?? 'h5', plan.items);
  total = plan.items.length + plan.missing.length;
  failed = plan.missing.length;
  const outDir = assertArtifactPath(
    path.posix.join(options.assetsDir.replace(/^\//, ''), `theme-${options.slug}`),
  );
  const prefix = `.d2c-cache/${fileKey}`;
  const partialPath = `${prefix}/slice-partial-${options.slug}.json`;
  const scope = hash(
    JSON.stringify([
      'server-slices-v2',
      ...(options.trimTransparentBackgrounds ? ['trim-transparent-backgrounds'] : []),
      options.scope,
      design,
      { root: current.root, revision: current.revision[1] ?? current.revision[0] },
      baseline ?? null,
      plan,
      outDir,
    ]),
  );
  // Ancestor properties may affect rendering; sibling subtrees do not invalidate an export.
  const nodeInputs = new Map<string, unknown>();
  const backgroundNodes = new Map<string, { node: FigmaSliceNode; parent: FigmaSliceNode }>();
  /** Include rendering ancestors and the full exported subtree, excluding sibling subtrees. */
  function indexNodes(node: FigmaSliceNode, ancestors: unknown[] = [], parent?: FigmaSliceNode) {
    if (parent && isBackgroundSlice(node.name)) backgroundNodes.set(node.id, { node, parent });
    const { children: _children, ...properties } = node;
    nodeInputs.set(node.id, [ancestors, node]);
    for (const child of node.children ?? []) indexNodes(child, [...ancestors, properties], node);
  }
  indexNodes(current.root);
  const hasRevision = current.revision.some(
    (value) => typeof value === 'string' && value.length > 0,
  );
  const scales = new Map(
    plan.items.map((item) => [
      item.nodeId,
      selectSliceScale(item.boundingBox, options.figmaBase ?? 375, item.name),
    ]),
  );
  const fingerprints = new Map(
    plan.items.map((item) => [
      item.nodeId,
      hash(
        JSON.stringify([
          isBackgroundSlice(item.name) ? 'server-background-v1' : 'server-slice-v2',
          ...(isBackgroundSlice(item.name) ? [options.trimTransparentBackgrounds === true] : []),
          options.scope,
          design,
          target,
          current.revision,
          outDir,
          item,
          nodeInputs.get(item.nodeId),
          { format: 'png', scale: scales.get(item.nodeId), use_absolute_bounds: true },
        ]),
      ),
    ]),
  );
  function matchesScale(entry: Entry) {
    const requested = scales.get(entry.nodeId);
    return (
      (entry.scale ?? 2) === requested ||
      (requested === 3 && entry.scale === 2 && entry.scaleFallback === true)
    );
  }
  let previous: z.infer<typeof checkpointSchema>['entries'] = [];
  try {
    const parsed = checkpointSchema.parse(
      JSON.parse(
        await fs.readFile(await resolveWorkspacePath(options.workspace, partialPath), 'utf8'),
      ),
    );
    // Legacy checkpoints remain usable only for the exact full-tree scope.
    previous = parsed.entries.filter((item) =>
      !matchesScale(item.entry)
        ? false
        : item.fingerprint
          ? hasRevision && item.fingerprint === fingerprints.get(item.entry.nodeId)
          : hasRevision && parsed.scope === scope,
    );
  } catch (error) {
    options.signal.throwIfAborted();
    if (
      !(error instanceof z.ZodError) &&
      !(error instanceof SyntaxError) &&
      (error as NodeJS.ErrnoException).code !== 'ENOENT'
    )
      throw error;
  }
  const manifestPath = `${prefix}/slice-manifest-${options.slug}.json`;
  // Preserve materialized history separately. Bytes prove integrity, not that an
  // old export still represents the current design or export recipe.
  const retained: Entry[] = [];
  const historical: Entry[] = [];
  try {
    const old = JSON.parse(
      await fs.readFile(await resolveWorkspacePath(options.workspace, manifestPath), 'utf8'),
    );
    {
      const sameDesign =
        !old.design || designTarget(old.design.figmaUrl).figmaUrl === target.figmaUrl;
      const theme = old.themes?.find((theme: { slug: string }) => theme.slug === options.slug);
      for (const { raw, history } of [
        ...(theme?.entries ?? []).map((raw: unknown) => ({ raw, history: false })),
        ...(old.history?.entries ?? []).map((raw: unknown) => ({ raw, history: true })),
      ]) {
        // Supplemental exports and legacy manifests may have no geometry fields.
        const entry = entrySchema.parse({
          parentName: null,
          renderWidth: null,
          renderHeight: null,
          bboxWidth: null,
          bboxHeight: null,
          sizeWarning: null,
          ...(raw as Record<string, unknown>),
        });
        const relative = assertArtifactPath(entry.filepath);
        if (path.posix.basename(relative) !== entry.filename) continue;
        try {
          const bytes = await fs.readFile(await resolveWorkspacePath(options.workspace, relative));
          if (
            bytes.length > 0 &&
            (old.design || nodeInputs.has(entry.nodeId)) &&
            (!entry.sha256 || entry.sha256 === hash(bytes)) &&
            (!entry.size || entry.size === bytes.length)
          )
            (history || !sameDesign ? historical : retained).push({
              ...entry,
              sha256: hash(bytes),
              size: bytes.length,
            });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
    }
  } catch (error) {
    if (
      !(error instanceof z.ZodError) &&
      !(error instanceof SyntaxError) &&
      (error as NodeJS.ErrnoException).code !== 'ENOENT'
    )
      throw error;
  }
  try {
    const exports = JSON.parse(
      await fs.readFile(
        await resolveWorkspacePath(options.workspace, `${prefix}/image-exports.json`),
        'utf8',
      ),
    );
    for (const exported of exports.images ?? []) {
      if (typeof exported.nodeId !== 'string' || !nodeInputs.has(exported.nodeId)) continue;
      const relative = assertArtifactPath(exported.path);
      if (
        path.posix.dirname(relative) !== outDir ||
        retained.some((entry) => entry.filepath === relative)
      )
        continue;
      try {
        const bytes = await fs.readFile(await resolveWorkspacePath(options.workspace, relative));
        if (!bytes.length) continue;
        retained.push({
          nodeId: exported.nodeId,
          name: exported.nodeId,
          filename: path.posix.basename(relative),
          filepath: relative,
          supplemental: true,
          parentName: null,
          renderWidth: null,
          renderHeight: null,
          bboxWidth: null,
          bboxHeight: null,
          sizeWarning: null,
          sha256: hash(bytes),
          size: bytes.length,
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw error;
  }
  for (const entry of retained) {
    if (
      matchesScale(entry) &&
      entry.fingerprint &&
      entry.fingerprint === fingerprints.get(entry.nodeId) &&
      hasRevision &&
      !previous.some((old) => old.entry.nodeId === entry.nodeId)
    ) {
      previous.push({
        entry,
        sha256: entry.sha256!,
        size: entry.size!,
        fingerprint: entry.fingerprint,
      });
    }
  }
  const entries: Entry[] = [];
  const saved: typeof previous = [];
  const contents = new Map<string, Entry>();
  const groups = new Map<string, Entry>();
  let failure: ToolIssue | undefined;
  const missingExports: Array<{ nodeId: string; name: string; filepath: string }> = [];
  let firstMissingExport: SliceDiagnosticError | undefined;
  /** 成功项已持久化后才记录断点；重启恢复时逐项复核图片摘要。 */
  async function checkpoint(entry: Entry, bytes: Buffer) {
    entry = {
      ...entry,
      sha256: hash(bytes),
      size: bytes.length,
      fingerprint: fingerprints.get(entry.nodeId),
    };
    entries.push(entry);
    saved.push({
      entry,
      sha256: hash(bytes),
      size: bytes.length,
      fingerprint: fingerprints.get(entry.nodeId),
    });
    const processed = new Set(saved.map((item) => item.entry.nodeId));
    await options.saveText(
      partialPath,
      JSON.stringify({
        scope,
        design,
        entries: [...saved, ...previous.filter((item) => !processed.has(item.entry.nodeId))],
      }),
    );
    completed++;
    await progress('exporting');
  }
  /** 即使第一张导出失败，恢复时也保留 slug 的设计归属，避免另一主题覆盖同目录。 */
  await options.saveText(partialPath, JSON.stringify({ scope, design, entries: previous }));
  // Revoke the previous current ledger before network/export work. If interrupted,
  // its paths remain historical and cannot pass IMG reconciliation as current.
  await options.saveText(
    manifestPath,
    JSON.stringify({
      design,
      currentEntriesVersion: 2,
      backgroundGeometryVersion: 1,
      history: { entries: [...retained, ...historical] },
      themes: [{ slug: options.slug, outDir, hit: 0, miss: total, confirmed: false, entries: [] }],
    }),
  );
  await progress('exporting');
  for (const item of plan.items) {
    await guard();
    const background = backgroundNodes.get(item.nodeId);
    const requestedScale = scales.get(item.nodeId)!;
    let scale = requestedScale;
    const destination = assertArtifactPath(`${outDir}/${item.filename}.png`);
    const bbW = item.boundingBox ? Math.round(item.boundingBox.width) : null;
    const bbH = item.boundingBox ? Math.round(item.boundingBox.height) : null;
    const group = item.visualKey
      ? `art:${item.visualKey}:${scale}`
      : !isBackgroundSlice(item.name) && item.listAncestor && item.imageRefKey && bbW !== null
        ? `${item.listAncestor}|${item.imageRefKey}|${bbW}x${bbH}|${scale}`
        : null;
    const old = previous.find(({ entry }) => entry.nodeId === item.nodeId);
    if (old && (old.entry.filepath === destination || old.entry.sharedFrom)) {
      assertArtifactPath(old.entry.filepath);
      let bytes: Buffer | undefined;
      try {
        bytes = await fs.readFile(
          await resolveWorkspacePath(options.workspace, old.entry.filepath),
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (bytes && bytes.length === old.size && hash(bytes) === old.sha256) {
        reused++;
        await checkpoint(old.entry, bytes);
        contents.set(hash(bytes), old.entry);
        if (group && !old.entry.scaleFallback) groups.set(group, old.entry);
        continue;
      }
    }
    let bytes: Buffer;
    let crop: BackgroundCrop | undefined;
    let shared = group ? groups.get(group) : undefined;
    try {
      if (shared)
        bytes = await fs.readFile(await resolveWorkspacePath(options.workspace, shared.filepath));
      else {
        async function exportImage(scale: number) {
          const { value: response, bytes: responseBytes } = await jsonRequest(
            `https://api.figma.com/v1/images/${fileKey}?${new URLSearchParams({ ids: item.nodeId, format: 'png', scale: String(scale), use_absolute_bounds: 'true' })}`,
            'export_image',
            item.nodeId,
          );
          // 仅在响应包含有效图片映射时，按节点处理缺少导出地址。
          if (
            response?.err ||
            !response?.images ||
            typeof response.images !== 'object' ||
            Array.isArray(response.images)
          )
            throw invalid('export_image', 'EXPORT_URL_MISSING', item.nodeId, responseBytes);
          const address = response.images[item.nodeId];
          return { address: typeof address === 'string' ? address.trim() : '', responseBytes };
        }
        let exported = await exportImage(scale);
        if (!exported.address && scale === 3) {
          await guard();
          scale = 2;
          exported = await exportImage(scale);
        }
        for (let attempt = 0; !exported.address && attempt < 2; attempt++) {
          await sleep(500 * 2 ** attempt, undefined, { signal: options.signal });
          await guard();
          exported = await exportImage(scale);
        }
        if (!exported.address) {
          missingExports.push({ nodeId: item.nodeId, name: item.name, filepath: destination });
          firstMissingExport ??= new SliceDiagnosticError({
            phase: 'export_image',
            reason: 'EXPORT_URL_MISSING',
            nodeId: item.nodeId,
            bytes: exported.responseBytes,
          });
          failed++;
          await progress('exporting');
          continue;
        }
        bytes = await options.request(exported.address, 'image');
        if (
          bytes.length < 24 ||
          !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
          bytes.readUInt32BE(16) < 1 ||
          bytes.readUInt32BE(20) < 1
        )
          throw invalid('download_image', 'INVALID_IMAGE', item.nodeId, bytes.length);
        // Trim only when the returned PNG maps to the requested absolute bounds.
        const bounds = background?.node.absoluteBoundingBox;
        if (
          options.trimTransparentBackgrounds &&
          background &&
          bounds &&
          backgroundGeometry(background.node, background.parent) &&
          Math.abs(bytes.readUInt32BE(16) - bounds.width * scale) <= 2 &&
          Math.abs(bytes.readUInt32BE(20) - bounds.height * scale) <= 2
        ) {
          const trimmed = await trimBackground(bytes, options.signal);
          if (trimmed) ({ image: bytes, crop } = trimmed);
        }
        const optimized = await compressImage(destination, bytes, options.signal);
        bytes = optimized.content;
        compression.beforeBytes += optimized.beforeBytes;
        compression.afterBytes += optimized.afterBytes;
        if (optimized.status !== 'unsupported') compression[optimized.status]++;
        shared = contents.get(hash(bytes));
      }
    } catch (error) {
      options.signal.throwIfAborted();
      if (!(error instanceof ToolIssue)) throw error;
      failed++;
      if (
        error.failure.cause instanceof SliceDiagnosticError &&
        /^\d{1,20}:\d{1,20}$/.test(item.nodeId)
      )
        error.failure.cause.diagnostic.nodeId ??= item.nodeId;
      if (error.feedback.action === 'user') {
        failure = error;
        await progress('exporting');
        break;
      }
      failure ??= error;
      await progress('exporting');
      continue;
    }
    await guard();
    const width = crop?.originalWidth ?? bytes.readUInt32BE(16),
      height = crop?.originalHeight ?? bytes.readUInt32BE(20);
    const bounds = background?.node.absoluteBoundingBox;
    const geometry =
      background &&
      bounds &&
      Math.abs(width - bounds.width * scale) <= 2 &&
      Math.abs(height - bounds.height * scale) <= 2
        ? backgroundGeometry(background.node, background.parent, crop)
        : undefined;
    const entry: Entry = {
      ...(geometry ? { background: geometry } : {}),
      nodeId: item.nodeId,
      ...(item.coveredNodeIds ? { coveredNodeIds: item.coveredNodeIds } : {}),
      ...(item.decorativeTextNodeIds ? { decorativeTextNodeIds: item.decorativeTextNodeIds } : {}),
      name: item.name,
      parentName: item.parentName ?? null,
      filename: shared?.filename ?? `${item.filename}.png`,
      filepath: shared?.filepath ?? destination,
      renderWidth: item.renderBounds ? Math.round(item.renderBounds.width) : null,
      renderHeight: item.renderBounds ? Math.round(item.renderBounds.height) : null,
      bboxWidth: item.boundingBox?.width ?? null,
      bboxHeight: item.boundingBox?.height ?? null,
      scale,
      ...(scale !== requestedScale ? { scaleFallback: true as const } : {}),
      sizeWarning:
        bbW !== null &&
        bbH !== null &&
        (Math.abs(width - bbW * scale) > 4 || Math.abs(height - bbH * scale) > 4)
          ? '切图尺寸与节点边界不一致'
          : null,
      ...(shared
        ? {
            sharedFrom: shared.nodeId,
            sharedFromReason:
              group && groups.has(group)
                ? item.visualKey
                  ? 'artwork-identical'
                  : 'list-isomorphic'
                : 'content-md5',
          }
        : {}),
    };
    if (!shared) await options.saveBinary(destination, bytes, requestedScale);
    await checkpoint(entry, bytes);
    contents.set(hash(bytes), entry);
    if (group && !entry.scaleFallback) groups.set(group, entry);
  }
  await progress('saving');
  const completedCount = entries.length;
  const paths = new Set(entries.map((entry) => entry.filepath));
  // History is not consumed by reconcile, inspectSliceManifest, or storeSliceCache.
  // Drop records whose path has just been replaced; keep the rest for auditing.
  const history = [
    ...new Map(
      [...retained, ...historical]
        .filter((entry) => !paths.has(entry.filepath))
        .map((entry) => [JSON.stringify([entry.nodeId, entry.filepath, entry.sha256]), entry]),
    ).values(),
  ];
  const manifest = {
    design,
    ...(paint.length ? { paint } : {}),
    currentEntriesVersion: 2,
    backgroundGeometryVersion: 1,
    history: { entries: history },
    generatedAt: new Date().toISOString(),
    mode: baseline ? 'aligned-to-base' : 'standalone',
    compression,
    themes: [
      {
        slug: options.slug,
        outDir,
        hit: entries.length,
        miss: total - completedCount,
        confirmed: completedCount === total,
        entries,
        ...(missingExports.length ? { missingExports } : {}),
      },
    ],
  };
  await options.saveText(manifestPath, JSON.stringify(manifest));
  if (failure) throw failure;
  if (firstMissingExport)
    throw toolIssue(
      'SLICE_EXPORT_INCOMPLETE',
      'FIGMA_EXPORT_URL_MISSING',
      context,
      {
        path: manifestPath,
        resource: false,
        detail: `已完成 ${completedCount} 项，${missingExports.length} 张未取得导出地址，首个缺图节点 ${firstMissingExport.diagnostic.nodeId}。缺图列表在清单的 missingExports。`,
      },
      firstMissingExport,
    );
  if (plan.missing.length)
    throw toolIssue(
      'SLICE_ALIGNMENT_REQUIRED',
      'SLICE_ALIGNMENT_FAILED',
      context,
      {
        detail: `缺失 ${plan.missing.length} 个基线切图槽位：${JSON.stringify(plan.missing.slice(0, 20).map((name) => name.slice(0, 60))).slice(0, 1800)}`,
      },
      new SliceDiagnosticError({
        phase: 'manifest',
        reason: 'MANIFEST_INCOMPLETE',
      }),
    );
  if (completedCount !== total) throw invalid('manifest', 'MANIFEST_INCOMPLETE');
  return { reused: reused > 0, total: entries.length, manifest };
}
