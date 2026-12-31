import {
  analyzeAcceptanceScopeAsync,
  type AcceptanceScope,
  type AcceptanceScopeInput,
} from './agent/acceptanceScope';
import { SessionError } from '../session/access';
import { sliceAlpha, type SliceAlpha } from './sliceAlpha';
import type { SliceBinding } from '../preview/sliceAudit';
import { supplementalArtwork } from './autoSlices';
import {
  reconcileMergedImages,
  type MergedEntry,
  mergedSliceSummary,
  nestedSliceTarget,
  prioritizeMergedSlice,
  reusablePng,
} from './mergedSlices';
import { paintCoverage } from './paintCoverage';
import type { PaintPlan } from './designPaint';
import { isBackgroundSlice } from './backgroundGeometry';
import { selectSliceScale } from './sliceScale';
import { subagentBlockDirectory } from './agent/subagentTools';
import { flatEditTarget, planFlatUpdate, type FlatSourceUpdate } from './flatEntry';
import { defaultFontFaces, type FontFace } from '@/config/fontFaces';
import { injectFontFaces } from './fontFaces';
import { normalizeFigmaArguments } from './figmaArguments';
import { blockReferenceTextIds } from './ruleScan/referenceText';
import { blockRuleScopeArgs } from './ruleScan/blockRuleScope';
import {
  designNodeFilename,
  provePageScope,
  runPageRules,
  type PageScope,
} from './ruleScan/pageScope';
import { createFigmaDesignContext } from './designContext';
import { materializeExportImage } from './exportImage';
import { SliceDiagnosticError } from './sliceDiagnostics';
import { nativeImageSource } from './nativeImageSource';
import { hasLocalImageUrl, modelImageConfig } from './imagePolicy';
import { invalidBlockDirectory } from '../utils/blockPaths';
import {
  inspectSliceManifest,
  designTarget,
  sliceDesignSchema,
  sliceScope,
  sliceHash,
  verifySliceEvidence,
  automaticSliceManifest,
  type SliceEvidence,
  type SliceFile,
} from './sliceCache';
import { scriptProcessPrelude } from './scriptProcess';
import { throwFigmaScriptFailure, type ScriptNetworkFailure } from './scriptFailure';
import type { SliceProgress } from './sliceProgress';
import { supplementalFingerprint } from './sliceReuse';
import { prepareSlices } from './slices';
import { createSliceNetwork } from './sliceNetwork';
import { execFile } from 'node:child_process';
import { imageRuntimePath } from '../lottie/nativeLoader';
import { isLottieModulePath } from '../../../shared/lottieModule';
import { importWorkspaceAnimation } from '../lottie/agent';
import type { prepareLottieModule } from '../lottie/import';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { createScriptNetworkPrelude } from './scriptNetwork';
import {
  assertArtifactPath,
  isExecutionDocument,
  normalizeRelativePath,
  resolveWorkspacePath as resolvePath,
} from '../utils/paths';
import { watchControl } from './runControl';
import type { GenerationTools, SliceDesign } from './types';
import { nativeRuleScanRevision, type NativeRuleScanResult } from './ruleScan/index';
import { inspectNativeScan } from './ruleScan/report';
import { nativeScanDiagnostic, prepareRuleReuse } from './ruleScan/reuse';
import { recordRuleReuse } from './toolTiming';
import { copyScope, coverageIssues, unchangedCoverage } from './ruleScan/localBaseline';
import { completeCopyCheck, copyEditChanges, type CopyChange } from './ruleScan/copyEdit';
import { blockRuleRoot, invalidBlockScope } from './ruleScan/blockScope';
import { englishSliceName, validateSliceNames } from './sliceNames';
import {
  executionError,
  RunExecutionError,
  type FailureCommand,
  type FailureContext,
  type FailureTool,
} from './errors';
import type { restoreExecutionWorkspace } from './workspace';

import { ToolIssue, toolFeedback, toolIssue } from './toolFeedback';
import { compressImage } from '../utils/compressImage';
import {
  compactFigmaCacheForStorage,
  compactFigmaNodeForModel,
  inspectFigmaNode,
  inspectFigmaSubtree,
} from './figmaNode';
import {
  createRulesWorkspace,
  runRulesReport,
  createRuleImageMap,
  ruleImageMappingReport,
  RuleImageMappingError,
  type RuleImage,
} from './rulesWorkspace';
import {
  designReferencePaths,
  readDesignPng,
  isDesignReferenceRoot,
  persistDesignReference,
} from './designReference';
import {
  requiredRnImages,
  imageSliceExpectations,
  appendImageCoverage,
  type ImageCoverageIssue,
  type SliceReference,
} from './imageCoverage';
import { inspectRnImageReferences } from './rnImageReferences';
import { normalizeReadPath, resolveWorkspaceReadPath } from '../utils/readPath';
import { flatProblem, inlineBlockStyles, inspectGenerationDelivery } from './delivery';
import { editFileFragments } from './editFile';
import { generationPlan } from './generationPlan';
const executeFile = promisify(execFile);
const figmaCommands: FailureCommand[] = [
  'verify-token',
  'cache-check',
  'fetch-node',
  'inspect-node',
  'export-image',
  'screenshot',
];

const networkPrelude = createScriptNetworkPrelude();

/**
 * 基于已恢复工作区装配文件及固定脚本能力，并在本轮内跟踪 Figma、切图和规则证据。
 * 文本/二进制通过调用方持久化，临时目录仅供执行；不开放 shell 或生成代码执行能力。
 * @param input 私有执行目录、限额、取消/租约检查及可信存储与凭据回调。
 * @returns SDK 工具和最终校验器；后续 mutation 会使已有 merge 报告失效。
 */
export async function createGenerationTools(input: {
  prepareLottie?: (
    source: Parameters<typeof prepareLottieModule>[0],
  ) => ReturnType<typeof prepareLottieModule>;
  sliceBindings?: Map<string, SliceBinding[]>;
  sliceIssues?: () => boolean;
  ruleRecord?: Pick<
    ReturnType<typeof import('../rules/record').ruleRecorder>,
    'report' | 'review' | 'match' | 'check' | 'slices' | 'timing'
  >;
  restored: Omit<Awaited<ReturnType<typeof restoreExecutionWorkspace>>, 'bundle' | 'missingImages'>;
  assetUrls?: () => Record<string, string>;
  trackLocalEditEvidence?: boolean;
  copyRequest?: Pick<CopyChange, 'before' | 'after'>;
  savedFiles?: ReadonlyArray<{ path: string; sha256: string; kind?: string; size?: number }>;
  reusableLegacyManifests?: string[];
  figmaUrl: string | null;
  verifiedDesigns?: readonly string[];
  verifiedRuleDesigns?: readonly string[];
  target: 'h5' | 'rn';
  proxyUrl: string;
  allowedHosts: string[];
  textFileBytes: number;
  fontFaces?: readonly FontFace[];
  uploadBytes: number;
  signal: AbortSignal;
  progress?: (value: SliceProgress) => Promise<void>;
  token: () => Promise<string>;
  redact: (value: string) => string;
  save: (relative: string, content: string, internal: boolean) => Promise<void>;
  saveFlatPair?: (block: FlatSourceUpdate, page: FlatSourceUpdate) => Promise<void>;
  saveBinary: (relative: string, content: Buffer, webpScale?: 2 | 3) => Promise<void>;
  remove: (relative: string) => Promise<void>;
  localScope?: () => boolean;
  pendingGuidance?: () => Promise<boolean>;
  assertLease: () => Promise<void>;
  onFigmaRoot?: (name: string) => Promise<void>;
  onFigmaDesign?: (address: string) => Promise<void>;
}) {
  const { restored } = input;
  const readImages = new Map<string, { mimeType: string; data: Buffer }>();
  const skillRoot = `templates/skills/${input.target === 'h5' ? 'pp-d2c' : 'pp-d2c-rn'}`;
  const scriptHashes = new Map<string, string>();
  /** Figma与规则脚本按同一资源修订读取，切图由服务端函数实现。 */
  function scriptPath(name: string) {
    return path.join(restored.resources, skillRoot, 'bin', name);
  }
  /** 记录固定脚本摘要，调用前复核；网络前置代码独占写入本轮目录供可信子进程加载。 */
  for (const name of ['figma.mjs', 'check-rules.mjs']) {
    scriptHashes.set(
      name,
      createHash('sha256')
        .update(await fs.readFile(scriptPath(name)))
        .digest('hex'),
    );
  }

  const processPrelude = path.join(restored.directory, 'process.mjs');
  await fs.writeFile(processPrelude, scriptProcessPrelude, { flag: 'wx', mode: 0o400 });
  const prelude = path.join(restored.directory, 'network.mjs');
  await fs.writeFile(prelude, networkPrelude, { flag: 'wx', mode: 0o400 });
  const designs = createFigmaDesignContext(input.figmaUrl, input.verifiedDesigns);
  const referenceKey = (target: ReturnType<typeof designTarget>, id = target.rootNodeId) =>
    JSON.stringify([new URL(target.figmaUrl).hostname, target.fileKey, id]);
  const fetchedRuleDesigns = new Set(
    input.verifiedRuleDesigns?.map((url) => referenceKey(designTarget(url))),
  );
  let fileKey: string | undefined;
  let defaultNode: string | undefined;
  let boundDesign: SliceDesign | undefined;
  let sessionNameRead = false;
  /** 仅未绑定且目标唯一时使用成功调用的默认值；主题切换不能改写主稿。 */
  function refreshDesign() {
    const target = designs.current();
    fileKey = target?.fileKey;
    defaultNode = target?.rootNodeId;
    boundDesign = target ? { figmaUrl: target.figmaUrl } : undefined;
  }
  refreshDesign();
  /** 在串行工具执行点核对委派时目标，避免排队期间发生默认稿切换。 */
  function assertDesignScope(scope?: { figmaUrl?: string | null }) {
    if (
      scope &&
      Object.hasOwn(scope, 'figmaUrl') &&
      scope.figmaUrl !== (designs.current()?.figmaUrl ?? null)
    )
      throw toolIssue(
        'FIGMA_ARGUMENT_CONFLICT',
        'FIGMA_ADDRESS_MISSING',
        { stage: 'tool', tool: 'delegate_agent' },
        {
          detail:
            '委派设计目标已变化，本次未执行；请交回主 Agent 核对并重建子任务，不能借用新的默认稿。',
        },
      );
  }
  const priorFiles = new Map<string, string>();
  const nodeProofs = new Map<string, ReadonlyMap<string, string>>();
  const activeSlices = new Map<string, SliceDesign>();
  const alphaByPath = new Map<string, SliceAlpha>();
  function transparentNotice(entries: Array<{ nodeId: string; filepath: string }>) {
    const ids = entries.filter((e) => alphaByPath.get(e.filepath) === 'empty').map((e) => e.nodeId);
    return ids.length
      ? {
          transparentCount: ids.length,
          transparentNodes: ids.slice(0, 12),
          imageHint:
            '全透明 PNG 不算有效视觉交付。先检查设计描边与边界，虚线可按设计用 CSS 绘制，保留节点标识并截图复验。不要重复导出同一空图。',
        }
      : {};
  }
  // Cheap candidate lookup only. Recheck evidence and subtree before returning a cached URL.
  const mergedIds = new Map<string, Set<string>>();
  const sliceClaims = new Map<string, SliceDesign>();
  const exportOwners = new Map<string, Set<string>>();
  /** 节点身份含文件，不能用跨文件碰巧相同的 nodeId 授权覆盖。 */
  function claimImage(relative: string, key: string, nodeId: string) {
    const owners = exportOwners.get(relative) ?? new Set<string>();
    owners.add(`${key}/${nodeId}`);
    exportOwners.set(relative, owners);
  }
  /** 目标身份不包含命名和基线；同 slug 不能跨文件或跨根覆盖图片目录。 */
  function sameTarget(a: SliceDesign, b: SliceDesign) {
    return designTarget(a.figmaUrl).figmaUrl === designTarget(b.figmaUrl).figmaUrl;
  }
  let mutation = 0;
  const changedSources = new Set<string>();
  const acceptanceChanges = new Set<string>();
  const originals = new Map<string, string>();
  let originalBytes = 0;
  // undefined 表示尚无产物写入，null 表示已涉及区块外或多个区块。
  let writtenBlock: string | null | undefined;
  const ruleWritePaths = new Set<string>();
  let requiresRules = false;
  let copyEdit:
    | { file: string; changes: CopyChange[]; revision: number; page?: string }
    | undefined;
  let copyBaseline:
    | { file: string; original: string; currentHash: string; change: CopyChange }
    | undefined;
  let localEvidence:
    | { entry: string; mutation: number; inputs: string; historical: number; change: CopyChange }
    | undefined;
  let recoveredRoot: { file: string; digest: string } | undefined;
  let copyFailure = input.trackLocalEditEvidence ? 'copy_edit_missing' : 'tracking_disabled';
  // 仅平台核验后迁移的报告可与同一笔源码修改共存。模型写入仍推进修订并使证据失效。
  const migratedReports = new Set<string>();
  /** 平铺入口可以直接编辑，也可以随区块原子派生。目录提示不能充当节点归属证据。 */
  function flatEntryDirectory(file: string) {
    if (
      !flat ||
      file.split('/').includes('blocks') ||
      !/^(index|App|Page)\.[jt]sx$/i.test(path.posix.basename(file))
    )
      return;
    return path.posix.dirname(file);
  }
  /** 仅允许同一入口的规范区块层级，不扩展到兄弟页面或普通子目录。 */
  function nestedReport(entry: string, report: string) {
    return (
      report.startsWith(entry + '/blocks/') &&
      /^(?:blocks\/[^/]+\/)+rule-hits\.json$/.test(report.slice(entry.length + 1)) &&
      !invalidBlockDirectory(report)
    );
  }
  // 与局部自证独立。即使能复核历史设计判断，仍要对本次源码执行真实规则脚本。
  const verifiedSources = new Set<string>();
  let designInputsChanged = false;
  // 单轮只缓存最近一次同输入的设计计算。报告完整性、源码脚本和浏览器验收始终独立执行。
  let lastDesignScan: { key: string; scan: NativeRuleScanResult } | undefined;
  const digestText = (value: string) => createHash('sha256').update(value).digest('hex');
  /** 只有本次恢复的稳定文件可用于跨指纹复核，不认领模型临时补写的报告。 */
  function savedText(file: string, text: string, kind: 'source' | 'internal') {
    const matches = input.savedFiles?.filter((item) => item.path === file);
    return (
      matches?.length === 1 &&
      matches[0].kind === kind &&
      matches[0].sha256 === synced.get(file) &&
      matches[0].sha256 === digestText(text)
    );
  }
  const originalDesign = designs.current()?.figmaUrl;
  const originalAssetUrls = JSON.stringify(input.assetUrls?.() ?? {});
  // export default 后的 JSX 属性属于页面实现，依赖只取模块声明或加载调用。
  const fixedReferences = (content: string) =>
    [
      ...content.matchAll(
        /(?:data-node-id|nodeId)\s*[:=]\s*\{?\s*["'`][^"'`]+["'`]|\b(?:import|require|export(?!\s+default\b))\b[^\n;"']*["'][^"'\n]+["']|\burl\(\s*[^)]+\)|https?:\/\/[^\s"'\x60)]+/g,
      ),
    ]
      .map((match) => match[0].replace(/\s+/g, ''))
      .sort()
      .join('\n');
  let animationMerge: { key: string; output: string } | undefined;
  let passingRuleCheck:
    | { path: string; mode: 'block' | 'merge'; mutation: number; inputs: string }
    | undefined;
  function recordRuleWrite(relative: string) {
    if (/\.(?:[cm]?[jt]sx?|s?css|sass|less)$/i.test(relative)) acceptanceChanges.add(relative);
    if (input.trackLocalEditEvidence) ruleWritePaths.add(relative);
    if (writtenBlock === null) return;
    const directory = subagentBlockDirectory(relative);
    writtenBlock = directory && (!writtenBlock || writtenBlock === directory) ? directory : null;
  }
  let validationAttempted = false;
  let report:
    | {
        path: string;
        mutation: number;
        passed: boolean;
        complete: boolean;
        reportPath: string;
        inputs: string;
      }
    | undefined;
  const synced = new Map((input.savedFiles ?? []).map((file) => [file.path, file.sha256]));
  /** 任务说明的更新不会改变验收输入，源码、扫描报告和设计资产仍逐项绑定。 */
  const ruleInputs = () =>
    JSON.stringify([
      designs.current()?.figmaUrl,
      input.assetUrls?.() ?? {},
      [...synced].filter(([file]) => !file.endsWith('.d2c-tasks.md') || !isExecutionDocument(file)),
    ]);
  /** 区块补审只证明其自身。直接写入入口时，须核对同页、同修订、同输入的合并结果。 */
  function entryAfterBlock(entry: string) {
    const checked = passingRuleCheck;
    if (!ruleWritePaths.has(entry) || checked?.mode !== 'block' || checked.mutation !== mutation)
      return;
    const page = path.posix.dirname(entry);
    if (checked.path !== page && !nestedReport(page, checked.path + '/rule-hits.json')) return;
    const inputs = ruleInputs();
    if (checked.inputs !== inputs) return;
    if (report?.path === page && report.mutation === mutation && report.inputs === inputs)
      return report.passed ? 'passed' : 'failed';
    return 'needsMerge';
  }
  let syncQueue: Promise<void> = Promise.resolve();
  const assetFiles = new Map(
    (input.savedFiles ?? [])
      .filter((file) => file.kind === 'asset')
      .map((file) => [file.path, file]),
  );
  /** 平台使用原包的自动切图策略；这只调整临时执行配置，不修改固定资源及工作区配置。 */
  const configFile = path.join(restored.workspace, 'pp-d2c.config.json');
  const executionConfig = JSON.parse(await fs.readFile(configFile, 'utf8'));
  const flat = input.target === 'h5';
  executionConfig.merge = { ...executionConfig.merge, mode: flat ? 'flat' : 'component' };
  executionConfig.slice = { ...executionConfig.slice, confirmBeforeContinue: false };
  await fs.chmod(configFile, 0o600);
  try {
    await fs.writeFile(configFile, JSON.stringify(executionConfig, null, 2));
  } finally {
    await fs.chmod(configFile, 0o400);
  }
  /** cache-check 的真实设计稿版本参与摘要，远端更新后旧图片不能继续复用。 */
  async function currentScope(design: SliceDesign = boundDesign!) {
    const target = designTarget(design.figmaUrl);
    const scope = sliceScope(
      target.figmaUrl,
      input.target,
      restored.configHash,
      restored.bundleHash,
      design,
    );
    let revision: unknown = null;
    try {
      revision =
        JSON.parse(
          await fs.readFile(
            await resolvePath(restored.workspace, `.d2c-cache/${target.fileKey}/meta.json`),
            'utf8',
          ),
        ).lastModified ?? null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    let baseRevision: unknown = null;
    if (design.baseUrl) {
      const base = designTarget(design.baseUrl);
      try {
        baseRevision =
          JSON.parse(
            await fs.readFile(
              await resolvePath(restored.workspace, `.d2c-cache/${base.fileKey}/meta.json`),
              'utf8',
            ),
          ).lastModified ?? null;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    return sliceHash(
      JSON.stringify([
        input.target === 'h5' ? 'paint-v1' : 'paint-v2',
        input.target,
        scope,
        revision,
        ...(design.baseUrl ? [baseRevision] : []),
      ]),
    );
  }
  /** 缓存路径由设计稿和 slug 确定，不接受模型指定的证据位置。 */
  function slicePaths(slug: string, design: SliceDesign = boundDesign!) {
    const { fileKey } = designTarget(design.figmaUrl);
    return {
      manifest: `.d2c-cache/${fileKey}/slice-manifest-${slug}.json`,
      evidence: `.d2c-cache/${fileKey}/slice-evidence-${slug}.json`,
    };
  }
  /** 只有提交稳定存储后的图片才参与复用，复核临时副本字节与摘要。 */
  async function currentSliceFiles(): Promise<SliceFile[]> {
    const result = [];
    for (const file of assetFiles.values()) {
      const content = await fs.readFile(await resolvePath(restored.workspace, file.path));
      const digest = sliceHash(content);
      if (file.path.endsWith('.png')) alphaByPath.set(file.path, await sliceAlpha(content, digest));
      result.push({
        path: file.path,
        kind: 'asset',
        sha256: digest,
        size: content.length,
      });
    }
    return result;
  }
  /** 缓存及证据由服务端保存，写成功后才推进本轮摘要。 */
  async function saveCacheText(relative: string, content: string) {
    const digest = sliceHash(content);
    if (synced.get(relative) === digest) return;
    await input.assertLease();
    input.signal.throwIfAborted();
    await input.save(relative, content, true);
    const filename = await resolvePath(restored.workspace, relative);
    await fs.mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
    await fs.writeFile(filename, content, { mode: 0o600 });
    synced.set(relative, digest);
  }
  /** 校验通过的旧清单按自动策略适配原包 gate，并记录纯缓存完整性证据。 */
  async function storeSliceCache(
    slug: string,
    inspected: ReturnType<typeof inspectSliceManifest>,
    design: SliceDesign = boundDesign!,
  ) {
    const paths = slicePaths(slug, design);
    const content = automaticSliceManifest(inspected.value);
    await saveCacheText(paths.manifest, content);
    const evidence: SliceEvidence = {
      version: 1,
      scope: await currentScope(design),
      slug,
      manifestHash: sliceHash(content),
      design,
      images: inspected.images,
    };
    await saveCacheText(paths.evidence, JSON.stringify(evidence));
    activeSlices.set(slug, design);
    if (input.sliceBindings && boundDesign && sameTarget(design, boundDesign)) {
      const bindings: SliceBinding[] = [];
      for (const e of inspected.value.themes[0].entries) {
        const alpha = alphaByPath.get(e.filepath) ?? 'unknown';
        if (
          /^\d{1,20}:\d{1,20}$/.test(e.nodeId) &&
          (/^img(?:-|$)/i.test(e.name) || alpha === 'empty')
        )
          bindings.push({ id: e.nodeId, path: e.filepath, alpha });
      }
      if (bindings.length) input.sliceBindings.set(slug, bindings);
      else input.sliceBindings.delete(slug);
    }
    const ids = new Set<string>();
    for (const entry of inspected.value.themes[0].entries as MergedEntry[]) {
      if (!entry.coveredNodeIds?.length) continue;
      ids.add(entry.nodeId);
      for (const id of entry.coveredNodeIds) ids.add(id);
    }
    mergedIds.set(slug, ids);
    sliceClaims.set(slug, design);
    for (const theme of inspected.value.themes)
      for (const entry of theme.entries)
        claimImage(entry.filepath, designTarget(design.figmaUrl).fileKey, entry.nodeId);
    return inspected;
  }
  /** 复用严格核对固定输入及图片；缺证据的旧确认轮次只按数据库核实的清单迁移。 */
  async function reuseSlices(slug: string, design: SliceDesign = boundDesign!) {
    const paths = slicePaths(slug, design);
    let inspected: ReturnType<typeof inspectSliceManifest>;
    try {
      const content = await fs.readFile(
        await resolvePath(restored.workspace, paths.manifest),
        'utf8',
      );
      const files = await currentSliceFiles();
      let raw: unknown;
      try {
        raw = JSON.parse(
          await fs.readFile(await resolvePath(restored.workspace, paths.evidence), 'utf8'),
        );
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code !== 'ENOENT' ||
          !input.reusableLegacyManifests?.includes(paths.manifest) ||
          synced.get(paths.manifest) !== sliceHash(content)
        )
          return null;
      }
      // 旧 2 倍小图不能通过完整批次捷径跳过新倍率选择。
      const oldManifest = JSON.parse(content);
      if (
        oldManifest.backgroundGeometryVersion !== 1 &&
        oldManifest.themes?.[0]?.entries?.some((entry: { name?: string }) =>
          isBackgroundSlice(entry.name ?? ''),
        )
      )
        return null;
      if (
        oldManifest.themes?.[0]?.entries?.some(
          (entry: {
            supplemental?: boolean;
            scale?: number;
            scaleFallback?: boolean;
            bboxWidth?: number;
            bboxHeight?: number;
            name?: string;
          }) =>
            !entry.supplemental &&
            selectSliceScale(
              { width: entry.bboxWidth, height: entry.bboxHeight },
              executionConfig.unit?.figmaBase ?? 375,
              entry.name,
            ) === 3 &&
            (entry.scale ?? 2) < 3 &&
            !(raw && entry.scale === 2 && entry.scaleFallback === true),
        )
      )
        return null;
      inspected = raw
        ? verifySliceEvidence(raw, content, await currentScope(design), slug, files)
        : inspectSliceManifest(content, slug, files);
    } catch (error) {
      if (input.signal.aborted) input.signal.throwIfAborted();
      return null;
    }
    return storeSliceCache(slug, inspected, design);
  }

  /** 由可信存储定位生成只读地址表，模型不能自行写入或覆盖该映射。 */
  async function publishAssetUrls(force = false, key = fileKey) {
    const assetUrlsPath = key ? `.d2c-cache/${key}/asset-urls.json` : undefined;
    if (!assetUrlsPath || !input.assetUrls) return;
    const images = input.assetUrls();
    if (!force && !Object.keys(images).length && !synced.has(assetUrlsPath)) return;
    const content = input.redact(JSON.stringify({ images }, null, 2));
    const digest = createHash('sha256').update(content).digest('hex');
    if (synced.get(assetUrlsPath) === digest) return;
    await input.assertLease();
    input.signal.throwIfAborted();
    await input.save(assetUrlsPath, content, true);
    const filename = await resolvePath(restored.workspace, assetUrlsPath);
    await fs.mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
    await fs.writeFile(filename, content, { mode: 0o600 });
    synced.set(assetUrlsPath, digest);
  }
  await publishAssetUrls();
  /** 只恢复稳定的内部证据，不从聊天文本或未受保护文件恢复主题上下文。 */
  for (const file of input.savedFiles ?? []) {
    const match = file.path.match(
      /^\.d2c-cache\/([a-zA-Z0-9_-]+)\/slice-(evidence|partial|manifest)-([a-z0-9][a-z0-9-]{0,63})\.json$/,
    );
    const exports = file.path.match(/^\.d2c-cache\/([a-zA-Z0-9_-]+)\/image-exports\.json$/);
    if (exports) {
      const raw = JSON.parse(
        await fs.readFile(await resolvePath(restored.workspace, file.path), 'utf8'),
      );
      for (const entry of raw.images ?? []) {
        if (typeof entry.nodeId !== 'string' || !/^\d+:\d+$/.test(entry.nodeId)) continue;
        claimImage(assertArtifactPath(entry.path), exports[1], entry.nodeId);
      }
    }
    if (!match) continue;
    let design: SliceDesign | undefined;
    try {
      const raw = JSON.parse(
        await fs.readFile(await resolvePath(restored.workspace, file.path), 'utf8'),
      );
      design = raw.design
        ? sliceDesignSchema.parse(raw.design)
        : match[1] === fileKey
          ? boundDesign
          : undefined;
      if (!design || designTarget(design.figmaUrl).fileKey !== match[1]) continue;
      designTarget(design.figmaUrl);
      if (design.baseUrl) designTarget(design.baseUrl);
      validateSliceNames(design.names ?? {});
      const entries =
        match[2] === 'partial'
          ? raw.entries?.map((item: { entry: unknown }) => item.entry)
          : raw.themes?.flatMap((theme: { entries: unknown[] }) => theme.entries);
      for (const entry of entries ?? []) {
        if (typeof entry.nodeId === 'string')
          claimImage(assertArtifactPath(entry.filepath), match[1], entry.nodeId);
      }
    } catch {
      continue;
    }
    const slug = match[3];
    const claimed = sliceClaims.get(slug);
    if (claimed && !sameTarget(claimed, design))
      throw new RunExecutionError('VALIDATION_FAILED', { stage: 'validation' });
    if (!claimed || match[2] === 'partial') sliceClaims.set(slug, design);
  }
  for (const [slug, design] of sliceClaims) await reuseSlices(slug, design);
  for (const manifest of input.reusableLegacyManifests ?? []) {
    const match = manifest.match(/\/slice-manifest-([a-z0-9][a-z0-9-]{0,63})\.json$/);
    if (match && manifest.startsWith(`.d2c-cache/${fileKey}/`)) await reuseSlices(match[1]);
  }

  /** 路径和证据结构违规使用固定分类，不把解析器的原始消息送给 SDK。 */
  function validate<T>(action: () => T): T {
    try {
      return action();
    } catch (error) {
      throw executionError(error, 'VALIDATION_FAILED', { stage: 'validation' });
    }
  }
  /** 路径边界含符号链接检查，拒绝时保留原始校验异常。 */
  async function resolveWorkspacePath(root: string, relative: string) {
    try {
      return await resolvePath(root, relative);
    } catch (error) {
      throw executionError(error, 'VALIDATION_FAILED', { stage: 'validation' });
    }
  }

  /** 读取有界 UTF-8，拒绝符号链接；资源读取限于固定包，不执行生成代码。 */
  async function read(
    relative: string,
    resource: boolean,
    offset = 0,
    length = 8000,
    maxBytes?: number,
  ) {
    const requestedPath = relative;
    /** 先拒绝无效参数并交回模型纠正，文件系统及符号链接错误仍按运行异常处理。 */
    try {
      relative = normalizeReadPath(relative);
    } catch {
      throw toolIssue(
        'INVALID_ARGUMENT',
        'VALIDATION_FAILED',
        { stage: 'tool', tool: 'read_file' },
        {
          path: requestedPath.slice(0, 1024),
          resource,
          detail:
            '读取路径须位于当前工作区或固定资源包内。请用 list_files 核对真实路径后重新读取；本次未读取文件。',
        },
      );
    }
    let filename: string;
    try {
      filename = await resolveWorkspaceReadPath(
        resource ? restored.resources : restored.workspace,
        requestedPath,
      );
    } catch (error) {
      throw executionError(error, 'VALIDATION_FAILED', { stage: 'validation' });
    }
    try {
      const info = await fs.stat(filename);
      const imageType = !resource
        ? (
            {
              '.png': 'image/png',
              '.jpg': 'image/jpeg',
              '.jpeg': 'image/jpeg',
              '.webp': 'image/webp',
            } as Record<string, string>
          )[path.extname(relative).toLowerCase()]
        : undefined;
      if (
        !info.isFile() ||
        info.size >
          (imageType ? Math.min(input.uploadBytes, 10 * 1024 * 1024) : input.textFileBytes)
      )
        throw new RunExecutionError('VALIDATION_FAILED', { stage: 'validation' });
      let bytes: Buffer;
      if (maxBytes === undefined) {
        bytes = await fs.readFile(filename);
      } else {
        // A speculative read must stay bounded even when the file grows after stat.
        if (info.size > maxBytes)
          throw new RunExecutionError('VALIDATION_FAILED', { stage: 'validation' });
        const handle = await fs.open(filename, 'r');
        try {
          const buffer = Buffer.alloc(info.size + 1);
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
          if (bytesRead !== info.size)
            throw new RunExecutionError('VALIDATION_FAILED', { stage: 'validation' });
          bytes = buffer.subarray(0, bytesRead);
        } finally {
          await handle.close();
        }
      }
      if (imageType) {
        const valid =
          imageType === 'image/png'
            ? bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
            : imageType === 'image/jpeg'
              ? bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))
              : bytes.toString('ascii', 0, 4) === 'RIFF' &&
                bytes.toString('ascii', 8, 12) === 'WEBP';
        if (!valid)
          return input.redact(
            JSON.stringify(toolFeedback('NON_TEXT_FILE', { path: relative, resource })),
          );
        const imageRef = `artifact://${createHash('sha256').update(bytes).digest('hex')}`;
        readImages.delete(imageRef);
        readImages.set(imageRef, { mimeType: imageType, data: bytes });
        if (readImages.size > 4) readImages.delete(readImages.keys().next().value!);
        return input.redact(
          JSON.stringify({
            ok: true,
            path: relative,
            imageRef,
            mimeType: imageType,
            size: bytes.length,
            message: '工作区图片已读取，视觉输入在模型请求时载入；图片不使用文本分页。',
          }),
        );
      }
      let raw: string;
      try {
        raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        return input.redact(
          JSON.stringify(toolFeedback('NON_TEXT_FILE', { path: relative, resource })),
        );
      }
      const text =
        !resource && relative === 'pp-d2c.config.json'
          ? JSON.stringify(modelImageConfig(JSON.parse(raw)), null, 2)
          : raw;
      return input.redact(
        JSON.stringify({
          sha256: createHash('sha256').update(bytes).digest('hex'),
          totalCharacters: text.length,
          offset,
          content: text.slice(offset, offset + length),
          nextOffset: offset + length < text.length ? offset + length : null,
        }),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
      /** 缺失是可纠正的读取结果；不创建文件、不绕过路径及租约校验。 */
      return input.redact(
        JSON.stringify(toolFeedback('FILE_NOT_FOUND', { path: relative, resource })),
      );
    }
  }
  /** 只遍历普通文件且不跟随链接，配置和临时截图不作为产物。 */
  async function list() {
    const result: string[] = [];
    /** 递归范围固定为当前随机执行目录。 */
    async function walk(directory: string, prefix = '') {
      for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
        if (entry.isSymbolicLink())
          throw new RunExecutionError('VALIDATION_FAILED', { stage: 'validation' });
        const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (relative === '.d2c-tmp') continue;
        if (entry.isDirectory()) await walk(path.join(directory, entry.name), relative);
        else if (entry.isFile() && relative !== 'pp-d2c.config.json') result.push(relative);
        else if (!entry.isFile())
          throw new RunExecutionError('VALIDATION_FAILED', { stage: 'validation' });
      }
    }
    await walk(restored.workspace);
    return result.sort();
  }
  /**
   * 将可信脚本写入工作区的文件逐份同步到稳定存储，按摘要跳过本轮已同步的内容。
   * 缓存保存为内部 UTF-8 文本，已列出的图片/字体扩展名走二进制上传，其余按源码保存。
   * 同步不跨文件原子提交，也不镜像删除；中途失败保留先前已提交文件并向上抛错。
   */
  async function syncFiles(slicePath?: string, scale?: number) {
    for (const relative of await list()) {
      const filename = await resolveWorkspacePath(restored.workspace, relative);
      let content: Buffer = await fs.readFile(filename);
      if (
        !sessionNameRead &&
        input.onFigmaRoot &&
        fileKey &&
        defaultNode &&
        relative === `.d2c-cache/${fileKey}/nodes/${defaultNode.replace(':', '_')}.json`
      ) {
        let cache;
        try {
          cache = JSON.parse(content.toString('utf8'));
        } catch {
          /** 无效缓存交给原工具校验。 */
        }
        if (cache?.node?.id === defaultNode && typeof cache.node.name === 'string') {
          await input.onFigmaRoot(cache.node.name);
          sessionNameRead = true;
        }
      }
      let digest = createHash('sha256').update(content).digest('hex');
      if (synced.get(relative) === digest) continue;
      if (/^\.d2c-cache\/[^/]+\/nodes\/\d+_\d+\.json$/.test(relative)) {
        const original = new TextDecoder('utf-8', { fatal: true }).decode(content);
        const compact = Buffer.from(compactFigmaCacheForStorage(original));
        if (compact.length < content.length) {
          content = compact;
          await fs.writeFile(filename, content, { mode: 0o600 });
          digest = createHash('sha256').update(content).digest('hex');
        }
      }
      if (/\.(?:png|jpe?g)$/i.test(relative)) {
        const compressed = await compressImage(relative, content, input.signal);
        if (compressed.status === 'compressed') {
          content = compressed.content;
          await fs.writeFile(filename, content, { mode: 0o600 });
          digest = createHash('sha256').update(content).digest('hex');
        }
      }
      if (relative.startsWith('.d2c-cache/') || isExecutionDocument(relative))
        await input.save(relative, new TextDecoder('utf-8', { fatal: true }).decode(content), true);
      else {
        validate(() => assertArtifactPath(relative));
        if (/\.(?:png|jpe?g|svg|webp|gif|ico|woff2?|ttf)$/i.test(relative)) {
          await input.saveBinary(
            relative,
            content,
            relative === slicePath && (scale === 2 || scale === 3) ? scale : undefined,
          );
          if (relative.endsWith('.png'))
            alphaByPath.set(relative, await sliceAlpha(content, digest));
          assetFiles.set(relative, {
            path: relative,
            sha256: digest,
            kind: 'asset',
            size: content.length,
          });
        } else
          await input.save(
            relative,
            new TextDecoder('utf-8', { fatal: true }).decode(content),
            false,
          );
        if (!relative.startsWith('design-reference/')) recordRuleWrite(relative);
      }
      synced.set(relative, digest);
    }
    await publishAssetUrls(true);
  }
  /** RN贴图覆盖独立于原规则报告，防止空View、缺清单或错误URI被机械零违规放行。 */
  async function checkRnImageCoverage(product?: string): Promise<ImageCoverageIssue[]> {
    if (input.target !== 'rn') return [];
    const missing: ImageCoverageIssue = {
      nodeId: defaultNode ?? '-',
      name: '页面根',
      reason: 'missing_cache',
    };
    if (!fileKey || !defaultNode) return [missing];
    let cache;
    let rootText: string;
    try {
      rootText = await fs.readFile(
        await resolveWorkspacePath(
          restored.workspace,
          `.d2c-cache/${fileKey}/nodes/${designNodeFilename(defaultNode)}.json`,
        ),
        'utf8',
      );
      cache = JSON.parse(rootText);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [missing];
      throw error;
    }
    const page = product ? await pageForRules(product, cache, rootText) : undefined;
    const required = page
      ? requiredRnImages({ _depth: null, node: page.frame }, page.root)
      : requiredRnImages(cache, defaultNode);
    if (!required.length) return [];
    const entries: SliceReference[] = [];
    for (const [slug, design] of activeSlices) {
      if (
        !boundDesign ||
        !(sameTarget(design, boundDesign) || nestedSliceTarget(boundDesign, design, cache))
      )
        continue;
      const inspected = await reuseSlices(slug, design);
      if (inspected) entries.push(...inspected.value.themes[0].entries);
    }
    const result = imageSliceExpectations(required, entries, input.assetUrls?.() ?? {});
    if (!result.expected.length) return result.issues;
    const paths = (await list()).filter(
      (relative) =>
        !relative.startsWith('.') &&
        /\.[jt]sx?$/.test(relative) &&
        (!product || relative.startsWith(product + '/')),
    );
    const sources = await Promise.all(
      paths.map(async (relative) => ({
        path: relative,
        content: await fs.readFile(
          await resolveWorkspacePath(restored.workspace, relative),
          'utf8',
        ),
      })),
    );
    const references = inspectRnImageReferences(sources, result.expected);
    return [
      ...result.issues,
      ...references.map((issue) => ({
        ...issue,
        name:
          required.find((node) => node.nodeId === issue.nodeId)?.name ??
          entries.find((entry) => entry.nodeId === issue.nodeId)?.name ??
          issue.nodeId,
      })),
    ];
  }
  /** 并行工具产生的同步按顺序核对摘要；先前同步失败时不再追加未知副作用。 */
  function sync(slicePath?: string, scale?: number) {
    syncQueue = syncQueue.then(() => syncFiles(slicePath, scale));
    return syncQueue;
  }
  /**
   * 核对租约及固定脚本摘要后，用最小环境运行 Node 子进程，前后均检查执行权限。
   * 按需注入 Token，限制代理、超时和输出量；取消会终止实际子进程。
   * @returns 脱敏 stdout 和退出码；规则退出码 1 保留报告，Figma 失败信封转换为分类反馈。
   */
  async function script(
    name: string,
    args: string[],
    needsToken: boolean,
    cwd = restored.workspace,
  ) {
    const context: FailureContext = {
      stage: 'tool',
      tool:
        name === 'figma.mjs'
          ? 'figma'
          : name === 'check-rules.mjs'
            ? 'check_rules'
            : 'prepare_slices',
      ...(name === 'figma.mjs'
        ? { command: figmaCommands.find((value) => value === args[0]) }
        : {}),
    };
    await input.assertLease();
    input.signal.throwIfAborted();
    const filename = scriptPath(name);
    if (
      createHash('sha256')
        .update(await fs.readFile(filename))
        .digest('hex') !== scriptHashes.get(name)
    )
      throw new RunExecutionError('VALIDATION_FAILED', context);
    const token = needsToken ? await input.token() : '';
    const diagnosticFile = path.join(restored.directory, `network-${randomUUID()}.json`);
    await fs.rm(diagnosticFile, { force: true });
    /** 读取本次独立网络诊断；原始响应和地址不进入故障投影。 */
    async function readNetworkFailure(): Promise<ScriptNetworkFailure | undefined> {
      try {
        return JSON.parse(await fs.readFile(diagnosticFile, 'utf8'));
      } catch {
        return undefined;
      }
    }
    /** 网络前置的失败优先于脚本正文，成功后的其他请求不会抹掉未解决故障。 */
    async function networkIssue(cause?: unknown) {
      const network = await readNetworkFailure();
      if (network) throwFigmaScriptFailure({ args, output: '', context, network, cause });
    }
    let stdout = '',
      code = 0;
    try {
      const pending = executeFile(
        process.execPath,
        [
          '--use-system-ca',
          '--use-env-proxy',
          '--import',
          pathToFileURL(prelude).href,
          ...(name === 'figma.mjs' ? ['--import', pathToFileURL(processPrelude).href] : []),
          filename,
          ...args,
        ],
        {
          cwd,
          env: {
            HTTPS_PROXY: input.proxyUrl,
            HTTP_PROXY: input.proxyUrl,
            NO_PROXY: '',
            PIXELPRINT_ALLOWED_HOSTS: JSON.stringify(input.allowedHosts),
            PIXELPRINT_NETWORK_BYTES: String(input.uploadBytes),
            PIXELPRINT_NETWORK_DIAGNOSTIC: diagnosticFile,
            ...(token ? { FIGMA_TOKEN: token } : {}),
          },
          signal: input.signal,
          timeout: 120000,
          killSignal: 'SIGKILL',
          maxBuffer: input.textFileBytes,
        },
      );
      ({ stdout } = await pending);
    } catch (error) {
      const failure = error as {
        code?: unknown;
        stdout?: string;
        killed?: boolean;
        signal?: unknown;
      };
      if (input.signal.aborted) {
        const reason = input.signal.reason;
        throw executionError(
          error,
          reason instanceof RunExecutionError ? reason.code : 'WORKER_INTERRUPTED',
          { ...context, ...(reason instanceof RunExecutionError ? reason.context : {}) },
        );
      }
      if (error instanceof RunExecutionError && error.code === 'STORAGE_FAILED') throw error;
      await input.assertLease();
      input.signal.throwIfAborted();
      if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && name === 'check-rules.mjs')
        return { code: 1, output: '' };
      if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
        throw executionError(error, 'SCRIPT_FAILED', context);
      if (failure.code === null && failure.killed === true && failure.signal === 'SIGKILL')
        throw executionError(error, 'SCRIPT_TIMEOUT', context);
      await networkIssue(error);
      if (name === 'figma.mjs' && failure.code === 1 && !failure.killed && !failure.signal)
        throwFigmaScriptFailure({ args, output: failure.stdout ?? '', context, cause: error });
      if (name !== 'check-rules.mjs' || failure.code !== 1)
        throw executionError(error, 'SCRIPT_FAILED', context);
      stdout = failure.stdout ?? '';
      code = 1;
    }
    await input.assertLease();
    await networkIssue();
    return { output: input.redact(stdout), code };
  }
  /** 只对绑定的画布启用页面选根，普通主稿保持原有约束。 */
  function isCanvas(cache: unknown): cache is { node: { type: 'CANVAS'; id: string } } {
    return (cache as { node?: { type?: unknown } } | null)?.node?.type === 'CANVAS';
  }
  /** 仅使用当前绑定根和稳定源码选画板，不能由历史报告、参考稿或调用参数授权。 */
  async function pageForRules(directory: string, cache: unknown, rootText: string) {
    if (!isCanvas(cache)) return;
    if (
      !defaultNode ||
      !fileKey ||
      !designs.binding() ||
      cache.node.id !== defaultNode ||
      synced.get(`.d2c-cache/${fileKey}/nodes/${designNodeFilename(defaultNode)}.json`) !==
        digestText(rootText)
    )
      return;
    return provePageScope(directory.split('/blocks/')[0], cache, await list(), async (file) => {
      const source = await fs.readFile(
        await resolveWorkspacePath(restored.workspace, file),
        'utf8',
      );
      if (synced.get(file) === digestText(source)) return source;
    });
  }

  /** 只从本轮恢复的同一页面读取旧设计证据。目录、资源、缓存或报告变化都交回原检查。 */
  async function localDesignReport(file: string, rootFile: string, rootText: string) {
    const page = path.posix.dirname(file);
    if (
      !input.trackLocalEditEvidence ||
      designInputsChanged ||
      !ruleWritePaths.size ||
      !/^(?:src\/)?pages\/[^/]+$/.test(page) ||
      !originalDesign ||
      designs.current()?.figmaUrl !== originalDesign ||
      originalAssetUrls !== JSON.stringify(input.assetUrls?.() ?? {}) ||
      !savedText(rootFile, rootText, 'internal') ||
      !synced.has(file) ||
      [...ruleWritePaths].some(
        (name) => path.posix.dirname(name) !== page || !verifiedSources.has(name),
      ) ||
      [...synced.keys()].some(
        (name) => name.startsWith(page + '/blocks/') && name.endsWith('/rule-hits.json'),
      ) ||
      (await input.pendingGuidance?.())
    )
      return;
    const read = async (name: string) =>
      fs.readFile(await resolveWorkspacePath(restored.workspace, name), 'utf8');
    for (const name of ruleWritePaths) {
      if (digestText(await read(name)) !== synced.get(name)) return;
    }
    const content = await read(file);
    if (!savedText(file, content, 'source')) return;
    try {
      const meta = JSON.parse(content)?.nativeScan;
      if (
        meta?.textProof === undefined &&
        typeof meta?.fingerprint === 'string' &&
        /^[a-f0-9]{64}$/.test(meta.fingerprint)
      )
        return { content, fingerprint: meta.fingerprint };
    } catch {
      /* 报告损坏时保留原检查的诊断。 */
    }
  }
  /** 只计算当前恢复副本的规则命中；不运行脚本、不联网、不保存报告或推进 mutation。 */
  async function scanRules(
    relative: string,
    nodeId?: string,
    evidence?: { reason?: string; page?: PageScope; rootText: string },
  ): Promise<NativeRuleScanResult> {
    /** 计算与读取前后均复查；取消和租约失效不能被可纠正的缓存错误掩盖。 */
    async function check() {
      input.signal.throwIfAborted();
      await input.assertLease();
      input.signal.throwIfAborted();
    }
    await check();
    try {
      const normalized = validate(() => assertArtifactPath(normalizeRelativePath(relative)));
      if (
        path.posix.basename(normalized) !== 'rule-hits.json' ||
        (nodeId !== undefined && typeof nodeId !== 'string')
      )
        throw toolIssue('INVALID_ARGUMENT', 'VALIDATION_FAILED', {
          stage: 'tool',
          tool: 'check_rules',
        });
      await resolveWorkspacePath(restored.workspace, normalized);
      if (input.target !== 'h5' && input.target !== 'rn')
        throw toolIssue('INVALID_ARGUMENT', 'VALIDATION_FAILED', {
          stage: 'tool',
          tool: 'check_rules',
        });
      if (!fileKey || !defaultNode)
        throw toolIssue(
          'FIGMA_ARGUMENT_CONFLICT',
          'FIGMA_ADDRESS_MISSING',
          {
            stage: 'tool',
            tool: 'check_rules',
          },
          {
            detail:
              '缺少唯一设计主稿，请先用 figma(fetch-node,figmaUrl,bindSession=true) 显式选择并完整读取会话主稿，不能猜选。',
          },
        );
      let cache: unknown;
      const rootFile = `.d2c-cache/${fileKey}/nodes/${designNodeFilename(defaultNode)}.json`;
      let rootText: string;
      try {
        rootText = await fs.readFile(
          await resolveWorkspacePath(restored.workspace, rootFile),
          'utf8',
        );
        cache = JSON.parse(rootText);
      } catch (error) {
        if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT')
          throw error;
        throw toolIssue('FIGMA_CACHE_INCOMPLETE', 'VALIDATION_FAILED', {
          stage: 'tool',
          tool: 'check_rules',
        });
      }
      if (
        !cache ||
        typeof cache !== 'object' ||
        Array.isArray(cache) ||
        ('_depth' in cache && cache._depth !== null)
      )
        throw toolIssue('FIGMA_CACHE_INCOMPLETE', 'VALIDATION_FAILED', {
          stage: 'tool',
          tool: 'check_rules',
        });
      const config: unknown = JSON.parse(
        await fs.readFile(
          await resolveWorkspacePath(restored.workspace, 'pp-d2c.config.json'),
          'utf8',
        ),
      );
      if (!config || typeof config !== 'object' || Array.isArray(config))
        throw toolIssue('INVALID_ARGUMENT', 'VALIDATION_FAILED', {
          stage: 'tool',
          tool: 'check_rules',
        });
      const ruleSources: Record<string, string> = {};
      const rulesRelative = `${skillRoot}/rules`;
      const rulesDirectory = await resolveWorkspacePath(restored.resources, rulesRelative);
      for (const name of (await fs.readdir(rulesDirectory)).sort()) {
        if (!name.endsWith('.md')) continue;
        ruleSources[name] = await fs.readFile(
          await resolveWorkspacePath(restored.resources, `${rulesRelative}/${name}`),
          'utf8',
        );
      }
      await check();
      const bound = designs.binding();
      const block = path.posix.dirname(normalized);
      const origin = bound && referenceKey(bound);
      const inBlock = subagentBlockDirectory(normalized) === block;
      const page = evidence ? evidence.page : await pageForRules(block, cache, rootText);
      if (page && evidence && evidence.rootText !== rootText)
        throw new Error('RULE_SCAN_INVALID_CACHE');
      const pageRoot = page?.root ?? defaultNode;
      const requested = nodeId ?? pageRoot;
      // 生成前仍可显式预扫子树。验收时页面报告必须按当前独立核实的根重新计算。
      const scanRoot = !inBlock && (page || (evidence && isCanvas(cache))) ? pageRoot : requested;
      if (page && !evidence && !inBlock && requested !== defaultNode && requested !== pageRoot)
        throw invalidBlockScope(block, '指定的扫描根与页面入口所属画板不一致。');
      if (page && !page.ids.has(scanRoot))
        throw invalidBlockScope(block, '报告根不在当前页面画板内，请核对区块归属。');
      // 每次重读落盘内容。仅当源码、派生入口、设计缓存与报告仍是同一组稳定文件时迁移。
      const copyEvidence = async () => {
        if (!copyEdit) return { reason: copyFailure };
        if (
          copyEdit.revision !== mutation ||
          ruleWritePaths.size !== 1 + migratedReports.size ||
          !ruleWritePaths.has(copyEdit.file)
        )
          return { reason: 'revision_changed' };
        const entry = flatEntryDirectory(copyEdit.page ?? copyEdit.file);
        const own = block === path.posix.dirname(copyEdit.file);
        const inPage = entry && (block === entry || nestedReport(entry, normalized));
        if (!own && !inPage) return { reason: 'scope_changed' };
        if (
          inBlock
            ? !nodeId || nodeId === pageRoot
            : scanRoot !== pageRoot || (evidence && nodeId !== pageRoot)
        )
          return { reason: 'report_root_mismatch' };
        if (!bound || bound.figmaUrl !== originalDesign) return { reason: 'origin_changed' };
        if (originalAssetUrls !== JSON.stringify(input.assetUrls?.() ?? {}))
          return { reason: 'assets_changed' };
        if (
          !blockRuleScopeArgs('merge', undefined, defaultNode, cache).length ||
          !(
            savedText(rootFile, rootText, 'internal') ||
            (recoveredRoot?.file === rootFile &&
              recoveredRoot.digest === synced.get(rootFile) &&
              recoveredRoot.digest === digestText(rootText))
          )
        )
          return { reason: 'cache_changed' };
        if (!synced.has(normalized)) return { reason: 'report_missing' };
        const readText = async (name: string) =>
          fs.readFile(await resolveWorkspacePath(restored.workspace, name), 'utf8');
        const content = await readText(normalized).catch((error) => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        });
        if (!content || !savedText(normalized, content, 'source'))
          return { reason: 'report_bytes_changed' };
        if (digestText(await readText(copyEdit.file)) !== synced.get(copyEdit.file))
          return { reason: 'source_changed' };
        if (
          copyEdit.page &&
          digestText(await readText(copyEdit.page)) !== synced.get(copyEdit.page)
        )
          return { reason: 'flat_page_changed' };
        const changes = copyEdit.changes;
        return { prior: { content, nodeIds: changes.map((change) => change.id), changes } };
      };
      const { prior, reason } = await copyEvidence();
      const localReport =
        !prior && !copyEdit && !isCanvas(cache) && scanRoot === defaultNode
          ? await localDesignReport(normalized, rootFile, rootText)
          : undefined;
      if (evidence) evidence.reason = localReport ? undefined : reason;
      const { scanDesignRules } = await import('./ruleScan/index');
      // 只复用已核对输入的设计计算。纯文案证据按每次改动独立计算。
      const scanKey =
        input.trackLocalEditEvidence && !copyEdit && !page && scanRoot === defaultNode
          ? digestText(
              JSON.stringify([
                normalized,
                scanRoot,
                input.target,
                fileKey,
                origin,
                digestText(rootText),
                config,
                ruleSources,
                localReport && digestText(localReport.content),
              ]),
            )
          : undefined;
      if (scanKey && lastDesignScan?.key === scanKey) return lastDesignScan.scan;
      const scan = scanDesignRules({
        cache: page?.cache ?? cache,
        rootNodeId: scanRoot,
        localReport,
        target: input.target,
        config: config as Record<string, unknown>,
        ruleSources,
        block,
        origin,
        copyEdit: prior,
        cacheKey: fileKey,
        generatedAt: new Date().toISOString(),
      });
      if (scanKey) lastDesignScan = { key: scanKey, scan };
      return scan;
    } catch (error) {
      if (
        error instanceof Error &&
        ['RULE_SCAN_INVALID_CACHE', 'RULE_SCAN_CACHE_INCOMPLETE'].includes(error.message)
      )
        throw toolIssue('FIGMA_CACHE_INCOMPLETE', 'VALIDATION_FAILED', {
          stage: 'tool',
          tool: 'check_rules',
        });
      if (
        error instanceof Error &&
        ['RULE_SCAN_INVALID_INPUT', 'RULE_SCAN_INVALID_CONFIG'].includes(error.message)
      )
        throw toolIssue('INVALID_ARGUMENT', 'VALIDATION_FAILED', {
          stage: 'tool',
          tool: 'check_rules',
        });
      if (error instanceof Error && error.message === 'RULE_SCAN_ROOT_NOT_FOUND')
        throw toolIssue(
          nodeId === undefined ? 'FIGMA_CACHE_INCOMPLETE' : 'INVALID_ARGUMENT',
          'VALIDATION_FAILED',
          {
            stage: 'tool',
            tool: 'check_rules',
          },
        );
      throw error;
    } finally {
      await check();
    }
  }

  /** 新旧规则报告沿同一保存回调落库，程序扫描门禁失败也必须使本轮验收失败。 */
  async function saveRuleResult(
    normalized: string,
    checkedMutation: number,
    result: { code: number; output: string },
  ) {
    const reportPath = `.d2c-cache/${fileKey}/check-report.json`;
    const content = input.redact(result.output.replaceAll(restored.workspace + '/', ''));
    await input.save(reportPath, content, true);
    const filename = await resolveWorkspacePath(restored.workspace, reportPath);
    await fs.mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
    await fs.writeFile(filename, content, { mode: 0o600 });
    synced.set(reportPath, createHash('sha256').update(content).digest('hex'));
    report = {
      path: normalized,
      mutation: checkedMutation,
      passed: result.code === 0,
      complete: result.code === 0 && completeCopyCheck(result.output, input.target),
      reportPath,
      inputs: ruleInputs(),
    };
  }

  /** 每个绑定根在本 runtime 内最多自动补证一次，失败仍保留真实上游分类。 */
  const ruleRootFetches = new Map<string, ToolIssue | undefined>();
  let referenceRecoveryAttempted = false;

  /** 只识别固定脚本的反向 R21 缺口，正向覆盖和其它规则继续由原流程处理。 */
  function missingReferenceIds(output: string): string[] {
    try {
      const violations: unknown = JSON.parse(output).violations;
      if (
        !Array.isArray(violations) ||
        !violations.every(
          (value) =>
            value?.rule === 'R21' &&
            value.file === '(jsx)' &&
            value.name === '(cache 中不存在)' &&
            typeof value.nodeId === 'string' &&
            value.nodeId.length <= 200 &&
            /^I?\d+:\d+(?:;I?\d+:\d+)*$/.test(value.nodeId),
        )
      )
        return [];
      return violations.map((value) => value.nodeId as string);
    } catch {
      return [];
    }
  }

  const tools: GenerationTools = {
    list,
    read,
    /** 先提交稳定文件，再写临时副本；后者失败会中止本轮，已提交内容仍保留。 */
    async write(relative, content) {
      const reject = (
        code: 'INVALID_ARGUMENT' | 'FILE_WRITE_NOT_ALLOWED' | 'BLOCK_DIRECTORY_INVALID',
      ): never => {
        throw toolIssue(
          code,
          'VALIDATION_FAILED',
          { stage: 'tool', tool: 'write_file' },
          {
            path: relative.slice(0, 1024),
            resource: false,
          },
        );
      };
      try {
        if (normalizeRelativePath(relative) !== relative) reject('INVALID_ARGUMENT');
      } catch {
        reject('INVALID_ARGUMENT');
      }
      if (invalidBlockDirectory(relative)) reject('BLOCK_DIRECTORY_INVALID');
      if (relative.startsWith('design-reference/')) reject('FILE_WRITE_NOT_ALLOWED');
      const document = isExecutionDocument(relative);
      const internal = relative.startsWith('.d2c-cache/') || document;
      if (internal && !document) {
        if (!/^\.d2c-cache\/[^/]+\/slice-manifest-[^/]+\.json$/.test(relative))
          reject('FILE_WRITE_NOT_ALLOWED');
        let value;
        try {
          value = JSON.parse(content);
        } catch {
          reject('INVALID_ARGUMENT');
        }
        if (JSON.stringify(value).match(/"confirmed"\s*:\s*true/)) reject('FILE_WRITE_NOT_ALLOWED');
      } else if (!document) {
        try {
          assertArtifactPath(relative);
        } catch {
          reject('FILE_WRITE_NOT_ALLOWED');
        }
      }
      if (/check-report|validation-report/i.test(relative)) reject('FILE_WRITE_NOT_ALLOWED');
      const original = content;
      if (flat && !internal)
        content = await inlineBlockStyles(relative, content, input.textFileBytes, async (file) =>
          synced.has(file)
            ? fs.readFile(await resolveWorkspacePath(restored.workspace, file), 'utf8')
            : undefined,
        );
      const expanded = content !== original;
      const beforeFonts = content;
      if (!internal)
        content = injectFontFaces(relative, content, input.fontFaces ?? defaultFontFaces);
      const mapped =
        internal || input.target === 'h5'
          ? content
          : nativeImageSource(input.target, relative, content, input.assetUrls?.());
      const invalidImage = mapped === null || hasLocalImageUrl(relative, mapped);
      if (!internal && (invalidImage || mapped !== content))
        input.ruleRecord?.check('INVALID_ASSET_URL', invalidImage ? 'failed' : 'passed');
      if (invalidImage)
        throw toolIssue(
          'INVALID_ASSET_URL',
          'VALIDATION_FAILED',
          { stage: 'tool', tool: 'write_file' },
          { path: relative },
        );
      const addedFonts = beforeFonts !== content;
      const mappedImages = mapped !== content;
      content = mapped;
      const filename = await resolveWorkspacePath(restored.workspace, relative);

      const pair = flat
        ? await planFlatUpdate(restored.workspace, relative, content, flatAssembly)
        : undefined;
      // 只保留与持久化基线逐字节相符的原文，避免把连续写入的中间版本当成基准。
      if (
        !internal &&
        !originals.has(relative) &&
        !acceptanceChanges.has(relative) &&
        synced.has(relative) &&
        /\.[cm]?[jt]sx?$/i.test(relative) &&
        originalBytes < 512000
      ) {
        const previous =
          pair?.block.previous ?? (await fs.readFile(filename, 'utf8').catch(() => undefined));
        if (
          previous !== undefined &&
          previous.length + originalBytes <= 512000 &&
          savedText(relative, previous, 'source')
        ) {
          originals.set(relative, previous);
          originalBytes += previous.length;
        }
      }
      const pageChanged = pair && pair.page.previous !== pair.page.content;
      if (pair && pageChanged)
        pair.page.content = injectFontFaces(
          pair.page.path,
          pair.page.content,
          input.fontFaces ?? defaultFontFaces,
        );
      let changes: CopyChange[] | undefined;
      let originalCopy: string | undefined;
      if (
        input.trackLocalEditEvidence &&
        !internal &&
        (!requiresRules || !designInputsChanged) &&
        /\.(?:[cm]?[jt]sx?|s?css|sass|less)$/i.test(relative) &&
        synced.has(relative)
      ) {
        const previous =
          pair?.block.previous ??
          (await fs.readFile(filename, 'utf8').catch((error) => {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }));
        const changed =
          previous === undefined || fixedReferences(previous) !== fixedReferences(content);
        if (
          changed ||
          previous === undefined ||
          (verifiedSources.has(relative)
            ? synced.get(relative) !== digestText(previous)
            : !savedText(relative, previous, 'source'))
        )
          designInputsChanged = true;
        else verifiedSources.add(relative);
        requiresRules ||= changed;
        const reportFile = path.posix.dirname(relative) + '/rule-hits.json';
        // 保存时按实际产物收紧自证范围。源码结构变化、跨层规则报告及新文件均不能跳过检查。
        const entry = flatEntryDirectory(pair?.page.path ?? relative);
        const hasReport =
          synced.has(reportFile) ||
          (entry &&
            (synced.has(entry + '/rule-hits.json') ||
              [...synced.keys()].some((name) => nestedReport(entry, name))));
        if (!requiresRules && previous !== undefined && !hasReport) {
          const pageDir = subagentBlockDirectory(relative)?.split('/blocks/')[0];
          requiresRules =
            !!(pageDir && synced.has(pageDir + '/rule-hits.json')) ||
            (!/\.s?css$/i.test(relative) && !copyEditChanges(relative, previous, content));
        }
        if (hasReport) {
          // 有扫描来源时必须跑真实脚本，不能以局部自证替代规则验收。
          if (mutation !== 0) copyFailure = 'revision_changed';
          else if (previous === undefined || !savedText(relative, previous, 'source'))
            copyFailure = 'source_changed';
          else {
            if (!requiresRules) changes = copyEditChanges(relative, previous, content);
            if (
              changes?.length === 1 &&
              input.copyRequest?.before === changes[0].before &&
              input.copyRequest.after === changes[0].after &&
              !pair &&
              input.target === 'h5' &&
              entry &&
              path.posix.basename(relative, path.extname(relative)) === 'index' &&
              previous.length <= 512000 &&
              changes[0].before &&
              previous.split(changes[0].before, 3).length === 2
            )
              originalCopy = previous;
            if (!changes) copyFailure = 'non_copy_edit';
            else if (
              pair &&
              (!savedText(pair.page.path, pair.page.previous, 'source') ||
                (pageChanged &&
                  JSON.stringify(
                    copyEditChanges(pair.page.path, pair.page.previous, pair.page.content),
                  ) !== JSON.stringify(changes)))
            ) {
              changes = undefined;
              copyFailure = 'flat_page_changed';
            }
          }
          requiresRules = true;
        }
      } else if (input.trackLocalEditEvidence && !internal) {
        requiresRules = true;
        designInputsChanged = true;
      }
      // Optional hints must not veto a direct user edit, including partially assembled pages.
      const target =
        flat &&
        !expanded &&
        !pair &&
        !relative.split('/').includes('blocks') &&
        /\.(?:[jt]sx|scss|css|less)$/.test(relative)
          ? await flatEditTarget(
              restored.workspace,
              relative,
              content,
              new Set([...flatAssembly.initialPaths, ...synced.keys()]),
            ).catch(() => undefined)
          : undefined;
      if (pair) {
        if (!input.saveFlatPair) throw new Error('平铺同步缺少原子保存接口');
        await input.saveFlatPair(pair.block, pair.page);
        flatAssembly.syncedPaths.add(relative);
      } else await input.save(relative, content, internal);
      // 只有原子保存的 page 是区块派生物。直接写 page 即使有 flatEditTarget 提示也属于页面修改。
      if (!internal) recordRuleWrite(relative);
      for (const file of [
        { path: relative, content },
        ...(pair && pageChanged ? [pair.page] : []),
      ]) {
        const destination =
          file.path === relative
            ? filename
            : await resolveWorkspacePath(restored.workspace, file.path);
        await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
        await fs.writeFile(destination, file.content, { mode: 0o600 });
        synced.set(file.path, createHash('sha256').update(file.content).digest('hex'));
        if (
          !internal &&
          (/\.[cm]?[jt]sx?$/.test(file.path) || (flat && /\.(s?css|less|sass)$/i.test(file.path)))
        )
          changedSources.add(file.path);
      }
      if (!document) {
        mutation++;
        // 补审报告仅在下次原生门禁完整通过后才可使用。任何其它写入都取消基线。
        if (!relative.endsWith('/rule-hits.json')) copyBaseline = undefined;
        if (changes && originalCopy)
          copyBaseline = {
            file: relative,
            original: originalCopy,
            currentHash: synced.get(relative)!,
            change: changes[0],
          };
      }
      if (changes)
        copyEdit = { file: relative, changes, revision: mutation, page: pair?.page.path };
      if (expanded) input.ruleRecord?.match('H5-STYLES', relative);
      if (addedFonts) input.ruleRecord?.match('H5-FONT', relative);
      if (mappedImages) input.ruleRecord?.match('NATIVE-IMAGE-URL', relative);
      if (pageChanged && pair) input.ruleRecord?.match('H5-SYNC', relative);
      if (expanded || mappedImages)
        return JSON.stringify({
          ok: true,
          path: relative,
          sha256: synced.get(relative),
          message: mappedImages
            ? '已使用登记网图替换本地图片引用，继续编辑前请读取保存后的源码。'
            : '已按导入顺序合入区块样式，无需重复追加。',
        });
      if (pair || target) {
        if (target) flatAssembly.syncedPaths.add(target);
        const message = pair
          ? pageChanged
            ? `已同步平铺入口：${pair.page.path}`
            : `平铺入口 ${pair.page.path} 已是目标值，仅更新区块。`
          : `本次局部修改涉及平铺区块 ${target}，请读取该文件并定点对齐。`;
        return JSON.stringify({
          ok: true,
          path: relative,
          flatBlock: pair ? relative : target,
          flatPage: pair ? pair.page.path : relative,
          ...(pair && input.trackLocalEditEvidence
            ? {
                flatSync: {
                  block: pair.block.path,
                  entry: pair.page.path,
                  entryChanged: pair.page.previous !== pair.page.content,
                  entrySha256: createHash('sha256').update(pair.page.content).digest('hex'),
                },
              }
            : {}),
          message,
        });
      }
      return `已保存：${relative}`;
    },
    /** 精确替换与完整写入共用保存、修订及验收失效逻辑；整个过程由同一短队列保护。 */
    edit(relative, oldText, newText, expectedSha256) {
      return tools.editMany!(relative, [{ oldText, newText }], expectedSha256);
    },
    async editMany(relative, edits, expectedSha256) {
      try {
        if (normalizeRelativePath(relative) !== relative) throw new Error('INVALID_PATH');
      } catch {
        throw toolIssue(
          'INVALID_ARGUMENT',
          'VALIDATION_FAILED',
          { stage: 'tool', tool: 'edit_file' },
          { path: relative.slice(0, 1024) },
        );
      }
      if (relative.startsWith('.d2c-cache/') || relative.startsWith('design-reference/'))
        throw toolIssue('FILE_WRITE_NOT_ALLOWED', 'VALIDATION_FAILED', {
          stage: 'tool',
          tool: 'edit_file',
        });
      if (!isExecutionDocument(relative)) {
        try {
          assertArtifactPath(relative);
        } catch {
          throw toolIssue('FILE_WRITE_NOT_ALLOWED', 'VALIDATION_FAILED', {
            stage: 'tool',
            tool: 'edit_file',
          });
        }
      }
      const filename = await resolveWorkspacePath(restored.workspace, relative);
      let current: string;
      try {
        current = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
          await fs.readFile(filename),
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
          throw toolIssue(
            'FILE_NOT_FOUND',
            'VALIDATION_FAILED',
            { stage: 'tool', tool: 'edit_file' },
            { path: relative },
          );
        throw error;
      }
      const content = editFileFragments(relative, current, edits, expectedSha256);
      const message = await tools.write(relative, content);
      const saved = await fs.readFile(filename, 'utf8');
      return JSON.stringify({
        ok: true,
        path: relative,
        sha256: createHash('sha256').update(saved).digest('hex'),
        ...(message.startsWith('{') ? JSON.parse(message) : { message: '片段已替换并保存' }),
      });
    },
    /** 受保护图片先返回纠错；源码先提交删除再移除临时副本，存储异常仍终止。 */
    async remove(relative) {
      // 参数与受保护路径交回模型纠正；真正的文件系统、存储和租约故障仍中止。
      try {
        if (normalizeRelativePath(relative) !== relative) throw new Error('noncanonical path');
      } catch {
        throw toolIssue(
          'INVALID_ARGUMENT',
          'VALIDATION_FAILED',
          { stage: 'tool', tool: 'delete_file' },
          {
            path: relative.slice(0, 1024),
            resource: false,
            detail:
              '删除路径须为文件列表中的完整相对路径，不接受目录、绝对路径或路径穿越。本次未删除文件。',
          },
        );
      }
      try {
        assertArtifactPath(relative);
      } catch {
        throw toolIssue(
          'FILE_DELETE_NOT_ALLOWED',
          'VALIDATION_FAILED',
          { stage: 'tool', tool: 'delete_file' },
          { path: relative.slice(0, 1024), resource: false },
        );
      }
      if (relative.startsWith('design-reference/'))
        throw toolIssue('FILE_DELETE_NOT_ALLOWED', 'VALIDATION_FAILED', {
          stage: 'tool',
          tool: 'delete_file',
        });
      if (assetFiles.has(relative))
        throw toolIssue(
          'FILE_DELETE_NOT_ALLOWED',
          'VALIDATION_FAILED',
          { stage: 'tool', tool: 'delete_file' },
          { path: relative },
        );
      const filename = await resolveWorkspacePath(restored.workspace, relative);
      await input.remove(relative);
      requiresRules = true;
      recordRuleWrite(relative);
      await fs.unlink(filename);
      copyBaseline = undefined;
      synced.delete(relative);
      flatAssembly.syncedPaths.delete(relative);
      mutation++;
      return `已删除：${relative}`;
    },
    /** 将工具参数映射为固定 Figma 脚本参数；成功后同步真实文件并更新本轮证据。 */
    async figma(command, args, scope) {
      assertDesignScope(scope);
      if (!figmaCommands.some((value) => value === command))
        throw new RunExecutionError('VALIDATION_FAILED', { stage: 'tool', tool: 'figma' });
      args = normalizeFigmaArguments(command, args);
      const target = designs.resolve('figma', args.figmaUrl, args.rootNodeId);
      const { fileKey, rootNodeId: defaultNode } = target;
      const assetUrlsPath = `.d2c-cache/${fileKey}/asset-urls.json`;
      const nodeId = args.nodeId ?? defaultNode;
      if (
        command === 'screenshot' &&
        input.localScope?.() &&
        !args.nodeId &&
        !args.rootNodeId &&
        target.figmaUrl === designs.current()?.figmaUrl
      ) {
        throw toolIssue(
          'INVALID_ARGUMENT',
          'VALIDATION_FAILED',
          { stage: 'tool', tool: 'figma' },
          { detail: '当前只生成指定模块，请先定位组件并传入其 nodeId 截图。' },
        );
      }
      if (
        args.bindSession &&
        (nodeId !== defaultNode ||
          (designs.binding() && designs.binding()!.figmaUrl !== target.figmaUrl))
      )
        throw toolIssue(
          'FIGMA_ARGUMENT_CONFLICT',
          'FIGMA_ADDRESS_MISSING',
          { stage: 'tool', tool: 'figma' },
          {
            detail:
              'bindSession 仅能将完整根设为尚未绑定会话的主稿；已有主稿保持原值，主题读取请省略 bindSession。',
          },
        );
      if (
        nodeId &&
        (command === 'inspect-node'
          ? nodeId.length > 200 || !/^I?\d+:\d+(?:;I?\d+:\d+)*$/.test(nodeId)
          : !/^\d+:\d+$/.test(nodeId))
      )
        throw toolIssue('INVALID_ARGUMENT', 'VALIDATION_FAILED', { stage: 'tool', tool: 'figma' });
      if (command === 'inspect-node') {
        if (!defaultNode || !nodeId)
          throw toolIssue('INVALID_ARGUMENT', 'FIGMA_REQUEST_FAILED', {
            stage: 'tool',
            tool: 'figma',
            command,
          });
        const relative = `.d2c-cache/${fileKey}/nodes/${defaultNode.replace(':', '_')}.json`;
        const page = JSON.parse(await read(relative, false, 0, input.textFileBytes));
        if (page?.ok === false) return JSON.stringify(page);
        let view;
        try {
          const cache = JSON.parse(page.content);
          if (cache && Object.hasOwn(cache, '_depth') && cache._depth !== null)
            return JSON.stringify(toolFeedback('FIGMA_CACHE_INCOMPLETE'));
          view =
            args.subtree === true
              ? inspectFigmaSubtree(cache, nodeId, args.offset, args.limit)
              : inspectFigmaNode(cache, nodeId, args.depth ?? 1);
        } catch (error) {
          throw toolIssue('INVALID_ARGUMENT', 'FIGMA_REQUEST_FAILED', {
            stage: 'tool',
            tool: 'figma',
            command,
          });
        }
        return input.redact(
          JSON.stringify(
            view
              ? {
                  ok: true,
                  data: {
                    cachePath: relative,
                    ...view,
                    nodes: view.nodes.map(({ attributes, childIds }) => ({
                      attributes: compactFigmaNodeForModel(attributes),
                      childIds,
                    })),
                  },
                }
              : {
                  ok: false,
                  type: 'tool_feedback',
                  code: 'INVALID_ARGUMENT',
                  action: 'adjust',
                  retryable: false,
                  message:
                    '完整根缓存中没有该节点，请核对节点编号；必要时先 fetch-node 获取完整根节点。',
                },
          ),
        );
      }
      let artwork: ReturnType<typeof supplementalArtwork>;
      let filename = args.filename;
      let exportScale = args.scale;
      let exportPath: string | undefined;
      const sliceSlug = [...activeSlices]
        .reverse()
        .find(([, design]) => sameTarget(design, target))?.[0];
      const sliceDesign = sliceSlug ? activeSlices.get(sliceSlug)! : undefined;
      const existingSlices =
        command === 'export-image' && sliceSlug ? await reuseSlices(sliceSlug, sliceDesign) : null;
      /** Rebuild evidence after changing either the active entries or the coverage of a cached PNG. */
      async function persistExportManifest() {
        if (!existingSlices || !sliceSlug) return;
        await storeSliceCache(
          sliceSlug,
          inspectSliceManifest(
            JSON.stringify(existingSlices.value),
            sliceSlug,
            await currentSliceFiles(),
          ),
          sliceDesign,
        );
      }
      function reusedImage(
        entry: NonNullable<ReturnType<typeof reusablePng>>,
        updated: boolean,
        manifest = slicePaths(sliceSlug!, sliceDesign).manifest,
      ) {
        if (entry.nodeId !== nodeId && entry.coveredNodeIds?.includes(nodeId!))
          input.ruleRecord?.match('SLICE-PARENT', fileKey + '/' + nodeId, nodeId);
        if (updated && fileKey)
          input.ruleRecord?.slices(fileKey, { themes: [{ entries: [entry] }] });
        return JSON.stringify({
          ok: true,
          data: {
            reused: true,
            uploaded: false,
            requestedNodeId: nodeId,
            nodeId: entry.nodeId,
            path: entry.filepath,
            url: input.assetUrls?.()[entry.filepath],
            scale: entry.scale,
            coveredNodeIds: entry.coveredNodeIds,
            decorativeTextNodeIds: entry.decorativeTextNodeIds,
            assetUrls: assetUrlsPath,
            assetUrlsUpdated: false,
            manifest,
            manifestUpdated: updated,
            ...transparentNotice([entry]),
            message: entry.coveredNodeIds?.length
              ? '已由合并图覆盖。按返回的父节点与地址整体渲染一次，勿叠加子层。'
              : '已复用相同节点的切图，请直接使用返回的地址。',
          },
        });
      }
      if (command === 'export-image') {
        const format = args.format ?? 'png';
        if (!filename || !['png', 'jpg', 'svg'].includes(format))
          throw toolIssue('INVALID_ARGUMENT', 'VALIDATION_FAILED', {
            stage: 'tool',
            tool: 'figma',
            command: 'export-image',
          });
        /** 原脚本自动添加扩展名；允许模型传入常见的带后缀名称，避免双重扩展名。 */
        if (filename.toLowerCase().endsWith(`.${format}`))
          filename = filename.slice(0, -(format.length + 1));
        if (!filename)
          throw toolIssue('INVALID_ARGUMENT', 'VALIDATION_FAILED', {
            stage: 'tool',
            tool: 'figma',
            command: 'export-image',
          });
        const normalized = validate(() => normalizeRelativePath(filename!));
        if (normalized !== filename)
          throw toolIssue('INVALID_ARGUMENT', 'VALIDATION_FAILED', {
            stage: 'tool',
            tool: 'figma',
            command: 'export-image',
          });
        /** 文件名相对于配置的图片目录；在脚本写入前核对完整目标及已存在的符号链接。 */
        const root = String(executionConfig.images?.assetsDir ?? 'static/')
          .replace(/^\/+/, '')
          .replace(/\/+$/, '');
        if (root && filename.startsWith(root + '/')) filename = filename.slice(root.length + 1);
        if (!filename || (root && filename.startsWith(root + '/')))
          throw toolIssue('INVALID_ARGUMENT', 'VALIDATION_FAILED', {
            stage: 'tool',
            tool: 'figma',
            command,
          });
        const basename = path.posix.basename(filename);
        const english = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(basename)
          ? basename
          : englishSliceName(basename);
        if (!english || english.length > 160)
          return JSON.stringify({
            ...toolFeedback('INVALID_ARGUMENT'),
            message:
              '请为 filename 提供不超过160字符的英文、数字、连字符或下划线名称；未识别中文需翻译，尚未导出图片。',
          });
        filename = path.posix.join(path.posix.dirname(filename), english);
        exportPath = validate(() =>
          assertArtifactPath(`${root ? root + '/' : ''}${filename}.${format}`),
        );
        const prior =
          format === 'png' && existingSlices && nodeId
            ? reusablePng(existingSlices.value, nodeId, input.assetUrls?.() ?? {}, exportScale)
            : undefined;
        // A canvas-bound run may prepare just one page. Never write a canvas export into
        // its page manifest or arbitrarily pick between two overlapping preparations.
        if (format === 'png' && !prior && boundDesign && sameTarget(target, boundDesign)) {
          const pages = [...activeSlices].filter(
            ([slug, design]) =>
              mergedIds.get(slug)?.has(nodeId!) &&
              !sameTarget(design, target) &&
              designTarget(design.figmaUrl).fileKey === fileKey,
          );
          if (pages.length) {
            const file = await resolveWorkspacePath(
              restored.workspace,
              `.d2c-cache/${fileKey}/nodes/${defaultNode!.replace(':', '_')}.json`,
            );
            const cache = await fs
              .readFile(file, 'utf8')
              .then(JSON.parse)
              .catch((error) => {
                if (!(error instanceof SyntaxError) && error.code !== 'ENOENT') throw error;
              });
            const hits = [];
            for (const [slug, design] of pages) {
              if (!nestedSliceTarget(target, design, cache)) continue;
              const checked = await reuseSlices(slug, design);
              const parent =
                checked &&
                reusablePng(checked.value, nodeId!, input.assetUrls?.() ?? {}, exportScale);
              if (parent?.coveredNodeIds?.length)
                hits.push({ parent, manifest: slicePaths(slug, design).manifest });
            }
            if (hits.length === 1) return reusedImage(hits[0].parent, false, hits[0].manifest);
          }
        }
        // Earlier supplemental exports may still lack ownership metadata. Recheck the
        // validated design tree before returning that PNG, without another export.
        if (
          prior &&
          (prior.coveredNodeIds?.length || (!prior.supplemental && !args.decorativeTextNodeId))
        ) {
          return reusedImage(prior, false);
        }
        if (format === 'png' && (exportScale == null || existingSlices)) {
          let node: { absoluteBoundingBox?: unknown; name?: string } | undefined;
          try {
            const cache = JSON.parse(
              await fs.readFile(
                await resolveWorkspacePath(
                  restored.workspace,
                  `.d2c-cache/${fileKey}/nodes/${defaultNode!.replace(':', '_')}.json`,
                ),
                'utf8',
              ),
            );
            const view = inspectFigmaNode(cache, nodeId!, 0);
            node = view?.nodes[0]?.attributes as typeof node;
            if (
              existingSlices &&
              (!cache.truncatedSuspects ||
                (Array.isArray(cache.truncatedSuspects) && !cache.truncatedSuspects.length)) &&
              view?.rootNodeId === defaultNode &&
              view?.nodes[0]?.childIds.length
            ) {
              artwork = supplementalArtwork(cache.node, nodeId!, args.decorativeTextNodeId);
            }
          } catch (error) {
            if (
              !(error instanceof SyntaxError) &&
              (error as NodeJS.ErrnoException).code !== 'ENOENT'
            )
              throw error;
          }
          exportScale ??= selectSliceScale(
            node?.absoluteBoundingBox,
            executionConfig.unit?.figmaBase ?? 375,
            node?.name,
          );
        }
        if (args.decorativeTextNodeId && !artwork)
          return JSON.stringify({
            ...toolFeedback('INVALID_ARGUMENT'),
            message:
              '无法确认这是单一静态装饰字组合。请核对完整根缓存及文字节点，保留业务文字和交互，仅使用已有的独立素材。',
          });
        if (prior && artwork && existingSlices && sliceSlug) {
          Object.assign(prior, artwork);
          prioritizeMergedSlice(existingSlices.value, prior);
          await persistExportManifest();
          mutation++;
          return reusedImage(prior, true);
        }
        if (prior) return reusedImage(prior, false);
        const owners = exportOwners.get(exportPath);
        const caseConflict = [...assetFiles.keys(), ...exportOwners.keys()].some(
          (relative) =>
            relative !== exportPath && relative.toLowerCase() === exportPath!.toLowerCase(),
        );
        if (
          caseConflict ||
          (owners && [...owners].some((owner) => owner !== `${fileKey}/${nodeId}`)) ||
          (!owners && assetFiles.has(exportPath))
        )
          return JSON.stringify({
            ...toolFeedback('INVALID_ARGUMENT'),
            message: '图片路径已被其他节点占用或缺少来源证据，请提供不同的英文 filename。',
          });
        await resolveWorkspacePath(restored.workspace, exportPath);
      }
      if (command === 'export-image' && (args.format ?? 'png') === 'png') {
        // 旧固定脚本仅按格式复用图片；倍率变化时只撤销节点缓存条目，原图片保留。
        const cachePath = `.d2c-cache/${fileKey}/images.json`;
        try {
          const images = JSON.parse(
            await fs.readFile(await resolveWorkspacePath(restored.workspace, cachePath), 'utf8'),
          );
          const cached = images?.[nodeId!];
          if (cached && (cached.scale ?? 2) !== exportScale) {
            delete images[nodeId!];
            await saveCacheText(cachePath, JSON.stringify(images));
          }
        } catch (error) {
          if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT')
            throw error;
        }
      }
      const argv =
        command === 'verify-token'
          ? [command]
          : command === 'cache-check'
            ? [command, fileKey]
            : [command, fileKey, nodeId ?? ''];
      /** 会话根节点必须完整拉取，覆盖历史带 depth 的缓存；其他节点保留按需深度。 */
      if (args.depth && !(command === 'fetch-node' && nodeId === defaultNode))
        argv.push(`--depth=${args.depth}`);
      if (filename) argv.push(`--filename=${filename}`);
      if (args.format) argv.push(`--format=${args.format}`);
      let knownBlock = false;
      let rootScreenshot =
        command === 'screenshot' &&
        nodeId === defaultNode &&
        !!boundDesign &&
        sameTarget(target, boundDesign);
      if (
        command === 'screenshot' &&
        !rootScreenshot &&
        nodeId &&
        defaultNode &&
        boundDesign &&
        sameTarget(target, boundDesign)
      ) {
        try {
          const cache = JSON.parse(
            await fs.readFile(
              await resolveWorkspacePath(
                restored.workspace,
                `.d2c-cache/${fileKey}/nodes/${defaultNode.replace(':', '_')}.json`,
              ),
              'utf8',
            ),
          );
          if (scope?.blockOnly) knownBlock = !!inspectFigmaNode(cache, nodeId, 0);
          rootScreenshot = isDesignReferenceRoot(defaultNode, nodeId, cache);
        } catch (error) {
          if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT')
            throw error;
        }
      }
      if (scope?.blockOnly && (rootScreenshot || !knownBlock))
        return JSON.stringify({ ok: false, reason: 'PAGE_REFERENCE' });
      const blockPath =
        command === 'screenshot' && !rootScreenshot
          ? `.d2c-tmp/screenshots/design-${fileKey}-${nodeId!.replace(/:/g, '_')}.png`
          : undefined;
      if (rootScreenshot) {
        argv.push('--tag=whole', `--scale=${args.scale ?? 1}`);
        /** 删除准确临时目标，失败脚本不能借旧同名图报告本次保存成功。 */
        await fs.rm(
          await resolveWorkspacePath(
            restored.workspace,
            designReferencePaths(fileKey, nodeId!).temporary,
          ),
          { force: true },
        );
      } else {
        if (command === 'screenshot') {
          argv.push(`--tag=design-${fileKey}`);
          exportScale ??= 1;
          await fs.rm(await resolveWorkspacePath(restored.workspace, blockPath!), { force: true });
        }
        if (exportScale) argv.push(`--scale=${exportScale}`);
      }
      // The provider clears its directory on a version miss. Keep the old ledgers
      // outside that directory for node comparison, never as active rule evidence.
      if (command === 'cache-check') {
        for (const [relative, digest] of synced) {
          if (
            !relative.startsWith(`.d2c-cache/${fileKey}/`) ||
            !/\/(?:slice-(?:manifest|partial)-[a-z0-9-]+|image-exports)\.json$/.test(relative)
          )
            continue;
          try {
            const content = await fs.readFile(
              await resolvePath(restored.workspace, relative),
              'utf8',
            );
            if (sliceHash(content) === digest) priorFiles.set(relative, content);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
        }
      }
      const result = await script('figma.mjs', argv, true);
      let invalidated = false;
      let payload;
      try {
        payload = JSON.parse(result.output);
        invalidated = command === 'cache-check' && payload?.data?.status === 'miss';
        if (payload?.ok === false)
          throwFigmaScriptFailure({
            args: argv,
            output: result.output,
            context: {
              stage: 'tool',
              tool: 'figma',
              command: figmaCommands.find((value) => value === command),
            },
          });
        if (!payload || payload.ok !== true)
          throw new RunExecutionError('SCRIPT_OUTPUT_INVALID', { stage: 'tool' });
      } catch (error) {
        if (error instanceof ToolIssue || error instanceof RunExecutionError) throw error;
        throw executionError(error, 'SCRIPT_OUTPUT_INVALID', { stage: 'tool' });
      }
      if (invalidated) {
        for (const [slug, design] of activeSlices)
          if (
            designTarget(design.figmaUrl).fileKey === fileKey ||
            (design.baseUrl && designTarget(design.baseUrl).fileKey === fileKey)
          ) {
            activeSlices.delete(slug);
            input.sliceBindings?.delete(slug);
            nodeProofs.delete(slug);
          }
        report = undefined;
        for (const key of synced.keys())
          if (key.startsWith(`.d2c-cache/${fileKey}/`)) synced.delete(key);
      }
      if (exportPath)
        await materializeExportImage({
          workspace: restored.workspace,
          target: exportPath,
          returnedPath: payload.data?.path,
          reused: payload.data?.reused === true,
          maxBytes: input.uploadBytes,
          sourceHash: (relative) =>
            exportOwners.get(relative)?.has(`${fileKey}/${nodeId}`)
              ? assetFiles.get(relative)?.sha256
              : undefined,
          signal: input.signal,
          assertLease: input.assertLease,
        });
      if (blockPath) {
        const data = await readDesignPng({
          workspace: restored.workspace,
          temporary: blockPath,
          outputPath: payload.data?.path,
          maxBytes: Math.min(input.uploadBytes, 10 * 1024 * 1024),
        }).catch((error) => {
          throw executionError(error, 'SCRIPT_OUTPUT_INVALID', {
            stage: 'tool',
            tool: 'figma',
            command: 'screenshot',
          });
        });
        const imageRef = 'capture://' + createHash('sha256').update(data).digest('hex');
        readImages.delete(imageRef);
        readImages.set(imageRef, { mimeType: 'image/png', data });
        if (readImages.size > 4) readImages.delete(readImages.keys().next().value!);
        await fs.rm(await resolveWorkspacePath(restored.workspace, blockPath), { force: true });
        return JSON.stringify({
          ok: true,
          imageRef,
          nodeId,
          kind: 'design-block',
          resourceWarnings: payload.data?.resourceWarnings,
        });
      }
      if (rootScreenshot) {
        let reference;
        try {
          reference = await persistDesignReference({
            workspace: restored.workspace,
            fileKey,
            nodeId: nodeId!,
            figmaUrl: target.figmaUrl,
            outputPath: payload.data?.path,
            scale: args.scale ?? 1,
            maxBytes: input.uploadBytes,
            save: input.save,
            saveBinary: input.saveBinary,
          });
        } catch (error) {
          throw executionError(error, 'STORAGE_FAILED', {
            stage: 'storage',
            tool: 'figma',
            command: 'screenshot',
          });
        }
        assetFiles.set(reference.imagePath, {
          path: reference.imagePath,
          sha256: reference.sha256,
          kind: 'asset',
          size: reference.size,
        });
        synced.set(reference.imagePath, reference.sha256);
        const metadata = await fs.readFile(
          await resolveWorkspacePath(restored.workspace, reference.metadataPath),
        );
        synced.set(reference.metadataPath, createHash('sha256').update(metadata).digest('hex'));
        await sync();
        mutation++;
        return JSON.stringify({
          ok: true,
          data: {
            ...reference,
            path: reference.imagePath,
            url: input.assetUrls?.()[reference.imagePath] ?? null,
            saved: true,
            message: '完整根设计基准已保存；这是设计参考附件，不是页面切图或视觉通过结论。',
          },
        });
      }
      await sync(exportPath, exportScale);
      await publishAssetUrls(true, fileKey);
      if (command === 'fetch-node' && nodeId && payload.data?.node?.id === nodeId) {
        const fetched = referenceKey(target, nodeId);
        if (
          payload.data._depth === null &&
          Array.isArray(payload.data.truncatedSuspects) &&
          !payload.data.truncatedSuspects.length
        )
          fetchedRuleDesigns.add(fetched);
        else fetchedRuleDesigns.delete(fetched);
      }
      if (command === 'fetch-node' && nodeId === defaultNode && payload.data?.node?.id === nodeId) {
        if (args.bindSession) {
          await input.onFigmaDesign?.(target.figmaUrl);
          designs.bind(target);
        }
        designs.remember(target);
        refreshDesign();
      }
      if (
        !sessionNameRead &&
        command === 'fetch-node' &&
        nodeId === defaultNode &&
        (!boundDesign || sameTarget(target, boundDesign)) &&
        payload.data?.node?.id === nodeId &&
        typeof payload.data.node.name === 'string'
      ) {
        await input.onFigmaRoot?.(payload.data.node.name);
        sessionNameRead = true;
      }
      mutation++;
      if (exportPath) {
        if (!assetFiles.has(exportPath))
          throw toolIssue(
            'FIGMA_EXPORT_FILE_MISSING',
            'FIGMA_REQUEST_FAILED',
            { stage: 'tool', tool: 'figma', command: 'export-image' },
            { path: exportPath },
          );
        if ((args.format ?? 'png') === 'png' && exportScale != null) {
          const cachePath = `.d2c-cache/${fileKey}/images.json`;
          let images: Record<string, unknown> = {};
          try {
            images = JSON.parse(
              await fs.readFile(await resolveWorkspacePath(restored.workspace, cachePath), 'utf8'),
            );
          } catch (error) {
            if (
              !(error instanceof SyntaxError) &&
              (error as NodeJS.ErrnoException).code !== 'ENOENT'
            )
              throw error;
          }
          images[nodeId!] = { path: exportPath, format: 'png', scale: exportScale };
          await saveCacheText(cachePath, JSON.stringify(images));
        }
        claimImage(exportPath, fileKey, nodeId!);
        await saveCacheText(
          `.d2c-cache/${fileKey}/image-exports.json`,
          JSON.stringify({
            images: [...exportOwners].flatMap(([relative, owners]) =>
              [...owners]
                .filter((owner) => owner.startsWith(fileKey + '/'))
                .map((owner) => ({ path: relative, nodeId: owner.slice(fileKey.length + 1) })),
            ),
          }),
        );
        /** 补切只扩展已核实的完整批次，不能将缺图的前置清单伪装成完成。 */
        let manifest: string | null = null;
        const replacesMergedPng =
          args.format &&
          args.format !== 'png' &&
          existingSlices?.value.themes[0].entries.some(
            (entry: MergedEntry) =>
              entry.coveredNodeIds?.length &&
              (entry.nodeId === nodeId || entry.coveredNodeIds.includes(nodeId!)),
          );
        if (existingSlices && sliceSlug && !replacesMergedPng) {
          const theme = existingSlices.value.themes[0];
          const previous = theme.entries.find(
            (entry: { nodeId?: string }) => entry.nodeId === nodeId,
          );
          const entries = theme.entries.filter(
            (entry: { nodeId?: string }) => entry.nodeId !== nodeId,
          );
          const proof = nodeProofs.get(sliceSlug)?.get(nodeId!);
          const asset = assetFiles.get(exportPath)!;
          entries.push({
            ...previous,
            sha256: asset.sha256,
            size: asset.size,
            fingerprint: proof
              ? supplementalFingerprint(proof, exportPath, exportScale ?? 2)
              : undefined,
            ...artwork,
            nodeId,
            name: previous?.name ?? nodeId,
            filename: path.posix.basename(exportPath),
            filepath: exportPath,
            supplemental: true,
            ...(exportScale != null ? { scale: exportScale } : {}),
          });
          theme.entries = entries;
          theme.hit = entries.length;
          prioritizeMergedSlice(existingSlices.value, entries.at(-1));
          await persistExportManifest();
          if (fileKey && artwork)
            input.ruleRecord?.slices(fileKey, { themes: [{ entries: [entries.at(-1)] }] });
          manifest = slicePaths(sliceSlug, sliceDesign).manifest;
        }
        /** 成功回执只在上传、文件提交和地址表同步完成后返回。 */
        return JSON.stringify({
          ok: true,
          data: {
            ...payload.data,
            path: exportPath,
            nodeId,
            uploaded: true,
            ...artwork,
            url: input.assetUrls?.()[exportPath] ?? null,
            assetUrls: input.assetUrls ? assetUrlsPath : null,
            assetUrlsUpdated: !!input.assetUrls && !!assetUrlsPath,
            manifest,
            manifestUpdated: !!manifest,
            ...transparentNotice([{ nodeId: nodeId!, filepath: exportPath }]),
            message: artwork
              ? '整组已合并。按父节点渲染一次，已覆盖子层无需再补切或绘制。'
              : '图片已保存；请使用返回的地址或读取 assetUrls 地址表，不要仅凭旧读取结果判断补切图片缺失。',
          },
        });
      }
      if (command === 'fetch-node' && payload.data?.node) {
        return JSON.stringify({
          ...payload,
          data: { ...payload.data, node: compactFigmaNodeForModel(payload.data.node) },
        });
      }
      return result.output;
    },
    /** 执行规则检查并返回修复报告；仅 merge 报告用于最终结论，并绑定当前 mutation。 */
    async rules(relative, mode, scope) {
      const previousMerge = animationMerge;
      animationMerge = undefined;
      passingRuleCheck = undefined;
      localEvidence = undefined;
      const previousReport = report;
      if (mode === 'merge') report = undefined;
      assertDesignScope(scope);
      if (
        scope?.rootNodeId !== undefined &&
        (mode !== 'block' || !/^I?\d+:\d+(?:;I?\d+:\d+)*$/.test(scope.rootNodeId))
      )
        throw toolIssue('INVALID_ARGUMENT', 'VALIDATION_FAILED', {
          stage: 'tool',
          tool: 'check_rules',
        });
      const normalized = validate(() => assertArtifactPath(relative));
      const blockPath = normalized.split('/').includes('blocks');
      if (
        blockPath &&
        (mode !== 'block' || path.posix.basename(path.posix.dirname(normalized)) !== 'blocks')
      )
        throw invalidBlockScope(normalized, '请用 block 模式检查准确的 blocks/<alias> 目录。');
      const inferScope = blockPath && !scope?.rootNodeId;
      let reportRoot: string | undefined;
      const product = await resolveWorkspacePath(restored.workspace, normalized);
      if (!fileKey)
        throw toolIssue(
          'FIGMA_ARGUMENT_CONFLICT',
          'FIGMA_ADDRESS_MISSING',
          {
            stage: 'tool',
            tool: 'check_rules',
          },
          {
            detail:
              '缺少唯一设计主稿，请先用 figma(fetch-node,figmaUrl,bindSession=true) 显式选择并完整读取会话主稿，不能猜选。',
          },
        );
      let isDirectory: boolean;
      try {
        isDirectory = (await fs.stat(product)).isDirectory();
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
        throw toolIssue('FILE_NOT_FOUND', 'VALIDATION_FAILED', {
          stage: 'tool',
          tool: 'check_rules',
        });
      }
      if (!isDirectory)
        throw toolIssue('INVALID_ARGUMENT', 'VALIDATION_FAILED', {
          stage: 'tool',
          tool: 'check_rules',
        });
      const measured = new Set<import('../../../shared/executionRules').CheckId>();
      const incompleteCache = () => {
        input.ruleRecord?.check('GATE-cache-truncation', 'failed', defaultNode);
        return JSON.stringify(toolFeedback('FIGMA_CACHE_INCOMPLETE'));
      };
      const mergeProblems: { file: string; actual: string }[] = [];
      for (const file of await list()) {
        if (
          !file.startsWith(normalized + '/') ||
          !/\.(?:[cm]?[jt]sx?|css|scss|sass|less|styl|html|vue|svelte)$/i.test(file)
        )
          continue;
        const source = await fs.readFile(
          await resolveWorkspacePath(restored.workspace, file),
          'utf8',
        );
        if (flat && mode === 'merge') {
          measured.add('H5-BLOCK-DEPENDENCY');
          const actual = flatProblem(file, source);
          if (actual) mergeProblems.push({ file, actual });
        }
        if (
          hasLocalImageUrl(file, source) ||
          (input.target !== 'h5' && nativeImageSource(input.target, file, source) === null)
        ) {
          input.ruleRecord?.check('INVALID_ASSET_URL', 'failed');
          throw toolIssue(
            'INVALID_ASSET_URL',
            'VALIDATION_FAILED',
            { stage: 'tool', tool: 'check_rules' },
            { path: file },
          );
        }
        measured.add('INVALID_ASSET_URL');
      }
      if (mode === 'merge') validationAttempted = true;
      /** 已知截断根或规则明确依赖的缺失主根最多补证一次，不为普通merge强制联网。 */
      let rootNodeId = scope?.rootNodeId;
      let cache;
      let rootText = '';
      if (defaultNode) {
        const root = await resolveWorkspacePath(
          restored.workspace,
          `.d2c-cache/${fileKey}/nodes/${defaultNode.replace(':', '_')}.json`,
        );
        let rootMissing = false;
        /** 仅ENOENT构成缺失补证前提；损坏正文与存储故障继续终止。 */
        const readRoot = async () => {
          try {
            const text = await fs.readFile(root, 'utf8');
            rootMissing = false;
            rootText = text;
            return JSON.parse(text);
          } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
            rootMissing = true;
          }
        };
        cache = await readRoot();
        const bound = designs.binding();
        const key = bound ? referenceKey(bound) : undefined;
        let requiredRoot = inferScope;
        if (rootMissing && !requiredRoot && bound) {
          for (const file of await list()) {
            if (
              !file.startsWith(normalized + '/') ||
              path.posix.basename(file) !== 'rule-hits.json'
            )
              continue;
            const expected = synced.get(file);
            if (!expected) continue;
            const content = await fs.readFile(
              await resolveWorkspacePath(restored.workspace, file),
              'utf8',
            );
            if (createHash('sha256').update(content).digest('hex') !== expected) continue;
            let report;
            try {
              report = JSON.parse(content);
            } catch {
              continue;
            }
            if (
              report?.block === path.posix.dirname(file) &&
              report.cache_key === fileKey &&
              (report.nativeScan ||
                report.generated_by === 'native-rule-scan' ||
                report.context?.scan_kind === 'design_triggers')
            ) {
              requiredRoot = true;
              break;
            }
          }
        }
        if (
          (cache && Object.hasOwn(cache, '_depth') && cache._depth !== null) ||
          (rootMissing && requiredRoot)
        ) {
          if (
            !bound ||
            !key ||
            bound.fileKey !== fileKey ||
            bound.rootNodeId !== defaultNode ||
            (!rootMissing && cache.node?.id !== defaultNode)
          )
            return incompleteCache();
          input.signal.throwIfAborted();
          await input.assertLease();
          const prior = ruleRootFetches.get(key);
          if (prior) throw prior;
          if (!ruleRootFetches.has(key)) {
            ruleRootFetches.set(key, undefined);
            try {
              // 直接复用受控实现，避免重入串行工具队列；节点大回执不进入模型上下文。
              const priorRevision = mutation;
              await tools.figma(
                'fetch-node',
                { nodeId: defaultNode, figmaUrl: bound.figmaUrl },
                { figmaUrl: bound.figmaUrl },
              );
              // 自动补抓仅能恢复同一绑定根。扫描器仍须复现原指纹并校验全部判断。
              const file =
                '.d2c-cache/' + fileKey + '/nodes/' + designNodeFilename(defaultNode) + '.json';
              const digest = synced.get(file);
              if (
                digest &&
                mutation === priorRevision + 1 &&
                copyEdit?.revision === priorRevision &&
                ruleWritePaths.size === 1 &&
                ruleWritePaths.has(copyEdit.file)
              ) {
                recoveredRoot = { file, digest };
                copyEdit.revision = mutation;
              }
            } catch (error) {
              input.signal.throwIfAborted();
              if (error instanceof ToolIssue) {
                const failure = new ToolIssue(
                  toolFeedback(error.feedback.code, {
                    ...error.feedback,
                    detail: `完整根缓存缺口仍未补齐（FIGMA_CACHE_INCOMPLETE），本 runtime 已尝试自动补抓。${error.feedback.detail ?? ''}`,
                  }),
                  error.failure,
                );
                ruleRootFetches.set(key, failure);
                throw failure;
              }
              throw error;
            }
            input.signal.throwIfAborted();
            await input.assertLease();
            assertDesignScope({ figmaUrl: bound.figmaUrl });
            cache = await readRoot();
          }
        }
        if (rootMissing && input.target !== 'h5' && mode === 'merge') return incompleteCache();
        if (
          key &&
          ruleRootFetches.has(key) &&
          (!cache ||
            cache._depth !== null ||
            cache.node?.id !== defaultNode ||
            (cache.truncatedSuspects !== undefined &&
              (!Array.isArray(cache.truncatedSuspects) || cache.truncatedSuspects.length)))
        )
          return incompleteCache();
      }
      const page = await pageForRules(normalized, cache, rootText);
      const pageRoot = page?.root ?? defaultNode;
      const ruleCache = page ? { _depth: null, node: page.frame } : cache;
      if (
        page &&
        rootNodeId &&
        (!page.ids.has(rootNodeId) || (!blockPath && rootNodeId !== pageRoot))
      )
        throw invalidBlockScope(normalized, '指定的节点不在当前页面画板内。');
      const editedScope =
        !!copyEdit &&
        (copyEdit.file.startsWith(normalized + '/') ||
          !!copyEdit.page?.startsWith(normalized + '/'));
      let copyCheck = false;
      let pageScan = false;
      let reusedScan = false;
      let firstPending:
        | { diagnostic: ReturnType<typeof nativeScanDiagnostic>; output: string; detail: string }
        | undefined;
      /** 新原生报告必须对应当前输入并完成疑难项，文件存在本身不是有效扫描。 */
      for (const file of await list()) {
        if (!file.startsWith(normalized + '/') || path.posix.basename(file) !== 'rule-hits.json')
          continue;
        const content = await fs.readFile(
          await resolveWorkspacePath(restored.workspace, file),
          'utf8',
        );
        let savedReport;
        try {
          savedReport = JSON.parse(content);
        } catch {
          continue;
        }
        if (
          !savedReport?.nativeScan &&
          savedReport?.generated_by !== 'native-rule-scan' &&
          savedReport?.context?.scan_kind !== 'design_triggers'
        )
          continue;
        if (inferScope && file === normalized + '/rule-hits.json') {
          if (
            savedReport.block !== normalized ||
            savedReport.cache_key !== fileKey ||
            typeof savedReport.context?.rootNodeId !== 'string' ||
            !savedReport.context.rootNodeId
          )
            throw invalidBlockScope(
              normalized,
              '报告缺少本块根或与当前目录、设计稿不匹配，请重新扫描本区块。',
            );
          reportRoot = savedReport.context.rootNodeId;
        }
        const evidence: { reason?: string; page?: PageScope; rootText: string } = {
          page,
          rootText,
        };
        const scanRoot = savedReport.context?.rootNodeId;
        const current = await scanRules(file, scanRoot, evidence);
        const binding = designs.binding();
        const blocked =
          (!copyEdit && current.prior && (scope?.rootNodeId || scope?.userDesignUrls?.length)) ||
          (scope?.rootNodeId && scope.rootNodeId !== scanRoot)
            ? 'requested_root_mismatch'
            : file !== normalized + '/rule-hits.json' &&
                !(mode === 'merge' && flat && nestedReport(normalized, file))
              ? 'scope_changed'
              : scope?.userDesignUrls?.some((url) => {
                    const target = designTarget(url);
                    return (
                      !binding ||
                      (referenceKey(target) !== referenceKey(binding) &&
                        referenceKey(target) !== referenceKey(binding, scanRoot))
                    );
                  })
                ? 'reference_changed'
                : evidence.reason;
        if (!blocked && copyEdit?.revision === mutation) copyCheck = true;
        const reuse = prepareRuleReuse(
          current,
          content,
          blocked,
          input.textFileBytes,
          input.redact,
        );
        const effective = reuse.candidate ?? content;
        if (reuse.candidate) {
          // 先核实本块映射。按正常稳定写入推进修订，即使只复用部分判断也能在下一轮继续。
          const directory = path.posix.dirname(file);
          if (subagentBlockDirectory(file) === directory && pageRoot)
            await blockRuleRoot(restored.workspace, directory, scanRoot, pageRoot, ruleCache);
          input.signal.throwIfAborted();
          await input.assertLease();
          await tools.write(file, effective);
          if (synced.get(file) !== digestText(effective))
            throw new RunExecutionError('VALIDATION_FAILED', { stage: 'validation' });
          if (copyEdit && mutation === copyEdit.revision + 1) {
            migratedReports.add(file);
            copyEdit.revision = mutation;
          }
          reusedScan = true;
        }
        const check = inspectNativeScan(current, effective);
        if (
          file === normalized + '/rule-hits.json' &&
          scanRoot === pageRoot &&
          !check.problems.length
        )
          pageScan = true;
        // 设计指纹未变也不能用旧判断覆盖本次必须重开的文案项。
        if (
          !reuse.candidate &&
          current.prior?.method === 'sameFingerprint' &&
          !check.problems.length
        ) {
          check.reason = reuse.reason ?? 'report_mismatch';
          check.problems.push('当前文案涉及的旧判断无法安全更新，请重新核对本报告。');
        }
        input.ruleRecord?.check(
          'GATE-native-rule-scan',
          check.problems.length ? 'failed' : 'passed',
        );
        if (!check.problems.length) {
          input.ruleRecord?.review(reuse.candidate ? JSON.parse(effective) : savedReport);
          continue;
        }
        const diagnostic = nativeScanDiagnostic(current, file, savedReport, check, reuse);
        const detail =
          diagnostic.action === 'review_pending'
            ? '仅委派本报告的 rule_scan，按 scan_pending 补齐未决项，无需重扫其他区块。'
            : '仅重新扫描失败报告对应的范围，核对输入和旧报告后再执行规则检查。';
        const output = JSON.stringify({
          ok: false,
          nativeScanDiagnostic: diagnostic,
          violations: check.problems.map((message) => ({
            rule: 'GATE-native-rule-scan',
            file,
            message,
          })),
        });
        // 同一笔平铺修改可同时涉及页面与区块。先核验其余报告，避免补审写入后丢失原始证据。
        if (mode === 'merge' && editedScope && diagnostic.action === 'review_pending') {
          firstPending ??= { diagnostic, output, detail };
          continue;
        }
        recordRuleReuse(diagnostic.status, diagnostic.reason);
        if (mode === 'merge') await saveRuleResult(normalized, mutation, { code: 1, output });
        return JSON.stringify({
          ...toolFeedback('RULES_FAILED', { detail }),
          nativeScanDiagnostic: diagnostic,
          report: output,
        });
      }
      if (firstPending) {
        const { diagnostic, output, detail } = firstPending;
        recordRuleReuse(diagnostic.status, diagnostic.reason);
        await saveRuleResult(normalized, mutation, { code: 1, output });
        return JSON.stringify({
          ...toolFeedback('RULES_FAILED', { detail }),
          nativeScanDiagnostic: diagnostic,
          report: output,
        });
      }
      if (pageRoot && inferScope) {
        rootNodeId = await blockRuleRoot(
          restored.workspace,
          normalized,
          reportRoot,
          pageRoot,
          ruleCache,
        );
      }
      if (inferScope && !rootNodeId)
        throw invalidBlockScope(normalized, '缺少绑定的设计根，请先读取当前主稿。');
      let checkedMutation = mutation;
      const scopeArgs = blockRuleScopeArgs(
        mode,
        rootNodeId ?? (page && !blockPath ? pageRoot : undefined),
        pageRoot,
        ruleCache,
      );
      const bound = designs.current();
      let recoveryRoots: ReturnType<typeof designTarget>[] = [];
      const verified = new Set(fetchedRuleDesigns);
      if (bound && scope?.userDesignUrls?.length) {
        const roots = scope.userDesignUrls
          .map((url) => designTarget(url))
          .filter(
            (target) =>
              target.fileKey === bound.fileKey &&
              new URL(target.figmaUrl).hostname === new URL(bound.figmaUrl).hostname &&
              target.rootNodeId !== rootNodeId &&
              target.rootNodeId !== bound.rootNodeId &&
              target.rootNodeId !== pageRoot,
          );
        // 只恢复本次显式同稿参考的证据；逐次核对稳定摘要，不跨请求记忆“已读过”。
        for (const target of roots) {
          const key = referenceKey(target);
          if (verified.has(key)) continue;
          const relative = `.d2c-cache/${target.fileKey}/nodes/${target.rootNodeId.replace(':', '_')}.json`;
          const expected = synced.get(relative);
          const saved = input.savedFiles?.find((file) => file.path === relative);
          if (!expected || (saved && saved.kind !== 'internal')) continue;
          input.signal.throwIfAborted();
          await input.assertLease();
          let bytes: Buffer;
          try {
            bytes = await fs.readFile(await resolveWorkspacePath(restored.workspace, relative));
          } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
            throw error;
          }
          if (createHash('sha256').update(bytes).digest('hex') !== expected) continue;
          let reference;
          try {
            reference = JSON.parse(bytes.toString('utf8'));
          } catch {
            continue;
          }
          if (
            reference?._depth === null &&
            reference.node?.id === target.rootNodeId &&
            (reference.truncatedSuspects === undefined ||
              (Array.isArray(reference.truncatedSuspects) && !reference.truncatedSuspects.length))
          )
            verified.add(key);
        }
        if (scope.recoverMissingReference && designs.binding() && !referenceRecoveryAttempted)
          recoveryRoots = roots.filter((target) => !verified.has(referenceKey(target)));
        const verifiedRoots = roots.filter((target) => verified.has(referenceKey(target)));
        if (verifiedRoots.length) {
          const ids = await blockReferenceTextIds(
            restored.workspace,
            normalized,
            fileKey,
            new Set(verifiedRoots.map((target) => target.rootNodeId)),
            await list(),
          );
          for (const id of ids) scopeArgs.push('--r21-reference-text', id);
        }
      }
      const urls = input.assetUrls?.() ?? {};
      const mergedEntries: MergedEntry[] = [];
      let images: Map<string, string>;
      try {
        const entries: RuleImage[] = [];
        for (const [slug, design] of activeSlices) {
          const inspected = await reuseSlices(slug, design);
          if (!inspected) throw new RunExecutionError('VALIDATION_FAILED', { stage: 'validation' });
          const inScope =
            bound && (sameTarget(design, bound) || nestedSliceTarget(bound, design, cache));
          const identities = new Map(inspected.images.map((image) => [image.path, image]));
          for (const theme of inspected.value.themes) {
            for (const entry of theme.entries) {
              if (path.posix.basename(entry.filepath) !== entry.filename)
                throw new RuleImageMappingError('IMAGE_PATH_INVALID', [entry.filepath]);
              const url = urls[entry.filepath];
              if (!url) continue;
              const identity = identities.get(entry.filepath);
              if (!identity)
                throw new RuleImageMappingError('IMAGE_IDENTITY_MISSING', [entry.filepath]);
              if (entry.coveredNodeIds?.length && inScope && (!page || page.ids.has(entry.nodeId)))
                mergedEntries.push(entry);
              entries.push({ ...identity, url });
            }
          }
        }
        images = createRuleImageMap(entries);
      } catch (error) {
        if (!(error instanceof RuleImageMappingError)) throw error;
        await input.assertLease();
        input.signal.throwIfAborted();
        const output = JSON.stringify(ruleImageMappingReport(error));
        input.ruleRecord?.report(output);
        if (mode === 'merge')
          await saveRuleResult(normalized, checkedMutation, { code: 1, output });
        return JSON.stringify({ ...toolFeedback('RULES_FAILED'), report: output });
      }
      const checkCacheKey = fileKey;
      const executeRules = (target: string, cwd: string) =>
        script(
          'check-rules.mjs',
          [`--${mode}`, target, '--cache-key', checkCacheKey, ...scopeArgs],
          false,
          cwd,
        );
      const runRules = (target = product, cwd = restored.workspace) =>
        page
          ? runPageRules(
              restored.directory,
              cwd,
              normalized,
              checkCacheKey,
              page,
              input.signal,
              executeRules,
            )
          : executeRules(target, cwd);
      const invalidReport = async () => {
        input.ruleRecord?.check('RULES_REPORT_INVALID', 'failed');
        await input.assertLease();
        input.signal.throwIfAborted();
        const detail =
          '规则报告缺失、不完整或与检查范围不一致，自动重试一次仍未取得有效结果。请缩小范围分块排查后重查，不能视为通过。';
        if (mode === 'merge') {
          const output = JSON.stringify({
            ok: false,
            checked: [],
            skipped: [],
            passed: [],
            failed: ['RULES_REPORT_INVALID'],
            warnings: [],
            violations: [{ rule: 'RULES_REPORT_INVALID', message: detail }],
          });
          await saveRuleResult(normalized, checkedMutation, { code: 1, output });
        }
        return JSON.stringify(toolFeedback('RULES_FAILED', { detail }));
      };
      // 只复用同一运行内、同一范围且输入未变化的动画接入检查。前置门禁照常执行。
      const hasAnimation = mode === 'merge' && [...synced.keys()].some(isLottieModulePath);
      const mergeKey = () => JSON.stringify([normalized, scope, mutation, ruleInputs()]);
      if (
        hasAnimation &&
        previousMerge &&
        previousReport?.passed &&
        previousReport.mutation === mutation &&
        previousMerge.key === mergeKey()
      ) {
        await input.assertLease();
        input.signal.throwIfAborted();
        report = previousReport;
        animationMerge = previousMerge;
        if (input.trackLocalEditEvidence)
          passingRuleCheck = { path: normalized, mode, mutation, inputs: ruleInputs() };
        recordRuleReuse('cached');
        return previousMerge.output;
      }
      recordRuleReuse(reusedScan || copyCheck ? 'reused' : 'full');
      let result = await runRulesReport(() => runRules());
      if (!result) return invalidReport();
      let incompleteReference = false;
      const missing =
        recoveryRoots.length && result.code === 1 ? missingReferenceIds(result.output) : [];
      if (missing.length && bound) {
        const refs = new Map(recoveryRoots.map((target) => [target.rootNodeId, target]));
        // 主稿树已有的节点无需另外拉取，尤其是 merge 时本轮提供的区块链接。
        if (cache?.node && refs.size > 1) {
          const pending = [cache.node];
          while (pending.length && refs.size) {
            const node = pending.pop();
            if (typeof node?.id === 'string') refs.delete(node.id);
            if (Array.isArray(node?.children)) pending.push(...node.children);
          }
        }
        const cold = [];
        for (const target of refs.values()) {
          const relative = `.d2c-cache/${target.fileKey}/nodes/${target.rootNodeId.replace(':', '_')}.json`;
          if (synced.has(relative)) continue;
          try {
            await fs.stat(await resolveWorkspacePath(restored.workspace, relative));
          } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
            cold.push(target);
          }
        }
        if (cold.length === 1) {
          referenceRecoveryAttempted = true;
          const [target] = cold;
          // 同一规则调用内复用受控工具实现。节点正文留在受保护缓存，不发送给模型。
          await tools.figma(
            'fetch-node',
            { nodeId: target.rootNodeId, figmaUrl: target.figmaUrl },
            { figmaUrl: bound.figmaUrl },
          );
          input.signal.throwIfAborted();
          await input.assertLease();
          assertDesignScope({ figmaUrl: bound.figmaUrl });
          checkedMutation = mutation;
          const ids = fetchedRuleDesigns.has(referenceKey(target))
            ? new Set(
                await blockReferenceTextIds(
                  restored.workspace,
                  normalized,
                  fileKey,
                  new Set([target.rootNodeId]),
                  await list(),
                ),
              )
            : new Set<string>();
          if (missing.every((id) => ids.has(id))) {
            for (const id of missing) scopeArgs.push('--r21-reference-text', id);
            result = await runRulesReport(() => runRules());
            if (!result) return invalidReport();
          } else incompleteReference = true;
        }
      }
      if (images.size || (hasAnimation && result.output.includes('IMG-reconcile'))) {
        const view = await createRulesWorkspace({
          workspace: restored.workspace,
          directory: restored.directory,
          product: normalized,
          files: ['pp-d2c.config.json', ...(await list())],
          images,
          signal: input.signal,
        });
        try {
          if (view.references) {
            const mapped = await runRulesReport(() => runRules(view.product, view.directory), {
              original: result.output,
              directory: view.directory,
              workspace: view.workspace,
              references: view.references,
            });
            if (!mapped) {
              await view.assertUnchanged(['pp-d2c.config.json', ...(await list())]);
              return await invalidReport();
            }
            result = { code: mapped.code, output: input.redact(mapped.output) };
          }
          await view.assertUnchanged(['pp-d2c.config.json', ...(await list())]);
        } finally {
          await view.dispose();
        }
      }
      if (mergedEntries.length && result.code === 1 && /"R(?:16|21)"/.test(result.output)) {
        const files = (await list()).filter(
          (path) => path.startsWith(normalized + '/') && /\.[jt]sx?$/.test(path),
        );
        const sources = await Promise.all(
          files.map(async (path) => ({
            path,
            content: await fs.readFile(
              await resolveWorkspacePath(restored.workspace, path),
              'utf8',
            ),
          })),
        );
        const checked = reconcileMergedImages(
          result.output,
          mergedEntries,
          urls,
          sources,
          input.target === 'h5' ? 'web' : 'native',
        );
        if (checked) {
          for (const item of checked.mergedImageEvidence.resolved)
            if (item.nodeId)
              input.ruleRecord?.match('SLICE-COVERAGE', fileKey + '/' + item.nodeId, item.nodeId);
          result = { code: checked.ok ? 0 : 1, output: input.redact(JSON.stringify(checked)) };
        }
      }
      if (input.target === 'rn' && mode === 'merge') {
        const checked = appendImageCoverage(result.output, await checkRnImageCoverage(normalized));
        result = { code: checked.ok ? 0 : 1, output: input.redact(JSON.stringify(checked)) };
      }
      await input.assertLease();
      input.signal.throwIfAborted();
      if (
        mutation !== checkedMutation ||
        JSON.stringify(input.assetUrls?.() ?? {}) !== JSON.stringify(urls)
      )
        throw new RunExecutionError('VALIDATION_FAILED', { stage: 'validation' });
      if (mode === 'merge') {
        const paint: PaintPlan[] = [];
        for (const [slug, design] of activeSlices) {
          if (!boundDesign || !sameTarget(design, boundDesign)) continue;
          const inspected = await reuseSlices(slug, design);
          const plans = inspected?.value.paint;
          if (Array.isArray(plans))
            paint.push(...plans.filter((plan) => !page || page.ids.has(plan.nodeId)));
        }
        if (paint.length) {
          const files = (await list()).filter(
            (file) =>
              file.startsWith(normalized + '/') && /\.(?:[jt]sx?|css|scss|less)$/.test(file),
          );
          const sources = await Promise.all(
            files.map(async (path) => ({
              path,
              content: await fs.readFile(
                await resolveWorkspacePath(restored.workspace, path),
                'utf8',
              ),
            })),
          );
          const issues = paintCoverage(paint, sources, measured);
          if (issues.length) {
            const checked = JSON.parse(result.output);
            checked.ok = false;
            checked.violations.push(...issues);
            checked.failed = [...new Set([...checked.failed, ...issues.map((i) => i.rule)])];
            checked.checked = [...new Set([...checked.checked, ...checked.failed])];
            result = { code: 1, output: input.redact(JSON.stringify(checked)) };
          }
        }
      }
      if (mergeProblems.length) {
        const checked = JSON.parse(result.output);
        const rule = 'H5-BLOCK-DEPENDENCY';
        checked.ok = false;
        checked.checked.push(rule);
        checked.violations.push(
          ...mergeProblems.map((issue) => ({
            ...issue,
            rule,
            nodeId: '',
            name: '页面合并',
            type: 'SOURCE',
            expected: '页面可脱离 blocks 独立使用',
            line: 0,
            snippet: '',
          })),
        );
        checked.failed = [...new Set(checked.violations.map((v: { rule: string }) => v.rule))];
        result = { code: 1, output: input.redact(JSON.stringify(checked)) };
      }
      if (
        (editedScope || copyCheck) &&
        result.code === 0 &&
        !completeCopyCheck(result.output, input.target, mode)
      )
        return invalidReport();
      // 用相同冻结规则与设计输入重新核验旧源码。绝不从缓存的失败报告推断局部通过。
      const baseline = copyBaseline;
      let historical: number | undefined;
      if (
        baseline &&
        mode === 'merge' &&
        pageScan &&
        !incompleteReference &&
        !scope?.userDesignUrls?.length &&
        blockRuleScopeArgs('merge', undefined, pageRoot, ruleCache).length &&
        path.posix.dirname(baseline.file) === normalized &&
        originalDesign === designs.current()?.figmaUrl &&
        originalAssetUrls === JSON.stringify(input.assetUrls?.() ?? {}) &&
        synced.get(baseline.file) === baseline.currentHash &&
        [...ruleWritePaths].every(
          (file) =>
            file === baseline.file ||
            file === normalized + '/rule-hits.json' ||
            nestedReport(normalized, file),
        )
      ) {
        const affected = copyScope(ruleCache.node, baseline.change);
        if (affected && result.code === 0 && completeCopyCheck(result.output, 'h5')) historical = 0;
        const issues = affected && result.code === 1 && coverageIssues(result.output, affected);
        if (affected && issues) {
          const files = ['pp-d2c.config.json', ...(await list())];
          if (files.includes(baseline.file)) {
            const view = await createRulesWorkspace({
              workspace: restored.workspace,
              directory: restored.directory,
              product: normalized,
              files,
              images,
              signal: input.signal,
              baseline,
            });
            try {
              const previous = await runRulesReport(() => runRules(view.product, view.directory));
              await view.assertUnchanged(['pp-d2c.config.json', ...(await list())]);
              if (previous?.code === 1)
                historical = unchangedCoverage(
                  previous.output.replaceAll(view.directory, restored.workspace),
                  issues,
                  affected,
                );
            } finally {
              await view.dispose();
            }
            await input.assertLease();
            input.signal.throwIfAborted();
            if (
              mutation !== checkedMutation ||
              originalAssetUrls !== JSON.stringify(input.assetUrls?.() ?? {})
            )
              throw new RunExecutionError('VALIDATION_FAILED', { stage: 'validation' });
          }
        }
      }
      measured.add('RULES_REPORT_INVALID');
      input.ruleRecord?.report(result.output, mode, [...measured]);
      if (mode === 'merge') {
        await saveRuleResult(normalized, checkedMutation, result);
        if (baseline && historical !== undefined && mutation === checkedMutation)
          localEvidence = {
            entry: baseline.file,
            change: baseline.change,
            historical,
            mutation,
            inputs: ruleInputs(),
          };
      }
      if (result.code === 1)
        return JSON.stringify({
          ...toolFeedback(
            'RULES_FAILED',
            incompleteReference
              ? {
                  detail:
                    '已补取本轮明确引用的参考节点，但无法验证全部来源字面量。核对数据来源和实际文案，保留已有真实节点标记。',
                }
              : {},
          ),
          report: result.output,
        });
      if (hasAnimation && result.code === 0)
        animationMerge = { key: mergeKey(), output: result.output };
      if (input.trackLocalEditEvidence && result.code === 0)
        passingRuleCheck = { path: normalized, mode, mutation, inputs: ruleInputs() };
      return result.output;
    },
    /** 优先复用完整切图；尺寸告警交由模型对话处理，不设置人工审批门禁。 */
    async slices(slug, options = {}) {
      requiresRules = true;
      const target = designs.resolve('prepare_slices', options.figmaUrl, options.rootNodeId);
      const claimed = sliceClaims.get(slug);
      const updating = claimed && sameTarget(claimed, target);
      if (
        input.localScope?.() &&
        !options.rootNodeId &&
        !updating &&
        target.figmaUrl === designs.current()?.figmaUrl
      )
        return JSON.stringify({
          status: 'scope_required',
          message:
            '当前为局部需求。先定位目标组件，按组件分别指定 rootNodeId 和不同 slug，仅截取对应区域。若主稿本身就是目标组件，核实后显式传其节点。',
        });
      if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug))
        throw toolIssue('INVALID_ARGUMENT', 'VALIDATION_FAILED', {
          stage: 'tool',
          tool: 'prepare_slices',
        });
      let design: SliceDesign;
      try {
        design = {
          figmaUrl: target.figmaUrl,
          ...(updating ? claimed : {}),
          ...(options.baseUrl !== undefined
            ? { baseUrl: designTarget(options.baseUrl).figmaUrl }
            : {}),
          ...(options.names ? { names: { ...options.names } } : {}),
        };
        validateSliceNames(design.names ?? {});
      } catch {
        throw toolIssue('INVALID_ARGUMENT', 'VALIDATION_FAILED', {
          stage: 'tool',
          tool: 'prepare_slices',
        });
      }
      /** 显式基线优先；省略参数时沿用原 last-page 约定，并纳入缓存范围。 */
      if (!design.baseUrl && options.rootNodeId) design.baseUrl = design.figmaUrl;
      if (!design.baseUrl) {
        try {
          const last = JSON.parse(
            await fs.readFile(
              await resolvePath(restored.workspace, '.d2c-cache/last-page.json'),
              'utf8',
            ),
          );
          if (last.fileKey && (last.rootNodeId || last.nodeId))
            design.baseUrl = designTarget(
              `https://www.figma.com/design/${last.fileKey}/?node-id=${(last.rootNodeId ?? last.nodeId).replace(':', '-')}`,
            ).figmaUrl;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      if (claimed && !sameTarget(claimed, design))
        throw toolIssue('INVALID_ARGUMENT', 'VALIDATION_FAILED', {
          stage: 'tool',
          tool: 'prepare_slices',
        });
      sliceClaims.set(slug, design);
      const { fileKey } = designTarget(design.figmaUrl);
      const assetUrlsPath = `.d2c-cache/${fileKey}/asset-urls.json`;
      async function recordProgress(value: SliceProgress) {
        if (!input.progress) return;
        try {
          await input.progress(value);
        } catch (error) {
          throw executionError(error, 'STORAGE_FAILED', { stage: 'storage' });
        }
      }
      const reused = await reuseSlices(slug, design);
      if (reused) {
        await publishAssetUrls(true, fileKey);
        input.ruleRecord?.slices(fileKey, reused.value);
        const changes = { added: 0, changed: 0, removed: 0, reused: reused.total };
        await recordProgress({
          stage: 'slices',
          phase: 'saving',
          total: reused.total,
          completed: reused.total,
          failed: 0,
          ...changes,
        });
        return JSON.stringify({
          manifest: slicePaths(slug, design).manifest,
          assetUrls: assetUrlsPath,
          reused: true,
          changes,
          ...mergedSliceSummary(reused.value),
          ...transparentNotice(reused.value.themes[0].entries),
          total: reused.total,
          failed: 0,
          warningCount: reused.warningCount,
          confirmationPolicy: 'conversation',
          message: '已复用完整切图；告警及业务确认通过普通对话处理。',
        });
      }
      activeSlices.delete(slug);
      input.sliceBindings?.delete(slug);
      mutation++;
      const relative = slicePaths(slug, design).manifest;
      const manifest = await resolveWorkspacePath(restored.workspace, relative);
      await input.assertLease();
      input.signal.throwIfAborted();
      const reconsider = JSON.stringify({
        status: 'guidance_pending',
        message: '有新的用户需求，已中止本批切图。先读取新需求并重新确定范围，勿直接重试。',
      });
      if (await input.pendingGuidance?.()) {
        if (!claimed) sliceClaims.delete(slug);
        return reconsider;
      }
      const replan = new AbortController();
      const sliceSignal = AbortSignal.any([input.signal, replan.signal]);
      const network = createSliceNetwork({
        proxyUrl: input.proxyUrl,
        allowedHosts: input.allowedHosts,
        token: await input.token(),
        signal: sliceSignal,
        uploadBytes: input.uploadBytes,
      });
      const stopWatching = input.pendingGuidance
        ? watchControl(input.pendingGuidance, () => replan.abort())
        : undefined;
      try {
        await prepareSlices({
          target: input.target,
          workspace: restored.workspace,
          figmaUrl: design.figmaUrl,
          baseUrl: design.baseUrl,
          names: design.names,
          slug,
          figmaBase: executionConfig.unit?.figmaBase,
          trimTransparentBackgrounds:
            input.target === 'h5' && executionConfig.slice?.trimTransparentBackgrounds === true,
          assetsDir: executionConfig.images?.assetsDir || 'static/',
          // Per-item validation needs a stable recipe; the full-manifest gate still checks revision.
          scope: sliceScope(
            design.figmaUrl,
            input.target,
            restored.configHash,
            restored.bundleHash,
            { baseUrl: design.baseUrl },
          ),
          priorFiles,
          onNodeProofs: (proofs) => nodeProofs.set(slug, proofs),
          signal: sliceSignal,
          request: network.request,
          assertLease: input.assertLease,
          saveText: saveCacheText,
          async onRootName(name) {
            if (!sessionNameRead && (!boundDesign || sameTarget(design, boundDesign))) {
              await input.onFigmaRoot?.(name);
              sessionNameRead = true;
            }
          },
          async saveBinary(relative, content, webpScale) {
            await input.assertLease();
            sliceSignal.throwIfAborted();
            const filename = await resolveWorkspacePath(restored.workspace, relative);
            await input.saveBinary(relative, content, webpScale);
            await fs.mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
            await fs.writeFile(filename, content, { mode: 0o600 });
            const digest = sliceHash(content);
            if (synced.get(relative) !== digest) recordRuleWrite(relative);
            synced.set(relative, digest);
            if (relative.endsWith('.png'))
              alphaByPath.set(relative, await sliceAlpha(content, digest));
            assetFiles.set(relative, {
              path: relative,
              kind: 'asset',
              sha256: digest,
              size: content.length,
            });
            await publishAssetUrls(true, fileKey);
          },
          progress: recordProgress,
        });
        sliceSignal.throwIfAborted();
      } catch (error) {
        if (!replan.signal.aborted || input.signal.aborted) throw error;
        if (!claimed) sliceClaims.delete(slug);
        return reconsider;
      } finally {
        stopWatching?.();
        await network.close();
      }
      mutation++;
      const content = await fs.readFile(manifest, 'utf8');
      let inspected: ReturnType<typeof inspectSliceManifest>;
      try {
        inspected = inspectSliceManifest(content, slug, await currentSliceFiles());
      } catch (error) {
        throw toolIssue(
          'RESOURCE_UNAVAILABLE',
          'FIGMA_REQUEST_FAILED',
          {
            stage: 'tool',
            tool: 'prepare_slices',
          },
          {},
          new SliceDiagnosticError({
            phase: 'manifest',
            reason: 'MANIFEST_INVALID',
            bytes: Buffer.byteLength(content),
          }),
        );
      }
      await storeSliceCache(slug, inspected, design);
      input.ruleRecord?.slices(fileKey, inspected.value);
      return JSON.stringify({
        manifest: relative,
        assetUrls: assetUrlsPath,
        reused: false,
        changes: inspected.value.changes,
        ...mergedSliceSummary(inspected.value),
        ...transparentNotice(inspected.value.themes[0].entries),
        total: inspected.total,
        failed: 0,
        warningCount: inspected.warningCount,
        confirmationPolicy: 'conversation',
        message: '切图已完成；告警及业务确认通过普通对话处理。',
      });
    },
  };
  /** 对外只抛固定类型；原始文件、脚本和存储异常仅留在内存 cause 链。 */
  function guarded<T extends unknown[], R>(
    tool: FailureTool,
    action: (...args: T) => Promise<R>,
    command?: (...args: T) => FailureCommand | undefined,
  ) {
    return async (...args: T) => {
      try {
        return await action(...args);
      } catch (error) {
        if (error instanceof ToolIssue) throw error;
        if (
          error instanceof RunExecutionError &&
          ['CREDENTIAL_UNAVAILABLE', 'FIGMA_ADDRESS_MISSING'].includes(error.code)
        )
          throw new ToolIssue(
            toolFeedback('RESOURCE_UNAVAILABLE'),
            new RunExecutionError(
              error.code,
              { ...error.context, tool, requiresUser: true },
              error,
            ),
          );
        throw executionError(error, 'TOOL_FAILED', {
          stage: 'tool',
          tool,
          ...(command ? { command: command(...args) } : {}),
        });
      }
    };
  }
  let scriptQueue: Promise<unknown> = Promise.resolve();
  /** 文件副作用与缓存脚本共用短临界区；模型循环及普通 list/read 不持锁。 */
  function runScriptAction<T>(action: () => Promise<T>): Promise<T> {
    const pending = scriptQueue.then(action);
    scriptQueue = pending.catch(() => {});
    return pending;
  }
  // 一轮内文件与规则包不可跨会话共享。检查输出本身不构成下一次检查的输入。
  const evidenceKey = () =>
    digestText(
      JSON.stringify([
        nativeRuleScanRevision,
        restored.configHash,
        restored.bundleHash,
        input.target,
        designs.current()?.figmaUrl,
        input.assetUrls?.(),
        input.sliceIssues?.(),
        [...synced]
          .filter(([file]) => !file.endsWith('/check-report.json') && !isExecutionDocument(file))
          .sort(),
      ]),
    );
  let analysis: { key: string; scope: AcceptanceScope } | undefined;
  /** 与保存动作串行获取一致快照。语法检查在隔离线程中执行，扫描报告变更不会引起重新解析。 */
  async function acceptanceSnapshot() {
    if (!acceptanceChanges.size && !changedSources.size) return;
    input.signal.throwIfAborted();
    const entries = [...synced]
      .filter(
        ([file]) =>
          !file.startsWith('.') &&
          !isExecutionDocument(file) &&
          !file.endsWith('/rule-hits.json') &&
          !file.startsWith('design-reference/'),
      )
      .sort();
    const sourceKey = digestText(JSON.stringify([entries, input.assetUrls?.()]));
    if (analysis?.key !== sourceKey) {
      const files: AcceptanceScopeInput['files'][number][] = [];
      let bytes = 0;
      for (const [file, sha256] of entries) {
        if (/\.(?:[cm]?[jt]sx?|s?css|sass|less)$/i.test(file) && bytes <= 2 * 1024 * 1024) {
          const content = await fs.readFile(
            await resolveWorkspacePath(restored.workspace, file),
            'utf8',
          );
          bytes += Buffer.byteLength(content);
          files.push({ path: file, sha256, content });
        } else files.push({ path: file, sha256 });
      }
      const baseline = input.savedFiles
        ?.filter((f) => !f.path.startsWith('design-reference/'))
        .map(({ path, kind, sha256 }) => ({ path, kind, sha256, content: originals.get(path) }));
      const scope = await analyzeAcceptanceScopeAsync(
        { files, baseline, changed: [...acceptanceChanges] },
        input.signal,
      );
      analysis = { key: sourceKey, scope };
    }
    return {
      key: evidenceKey(),
      sourceKey,
      design: !!fileKey,
      target: input.target,
      scope: analysis.scope,
    };
  }
  const scriptTools = {
    editMany: (...args: Parameters<NonNullable<GenerationTools['editMany']>>) =>
      runScriptAction(() => tools.editMany!(...args)),
    edit: (relative: string, oldText: string, newText: string, expectedSha256: string) =>
      runScriptAction(() => tools.edit!(relative, oldText, newText, expectedSha256)),
    write: (relative: string, content: string) =>
      runScriptAction(() => tools.write(relative, content)),
    remove: (relative: string) => runScriptAction(() => tools.remove(relative)),
    figma: (...[command, args, scope]: Parameters<GenerationTools['figma']>) =>
      runScriptAction(() => tools.figma(command, args, scope)),
    rules: (...[relative, mode, scope]: Parameters<GenerationTools['rules']>) =>
      runScriptAction(() => {
        const run = () => tools.rules(relative, mode, scope);
        return input.ruleRecord
          ? input.ruleRecord.timing.measure(mode === 'merge' ? 'merge' : 'block', run)
          : run();
      }),
    slices: (...[slug, options]: Parameters<GenerationTools['slices']>) =>
      runScriptAction(() => tools.slices(slug, options)),
  };
  /** 设计缓存和图片地址变化时隔离子任务上下文，避免复用过期扫描。 */
  async function subagentContext(role?: string) {
    const entries = [];
    if (role === 'rule_scan') entries.push(['native-rule-scan', nativeRuleScanRevision]);
    for (const relative of [
      'pp-d2c.config.json',
      `.d2c-cache/${fileKey}/nodes/${defaultNode?.replace(':', '_')}.json`,
      `.d2c-cache/${fileKey}/meta.json`,
      ...(role === 'rule_scan' ? [] : [`.d2c-cache/${fileKey}/asset-urls.json`]),
    ]) {
      try {
        entries.push([
          relative,
          sliceHash(await fs.readFile(await resolvePath(restored.workspace, relative))),
        ]);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        entries.push([relative, null]);
      }
    }
    if (role === 'design' || role === 'review')
      entries.push([
        'source',
        JSON.stringify(
          [...synced.entries()]
            .filter(([path]) => !path.startsWith('.'))
            .sort(([a], [b]) => a.localeCompare(b)),
        ),
      ]);
    return sliceHash(JSON.stringify(entries));
  }
  /** 保存工具生成的纯动画数据；不将独立导入计为页面代码或区块规则改动。 */
  async function saveLottieModule(relative: string, content: string) {
    if (Buffer.byteLength(content) > input.textFileBytes)
      throw new SessionError(413, 'LOTTIE_SIZE_LIMIT', '转换后的动画模块超过会话源码大小限制');
    const digest = createHash('sha256').update(content).digest('hex');
    const previous = synced.get(relative);
    if (previous === digest) return { changed: false, replaced: false };
    if (relative === imageRuntimePath && previous !== undefined)
      throw new SessionError(
        409,
        'LOTTIE_HELPER_CONFLICT',
        '动画公共文件与现有源码冲突，已保留原文件',
      );
    const filename = await resolveWorkspacePath(restored.workspace, relative);
    await input.save(relative, content, false);
    await fs.mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
    await fs.writeFile(filename, content, { mode: 0o600 });
    synced.set(relative, digest);
    if (previous !== undefined) mutation++;
    return { changed: true, replaced: previous !== undefined };
  }
  const initialFiles = await list();
  const flatAssembly = { initialPaths: new Set(initialFiles), syncedPaths: new Set<string>() };
  return {
    /** 只核对真实保存的文件；普通问答不会因为会话里有旧产物而被强制生成。 */
    async delivery(required: boolean) {
      return runScriptAction(async () => {
        if (!required && !changedSources.size) return { signature: '', problems: [] };
        const files = [];
        for (const [relative, sha256] of synced) {
          if (relative.startsWith('.') || isExecutionDocument(relative)) continue;
          files.push({
            path: relative,
            sha256,
            ...(/\.[cm]?[jt]sx?$/.test(relative) || (flat && /\.(s?css|less|sass)$/i.test(relative))
              ? {
                  content: await fs.readFile(
                    await resolvePath(restored.workspace, relative),
                    'utf8',
                  ),
                }
              : {}),
          });
        }
        const delivery = inspectGenerationDelivery(files, required, changedSources, flat);
        if (required || changedSources.size)
          input.ruleRecord?.check(
            'DELIVERY-SOURCE',
            delivery.problems.length ? 'failed' : 'passed',
          );
        return delivery;
      });
    },
    /** 显式复查需要保存新结论；普通讨论不覆盖历史产物状态。 */
    hasSourceWrites: () => changedSources.size > 0,
    validationRequested: () => validationAttempted,
    /** 图片字节仅保留在本轮内存中，历史和检查点保存短引用。 */
    async resolveImage(reference: string) {
      input.signal.throwIfAborted();
      await input.assertLease();
      return readImages.get(reference) ?? null;
    },
    tools: {
      figmaTarget: async () => designs.current()?.figmaUrl,
      subagentContext,
      initialFiles,
      outputPlan: generationPlan(executionConfig, initialFiles),
      ...(input.prepareLottie
        ? {
            importLottie: guarded(
              'import_lottie',
              (source: Parameters<NonNullable<GenerationTools['importLottie']>>[0]) =>
                runScriptAction(() =>
                  importWorkspaceAnimation(source, {
                    workspace: restored.workspace,
                    target: input.target,
                    prepare: input.prepareLottie!,
                    write: saveLottieModule,
                    assertLease: input.assertLease,
                    limit: input.uploadBytes,
                  }),
                ),
            ),
          }
        : {}),
      edit: guarded('edit_file', scriptTools.edit),
      editMany: guarded('edit_file', scriptTools.editMany),
      list: guarded('list_files', tools.list),
      read: guarded('read_file', tools.read),
      write: guarded('write_file', scriptTools.write),
      remove: guarded('delete_file', scriptTools.remove),
      figma: guarded('figma', scriptTools.figma, (command) =>
        figmaCommands.find((value) => value === command),
      ),
      onlyWroteBlock: (directory: string) =>
        runScriptAction(async () => writtenBlock === directory),
      acceptanceSnapshot: () => runScriptAction(acceptanceSnapshot),
      localPreviewTarget: () =>
        runScriptAction(async () => {
          input.signal.throwIfAborted();
          if (!input.trackLocalEditEvidence || !ruleWritePaths.size) return;
          const entries = [...synced.keys()].filter((file) =>
            /^(?:src\/)?pages\/[^/]+\/index\.[jt]sx$/i.test(file),
          );
          const changed = [...ruleWritePaths];
          const candidates = entries.filter((entry) => {
            const prefix = path.posix.dirname(entry) + '/';
            return changed.every((file) => file.startsWith(prefix));
          });
          if (
            candidates.length !== 1 ||
            !changed.some((file) => /\.(?:[jt]sx?|s?css|sass)$/i.test(file))
          )
            return;
          const entry = candidates[0];
          return {
            entry,
            design: !!fileKey,
            ...(fileKey && entryAfterBlock(entry) === 'needsMerge' ? { needsPageMerge: true } : {}),
          };
        }),
      localSelfCheckEligible: () =>
        runScriptAction(async () => {
          input.signal.throwIfAborted();
          return (
            input.trackLocalEditEvidence === true &&
            !requiresRules &&
            designs.current()?.figmaUrl === originalDesign &&
            JSON.stringify(input.assetUrls?.() ?? {}) === originalAssetUrls
          );
        }),
      localRuleDirectory: () =>
        runScriptAction(async () => {
          input.signal.throwIfAborted();
          if (!input.trackLocalEditEvidence || designs.current()?.figmaUrl !== originalDesign)
            return undefined;
          const sources = [...ruleWritePaths].filter((file) =>
            /\.(?:[cm]?[jt]sx?|s?css|sass|less)$/i.test(file),
          );
          const directories = sources.map((file) => subagentBlockDirectory(file));
          const directory = directories[0];
          if (!directory || directories.some((value) => value !== directory)) return undefined;
          // 新增素材不扩大源码改动范围；已有共享素材或块外文件被改动时保持完整检查。
          for (const file of ruleWritePaths) {
            if (file.startsWith(directory + '/')) continue;
            const previous = input.savedFiles?.find((saved) => saved.path === file);
            if (previous || !assetFiles.has(file)) return undefined;
          }
          return directory;
        }),
      localCopyEvidence: (entry: string) =>
        runScriptAction(async () => {
          input.signal.throwIfAborted();
          if (
            localEvidence?.entry === entry &&
            localEvidence.mutation === mutation &&
            localEvidence.inputs === ruleInputs() &&
            !input.sliceIssues?.() &&
            !(await input.pendingGuidance?.())
          )
            return { change: { ...localEvidence.change }, historical: localEvidence.historical };
        }),
      localRuleIssue: (entry: string) =>
        runScriptAction(async () => {
          input.signal.throwIfAborted();
          if (entryAfterBlock(entry) === 'needsMerge')
            return '区块检查已通过，页面入口已修改，仍需本修订的整页合并检查。';
          if (
            !report ||
            report.passed ||
            report.path !== path.posix.dirname(entry) ||
            report.mutation !== mutation
          )
            return;
          const checked = passingRuleCheck;
          if (
            checked?.mode === 'block' &&
            checked.mutation === mutation &&
            checked.inputs === ruleInputs() &&
            (checked.path === report.path || checked.path.startsWith(report.path + '/blocks/'))
          )
            return '区块检查已通过，整页合并检查仍未通过。请复核整页失败项。';
          if (report.inputs === ruleInputs()) return '当前修订的整页合并检查未通过。';
        }),
      localRulesPassed: (entry: string, requireMerge = false) =>
        runScriptAction(async () => {
          input.signal.throwIfAborted();
          if (requireMerge)
            return (
              !!report?.complete &&
              report.mutation === mutation &&
              report.inputs === ruleInputs() &&
              report.path === path.posix.dirname(entry)
            );
          const checked = passingRuleCheck;
          if (
            !checked ||
            !ruleWritePaths.size ||
            checked.mutation !== mutation ||
            checked.inputs !== ruleInputs()
          )
            return false;
          const entryDir = path.posix.dirname(entry);
          if (checked.mode === 'block' && !ruleWritePaths.has(entry))
            return writtenBlock === checked.path && entryDir === checked.path.split('/blocks/')[0];
          const merged =
            checked.mode === 'merge'
              ? entryDir === checked.path
              : entryAfterBlock(entry) === 'passed';
          return merged && [...ruleWritePaths].every((file) => file.startsWith(entryDir + '/'));
        }),
      rules: guarded('check_rules', scriptTools.rules),
      scanRules: guarded('check_rules', (relative: string, nodeId?: string) =>
        runScriptAction(() => scanRules(relative, nodeId)),
      ),
      slices: guarded('prepare_slices', scriptTools.slices),
    },
    /**
     * 汇总本轮证据：切图完整或缓存校验通过、最新 merge 通过且其后未变更，源码均在检查目录内。
     * @returns passed/failed/not_checked/stale、源码数量及实际报告路径；未检查不能表示通过。
     */
    async validation() {
      return runScriptAction(async () => {
        const source = (await list()).filter(
          (relative) => /\.(?:jsx|tsx)$/.test(relative) && !relative.startsWith('.'),
        );
        let cacheValid = activeSlices.size > 0 && activeSlices.size === sliceClaims.size;
        for (const [slug, design] of activeSlices)
          cacheValid = !!(await reuseSlices(slug, design)) && cacheValid;
        const imagesValid =
          input.target !== 'rn' || (await checkRnImageCoverage(report?.path)).length === 0;
        const passed =
          !input.sliceIssues?.() &&
          imagesValid &&
          cacheValid &&
          !!report?.passed &&
          report.mutation === mutation &&
          report.inputs === ruleInputs() &&
          source.length > 0 &&
          source.every((relative) => relative.startsWith(report!.path + '/'));
        return {
          status: passed
            ? 'passed'
            : !report
              ? 'not_checked'
              : report.mutation !== mutation || report.inputs !== ruleInputs()
                ? 'stale'
                : 'failed',
          sourceFiles: source.length,
          ...(report ? { reportPath: report.reportPath } : {}),
        };
      });
    },
  };
}
