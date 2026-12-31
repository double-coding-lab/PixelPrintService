import { resourceIssue } from './resourceEvidence';
import type { SliceTarget, SliceAudit, SliceBinding } from './sliceAudit';
import { rulePerformance, visualFeedback } from '../rules/performance';
import { withEditAssertions, type EditMinimum } from './editAcceptance';
import { participates } from './sourcePaths';
import { defaultFontFaces, fontFacesSchema } from '@/config/fontFaces';
import { previewCaptureFingerprint, previewCaptureRevision } from './fingerprint';
import type { FontFace } from '@/config/fontFaces';
import {
  previewInspectionOptionsSchema,
  type PreviewInspectionOptions,
  type PreviewLayoutCheck,
} from './interaction';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { PreviewService } from './service';
import { runPreviewCapture, PreviewCaptureError, type PreviewCaptureResult } from './capture';
import type { AgentImage } from '../run/agent/images';
import { measureToolPhase, recordPreviewTiming } from '../run/toolTiming';

/**
 * 把当前 Run 的源码变化接入共享预览队列；这里只持有取消句柄和截图缓存。
 * 构建状态与源码仍由预览服务和 MySQL 管理，不为预览创建暂存版本。
 */
export function createPreviewInspection(input: {
  fontFaces?: readonly FontFace[];
  registeredImages?: () => readonly string[];
  fontProxyUrl?: string;
  readFontFaces?: () => readonly FontFace[] | undefined;
  service: PreviewService;
  userId: string;
  sessionId: string;
  signal: AbortSignal;
  assertLease: () => Promise<void>;
  capture?: typeof runPreviewCapture;
  timing?: ReturnType<typeof rulePerformance>;
  editScope?: (entry: string) => string | undefined;
  layoutChecks?: (
    focus?: string,
  ) => Promise<PreviewLayoutCheck[] | { checks: PreviewLayoutCheck[]; targets: SliceTarget[] }>;
  onVisual?: (
    capture: PreviewCaptureResult,
    focus?: string,
  ) => Promise<import('../rules/visual').VisualEvent[]>;
  onEvidence?: (capture: PreviewCaptureResult, revision: number) => Promise<void>;
  onLayout?: (
    layout: NonNullable<PreviewCaptureResult['layout']>,
    checks: PreviewLayoutCheck[],
  ) => void;
  requireWholePage?: boolean;
  minimum?: (entry: string) => EditMinimum | undefined;
  editRegion?: (
    entry: string,
    id?: string,
  ) => Promise<import('./editRegion').EditRegion | undefined>;
  saveCapture?: (value: {
    previewId: string;
    fileRevision: number;
    entryPath: string;
    capture: PreviewCaptureResult;
    inspectionKey?: string;
  }) => Promise<{ imageRef: string; image: AgentImage }>;
}) {
  const timing = input.timing ?? rulePerformance();
  const filterFeedback = visualFeedback();
  let dirty = false;
  let changeCount = 0;
  let evidenceKey: string | undefined;
  let inspectionSequence = 0;
  let lastPass:
    | { entry: string; page: boolean; interaction: boolean; generation: number; revision: number }
    | undefined;
  let issue: { entry: string; reason: string } | undefined;
  let failedInspectionEntry: string | undefined;
  const sliceProblems = new Map<string, string>();
  const recoveredLines = new Map<string, string>();
  function recordSlices(audit: SliceAudit | undefined, targets: SliceTarget[], entry: string) {
    if (!audit) return;
    if (audit.failures || audit.unverified || audit.truncated) lastPass = undefined;
    for (const t of targets.slice(0, 96)) {
      sliceProblems.delete(entry + '#' + t.id);
      if (audit.recoveredLines?.includes(t.id)) recoveredLines.set(t.id, t.path);
      else recoveredLines.delete(t.id);
    }
    for (const issue of audit.issues) {
      if (!['transparent', 'covered', 'wrong', 'text', 'broken'].includes(issue.reason)) continue;
      if (sliceProblems.size < 32)
        sliceProblems.set(
          entry + '#' + issue.id,
          entry +
            ' 节点 ' +
            issue.id +
            '：' +
            audit.hints[issue.reason] +
            (issue.blocker ? ' 遮挡节点 ' + issue.blocker : ''),
        );
    }
  }
  const layoutProblems = new Map<string, string>();
  let wholePagePending = false;
  let selectedEntry: string | undefined;
  let scheduled: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<unknown> | undefined;
  const images = new Map<string, AgentImage>();
  // Saved attachments can outlive the run; completed inspections are local to this instance.
  const checked = new Map<string, string>();
  const reportedBuildFailures = new Set<string>();

  /** Partial/action captures clear only the axes actually measured; unrelated failures survive. */
  function recordLayout(
    layout: PreviewCaptureResult['layout'],
    checks: PreviewLayoutCheck[],
    entry: string,
  ) {
    if (!layout) return;
    const blocked = new Set(
      layout.issues
        .filter((issue) => !/(?:mismatch|overflow)$/.test(issue.code))
        .map((issue) => issue.selector),
    );
    for (const check of checks) {
      if (blocked.has(check.selector) || (check.container && blocked.has(check.container)))
        continue;
      for (const [property, code] of [
        ['color', 'color_mismatch'],
        ['width', 'width_mismatch'],
        ['height', 'height_mismatch'],
        ['centerX', 'center_x_mismatch'],
        ['centerY', 'center_y_mismatch'],
        ['overflow', 'overflow'],
      ] as const) {
        if (
          check[property] !== undefined &&
          check[property] !== false &&
          !layout.truncated &&
          (property !== 'color' ||
            layout.colors?.some(
              (value) =>
                value.selector === check.selector &&
                value.expected === check.color?.toLowerCase() &&
                value.matched &&
                value.actual === value.expected,
            ))
        )
          layoutProblems.delete(`${entry}:${check.selector}:${code}`);
      }
    }
    for (const issue of layout.issues) {
      if (!/(?:mismatch|overflow)$/.test(issue.code)) continue;
      const key = `${entry}:${issue.selector}:${issue.code}`;
      if (layoutProblems.size < 40 || layoutProblems.has(key))
        layoutProblems.set(
          key,
          `实际布局未通过：${entry} ${issue.selector} ${issue.code}，预期 ${issue.expected}，实际 ${issue.actual}${issue.code === 'color_mismatch' ? '' : ' CSS px'}；定点修复后复验，不重扫设计稿。`,
        );
    }
  }

  function failureMessage(row: {
    error: { code: string; message?: string; file?: string; module?: string } | null;
    recoveryAvailable?: boolean;
  }) {
    if (row.recoveryAvailable)
      return '可在当前入口、原样源码上复验一次，直接用 inspect_preview 可同时获取成功后的截图。请勿改注释换哈希或切换入口试探。';
    if (row.error?.code === 'BUILD_FAILED' && !row.error.file && !row.error.module)
      return '缺少源码错误定位。停止重复构建，如实报告诊断；请勿试改注释、样式或入口。';
    return row.error?.message ?? '请补齐缺失依赖后检查当前页面。';
  }

  /** 等待真实队列构建，保留取消和租约检查，不调用宿主编译或对象上传。 */
  async function ready(entryPath?: string) {
    const generation = changeCount;
    await input.assertLease();
    input.signal.throwIfAborted();
    if (entryPath) selectedEntry = entryPath;
    const state = await input.service.createSession(
      input.userId,
      input.sessionId,
      selectedEntry,
      'recover',
    );
    if (generation === changeCount && scheduled) {
      clearTimeout(scheduled);
      scheduled = undefined;
    }
    const current = state.current;
    if (!current) return { ok: false as const, status: 'waiting_entry', entries: state.entries };
    let end = Date.now() + 125_000;
    const waited = current.status === 'queued' || current.status === 'building';
    let buildSource = state.localRebuild
      ? 'local_rebuild'
      : waited
        ? 'waited_for_build'
        : current.status === 'ready'
          ? 'cache_hit'
          : 'existing_result';
    let row = current;
    let recoveryRequested = !!state.localRebuild;
    while (row.status === 'queued' || row.status === 'building') {
      if (!recoveryRequested && 'localRebuildRequired' in row && row.localRebuildRequired) {
        input.signal.throwIfAborted();
        await input.assertLease();
        recoveryRequested = true;
        const recovery = await input.service.recoverLocal(input.userId, current.previewId);
        row = recovery.current;
        if (recovery.localRebuild) {
          buildSource = 'local_rebuild';
          end = Date.now() + 125_000;
        }
        if (row.status !== 'queued' && row.status !== 'building') break;
      }
      if (Date.now() >= end)
        return {
          ok: false as const,
          status: 'building',
          previewId: row.previewId,
          entryPath: row.entryPath,
          buildSource,
        };
      input.signal.throwIfAborted();
      await input.assertLease();
      await delay(1000, undefined, { signal: input.signal });
      row = await input.service.get(input.userId, current.previewId);
    }
    if (row.status === 'ready') {
      if (failedInspectionEntry === row.entryPath) {
        dirty = true;
        wholePagePending = input.requireWholePage === true;
        failedInspectionEntry = undefined;
      }
      return {
        ok: true as const,
        preview: row,
        buildSource,
      };
    }
    return {
      ok: false as const,
      status: row.status,
      buildSource,
      previewId: row.previewId,
      entryPath: row.entryPath,
      fileRevision: row.validatedFileRevision,
      diagnostic: row.error,
      ...('retryAt' in row ? { retryAt: row.retryAt } : {}),
      ...('waitingForFile' in row ? { waitingForFile: row.waitingForFile } : {}),
      message:
        'retryAt' in row && !row.recoveryAvailable ? row.error?.message : failureMessage(row),
    };
  }

  return {
    /** 文件提交后合并唤醒；客户端关闭也不影响当前 Run 的后台预览。 */
    changed(file?: { path: string; kind: 'source' | 'asset' | 'internal' | 'attachment' }) {
      if (file && !participates(file)) return;
      changeCount++;
      issue = undefined;
      dirty = true;
      layoutProblems.clear();
      sliceProblems.clear();
      recoveredLines.clear();
      wholePagePending = input.requireWholePage === true;
      if (scheduled) clearTimeout(scheduled);
      scheduled = setTimeout(() => {
        scheduled = undefined;
        pending = input.service
          .createSession(input.userId, input.sessionId, selectedEntry)
          .catch(() => undefined)
          .finally(() => {
            pending = undefined;
          });
      }, 800);
      scheduled.unref();
    },
    /** An empty PNG cannot pass just because the caller skipped capture. */
    hasSliceIssues(bindings?: Map<string, SliceBinding[]>) {
      if (sliceProblems.size) return true;
      for (const entries of bindings?.values() ?? [])
        if (entries.some((e) => e.alpha === 'empty' && recoveredLines.get(e.id) !== e.path))
          return true;
      return false;
    },
    /** Only current-source failures enter the existing bounded delivery repair loop. */
    problems() {
      return dirty ? [] : [...sliceProblems.values(), ...layoutProblems.values()].slice(0, 8);
    },
    tools: {
      /** 复用自动预览的真实失败结果；不轮询、不新增构建，也不使用旧修订猜测当前错误。 */
      async feedback() {
        if (!dirty) return;
        await input.assertLease();
        input.signal.throwIfAborted();
        const state = await input.service.existingSession(
          input.userId,
          input.sessionId,
          selectedEntry,
        );
        const current = state.current;
        if (!current || current.status !== 'failed' || !current.error) return;
        const key = JSON.stringify([
          current.previewId,
          current.validatedFileRevision,
          current.error,
        ]);
        if (reportedBuildFailures.has(key)) return;
        reportedBuildFailures.add(key);
        if (reportedBuildFailures.size > 64)
          reportedBuildFailures.delete(reportedBuildFailures.values().next().value!);
        return JSON.stringify({
          type: 'preview_feedback',
          previewId: current.previewId,
          entryPath: current.entryPath,
          fileRevision: current.validatedFileRevision,
          diagnostic: current.error,
          buildSource: 'existing_result',
          message: failureMessage(current),
        });
      },
      /** 自动收尾仅检查本轮实际修改过的文件；普通聊天不重复截图。 */
      async needsInspection() {
        return dirty || wholePagePending;
      },
      inspectionIssue(entry: string) {
        return issue?.entry === entry ? issue.reason : undefined;
      },
      minimum(entry: string) {
        return input.minimum?.(entry);
      },
      latestPassingCapture() {
        return !dirty &&
          !wholePagePending &&
          !layoutProblems.size &&
          !sliceProblems.size &&
          lastPass?.generation === changeCount
          ? lastPass
          : undefined;
      },
      /** 返回真实构建状态与安全诊断，失败供模型调整，不误报为存储失败。 */
      async build(entryPath?: string) {
        return JSON.stringify(await ready(entryPath));
      },
      /** 同一不可变预览只截图一次；生产接线持久保存聊天附件，模型历史只保存短引用。 */
      async inspect(
        entryPath?: string,
        options: PreviewInspectionOptions = {},
        control: { force?: boolean } = {},
      ) {
        const sequence = ++inspectionSequence;
        const priorPass = lastPass;
        const priorKey = evidenceKey;
        lastPass = undefined;
        evidenceKey = undefined;
        issue = undefined;
        let explicit = previewInspectionOptionsSchema.parse(options);
        // An explicit page check must not reuse a previous focused viewport.
        if (explicit.fullPage) delete explicit.focusSelector;
        const generation = changeCount;
        let actionsRequested = !!(explicit.actions?.length || explicit.focusSelector);
        const readOnly =
          !explicit.actions?.some((action) => action.type !== 'expect') && !explicit.focusSelector;
        recordPreviewTiming(actionsRequested);
        const result = await measureToolPhase('buildWaitMs', () => ready(entryPath));
        if (generation === changeCount) {
          dirty = false;
          if (readOnly) wholePagePending = false;
        }
        if (!result.ok) {
          if ('entryPath' in result) failedInspectionEntry = result.entryPath;
          return JSON.stringify(result);
        }
        const preview = result.preview;
        const minimum =
          generation && generation === changeCount ? input.minimum?.(preview.entryPath) : undefined;
        const augmented = withEditAssertions(explicit, minimum);
        const covered = !minimum || augmented !== explicit;
        explicit = previewInspectionOptionsSchema.parse(augmented);
        actionsRequested = !!(explicit.actions?.length || explicit.focusSelector);
        recordPreviewTiming(actionsRequested);
        const fileRevision = preview.validatedFileRevision ?? preview.fileRevision;
        if (fileRevision === null) throw new Error('会话预览缺少源码修订');
        const fontFaces = fontFacesSchema.parse(
          input.readFontFaces?.() ?? input.fontFaces ?? defaultFontFaces,
        );
        const local = generation && !input.requireWholePage && !explicit.fullPage && readOnly;
        const scopedId = local ? input.editScope?.(preview.entryPath) : undefined;
        const region =
          local && (!input.editScope || scopedId)
            ? await input.editRegion?.(preview.entryPath, scopedId)
            : undefined;
        const focus = region?.nodeId ?? scopedId;
        const measured = readOnly
          ? input.layoutChecks
            ? await timing.measure('baseline', () => input.layoutChecks!(focus))
            : []
          : [];
        const baseline = Array.isArray(measured) ? measured : measured.checks;
        const targets = Array.isArray(measured) ? [] : measured.targets;
        const inspection = previewInspectionOptionsSchema.parse({
          ...explicit,
          ...(explicit.layoutChecks?.length || baseline.length
            ? {
                layoutChecks: [
                  ...(explicit.layoutChecks ?? []).map((value) => {
                    const original = baseline.find((check) => check.selector === value.selector);
                    return original ? { ...original, ...value } : value;
                  }),
                  ...baseline.filter(
                    (check) =>
                      !explicit.layoutChecks?.some((value) => value.selector === check.selector),
                  ),
                ].slice(0, 32),
              }
            : {}),
        });
        if (!inspection.actions?.length) delete inspection.actions;
        if (!inspection.layoutChecks?.length) delete inspection.layoutChecks;
        // 显式传入默认窗口和省略窗口应命中同一次采样。
        if (inspection.animation) inspection.animation.atMs ??= 650;
        const revision = await previewCaptureRevision();
        let artifactKey: string | undefined;
        async function readInputs(mode: 'files' | 'manifest') {
          const bundle = await input.service.captureInputs(input.userId, preview.previewId, mode);
          await input.assertLease();
          input.signal.throwIfAborted();
          const fingerprintInput = {
            records: bundle.records,
            target: bundle.target,
            width: 375,
            fontFaces,
            inspection,
            revision: targets.length
              ? JSON.stringify([
                  revision,
                  focus,
                  region?.digest,
                  region?.box,
                  region?.designWidth,
                  region?.designHeight,
                  targets.slice(0, 96),
                  targets.length,
                ])
              : region
                ? JSON.stringify([
                    revision,
                    region.nodeId,
                    region.digest,
                    region.box,
                    region.designWidth,
                    region.designHeight,
                  ])
                : focus
                  ? JSON.stringify([revision, focus])
                  : revision,
          };
          // 只关联相同预览产物上的互补证据，不用动作截图代替默认态截图。
          // 从实际采集的文件重新算键，避免清单探测与文件读取之间发生重建。
          artifactKey =
            preview.previewId +
            ':' +
            previewCaptureFingerprint({
              ...fingerprintInput,
              inspection: {},
              revision,
            });
          const inspectionKey = previewCaptureFingerprint(fingerprintInput);
          // 动画采样本身已生成截图，只能单向复用到同范围、同操作的普通截图。
          const stillKey =
            mode === 'files' &&
            inspection.animation &&
            !inspection.actions?.length &&
            !inspection.focusSelector
              ? previewCaptureFingerprint({
                  ...fingerprintInput,
                  inspection: { ...inspection, animation: undefined },
                })
              : undefined;
          return {
            bundle,
            inspectionKey,
            captureKey: `${preview.previewId}:${inspectionKey}`,
            stillCaptureKey: stillKey && `${preview.previewId}:${stillKey}`,
          };
        }
        function recordPassingCapture(value: {
          truncated?: boolean;
          coverage?: PreviewCaptureResult['coverage'];
          interaction?: PreviewCaptureResult['interaction'];
          sliceAudit?: PreviewCaptureResult['sliceAudit'];
          layout?: PreviewCaptureResult['layout'];
          animation?: PreviewCaptureResult['animation'];
          errors: PreviewCaptureResult['errors'];
          missingAssets: string[];
        }) {
          if (
            sequence !== inspectionSequence ||
            !generation ||
            !covered ||
            (minimum?.motion && value.animation?.status !== 'changed') ||
            (minimum?.fullPage && value.coverage?.mode !== 'page') ||
            (targets.length && !value.sliceAudit) ||
            (inspection.actions?.length &&
              (value.interaction?.steps.length !== inspection.actions.length ||
                value.interaction.steps.some(
                  (step, i) => !step.passed || step.type !== inspection.actions?.[i].type,
                ))) ||
            (minimum &&
              inspection.layoutChecks?.length &&
              value.layout?.checked !== inspection.layoutChecks.length) ||
            generation !== changeCount ||
            ((inspection.animation || value.animation) && value.animation?.status !== 'changed') ||
            value.errors.length ||
            value.sliceAudit?.failures ||
            value.sliceAudit?.unverified ||
            value.sliceAudit?.truncated ||
            value.missingAssets.length ||
            !value.coverage ||
            value.coverage.reason ||
            value.coverage.nestedScroll ||
            value.truncated ||
            (explicit.focusSelector && value.interaction?.focus?.passed !== true) ||
            (inspection.actions?.length && value.interaction?.passed !== true) ||
            (inspection.layoutChecks?.length &&
              (!value.layout || value.layout.truncated || value.layout.issues.length))
          )
            return;
          const retainInteraction =
            priorPass?.interaction === true &&
            priorPass.entry === preview.entryPath &&
            priorPass.generation === generation &&
            priorPass.revision === fileRevision &&
            !!artifactKey &&
            priorKey === artifactKey &&
            !inspection.actions?.some((step) => step.type !== 'expect') &&
            value.interaction?.passed !== false &&
            !value.layout?.issues?.length &&
            !value.layout?.truncated;
          evidenceKey = artifactKey;
          lastPass = {
            revision: fileRevision!,
            generation,
            entry: preview.entryPath,
            page: value.coverage.mode === 'page',
            interaction:
              retainInteraction ||
              (value.interaction?.passed === true &&
                value.interaction.steps.some(
                  (step) =>
                    step.type === 'click' || step.type === 'swipe' || step.type === 'scroll',
                ) &&
                value.interaction.steps.some((step) => step.type === 'expect')),
          };
        }
        if (checked.size && !control.force) {
          const { captureKey } = await readInputs('manifest');
          const cached = checked.get(captureKey);
          if (cached) {
            const value = JSON.parse(cached);
            if (
              (changeCount === 0 || value.fileRevision === fileRevision) &&
              (!value.imageRef?.startsWith('preview://') || images.has(value.imageRef))
            ) {
              recordPreviewTiming(actionsRequested, 'reused');
              recordLayout(value.layout, inspection.layoutChecks ?? [], preview.entryPath);
              if (generation === changeCount)
                recordSlices(value.sliceAudit, targets, preview.entryPath);
              if (value.ok) recordPassingCapture(value);
              if (value.visualWarnings?.length) {
                timing.costs.limited += value.visualWarnings.length;
                delete value.visualWarnings;
                value.visualNotice =
                  '同一修订已提供视觉提示。复用上次结果，不要为相同偏差反复修改。';
                return JSON.stringify(value);
              }
              return cached;
            }
            checked.delete(captureKey);
          }
        }
        // A rebuild between the probe and read must publish under the bytes actually captured.
        const {
          bundle: files,
          inspectionKey,
          captureKey,
          stillCaptureKey,
        } = await readInputs('files');
        // Explicit reinspection also gets a fresh publication identity, preserving historic attachments.
        const requestedKey = control.force
          ? createHash('sha256')
              .update(JSON.stringify([inspectionKey, randomUUID()]))
              .digest('hex')
          : fileRevision === preview.fileRevision
            ? inspectionKey
            : createHash('sha256')
                .update(JSON.stringify([inspectionKey, fileRevision]))
                .digest('hex');
        try {
          const capture = await measureToolPhase('captureMs', () =>
            (input.capture ?? runPreviewCapture)({
              files: files.files,
              registeredImages: input.registeredImages?.(),
              ...(targets.length ? { sliceTargets: targets } : {}),
              fontProxyUrl: input.fontProxyUrl,
              fontFaces,
              target: files.target,
              signal: input.signal,
              width: 375,
              inspection,
              ...(region ? { region } : {}),
              ...(focus ? { visualNodeId: focus } : {}),
            }),
          );
          recordPreviewTiming(actionsRequested, capture.timing);
          await input.assertLease();
          input.signal.throwIfAborted();
          const unavailable = resourceIssue(capture);
          const incomplete = !!unavailable;
          // 失败动作保留诊断附件，重试时重新操作浏览器，成功的独立动作组仍可复用。
          const motionUnconfirmed =
            !!inspection.animation && capture.animation?.status !== 'changed';
          const actionsIncomplete =
            !!inspection.actions?.length &&
            (!capture.interaction?.passed ||
              capture.interaction.steps.length !== inspection.actions.length ||
              capture.interaction.steps.some(
                (step, i) => !step.passed || step.type !== inspection.actions?.[i].type,
              ));
          const retryable =
            incomplete ||
            motionUnconfirmed ||
            actionsIncomplete ||
            capture.interaction?.focus?.passed === false;
          const publicationKey = retryable
            ? createHash('sha256').update(requestedKey).update(capture.image).digest('hex')
            : requestedKey;
          if (retryable && generation === changeCount) {
            checked.delete(captureKey);
            lastPass = undefined;
          }
          const id = createHash('sha256')
            .update(`${input.sessionId}:${preview.previewId}:${publicationKey}:375`)
            .digest('hex');
          const saved = await input.saveCapture?.({
            previewId: preview.previewId,
            fileRevision,
            entryPath: preview.entryPath,
            capture,
            inspectionKey: publicationKey,
          });
          const imageRef = saved?.imageRef ?? `preview://${id}`;
          images.set(imageRef, saved?.image ?? { mimeType: capture.mimeType, data: capture.image });
          /** 最近四张已够一次视觉请求，避免长任务在进程内积累全部截图。 */
          while (images.size > 4) images.delete(images.keys().next().value!);
          if (!incomplete && capture.layout)
            input.onLayout?.(capture.layout, inspection.layoutChecks ?? []);
          if (capture.layout?.checked) timing.sample('layout', capture.layout.durationMs);
          const probe = capture.visual;
          if (probe?.probeMs !== undefined) timing.sample('probe', probe.probeMs);
          if (probe?.narrowMs !== undefined) timing.sample('narrow', probe.narrowMs);
          const events =
            generation === changeCount && !incomplete && input.onVisual && readOnly
              ? await timing
                  .measure('visual', () => input.onVisual!(capture, focus))
                  .catch(() => [])
              : [];
          const { warnings: visualWarnings, limited } = filterFeedback(
            preview.entryPath,
            fileRevision,
            events,
          );
          timing.costs.limited += limited;
          if (!incomplete) {
            if (generation === changeCount)
              await input.onEvidence?.(capture, fileRevision).catch(() => undefined);
            recordLayout(capture.layout, inspection.layoutChecks ?? [], preview.entryPath);
            if (generation === changeCount)
              recordSlices(capture.sliceAudit, targets, preview.entryPath);
            if (!retryable) recordPassingCapture(capture);
          }
          if (generation === changeCount) {
            const reason = incomplete
              ? unavailable + '视觉效果待确认。'
              : capture.interaction?.passed === false
                ? '预览操作或文字断言失败。'
                : capture.layout?.issues.length
                  ? '布局或溢出检查失败。'
                  : capture.sliceAudit?.failures
                    ? '切图可见性检查失败。'
                    : capture.sliceAudit?.unverified || capture.sliceAudit?.truncated
                      ? '部分切图未核验。'
                      : motionUnconfirmed || (minimum?.motion && !inspection.animation)
                        ? '动画采样未确认播放。'
                        : capture.errors.length
                          ? '预览存在运行错误。'
                          : undefined;
            if (reason) issue = { entry: preview.entryPath, reason };
          }
          const output = JSON.stringify({
            ok: true,
            previewId: preview.previewId,
            fileRevision,
            entryPath: preview.entryPath,
            imageRef,
            width: capture.width,
            height: capture.height,
            viewport: { width: 375, unit: 'css_px' },
            ...(capture.truncated ? { truncated: true } : {}),
            ...(capture.interaction ? { interaction: capture.interaction } : {}),
            ...(capture.coverage ? { coverage: capture.coverage } : {}),
            ...(capture.sliceAudit ? { sliceAudit: capture.sliceAudit } : {}),
            ...(capture.animation ? { animation: capture.animation } : {}),
            ...(capture.layout ? { layout: capture.layout } : {}),
            ...(visualWarnings.length ? { visualWarnings } : {}),
            ...(limited
              ? {
                  visualNotice:
                    '相同视觉偏差未改善，已停止重复提示。保留未解决项，不要继续为这些偏差改写或截图。',
                }
              : {}),
            errors: capture.errors,
            missingAssets: capture.missingAssets,
            ...(minimum
              ? {
                  minimumChecks: {
                    covered,
                    labels: minimum.labels.length,
                    animationRequired: minimum.motion,
                    fullPage: minimum.fullPage,
                  },
                }
              : {}),
            message: incomplete
              ? unavailable + '无法验收视觉效果。请核对失败资源，勿自动重切或重复相同操作。'
              : !covered
                ? '本次计划未覆盖修改后的默认状态，请省略 focusSelector 和 actions，平台会自动检查。'
                : minimum?.motion && !inspection.animation
                  ? '动画改动需传 animation.selector 采样实际播放。静态截图不能证明播放。'
                  : motionUnconfirmed
                    ? capture.animation?.status === 'unchanged'
                      ? '采样期间画面未变化。检查播放时机、遮挡或加载状态，有依据时调整采样窗口。无需补拍普通截图。'
                      : '已保留截图，未取得动画采样。请确认预览环境支持采样且选择器对应一个可见的 SVG 或 Canvas。无需补拍普通截图。'
                    : capture.sliceAudit?.failures
                      ? '切图视觉验收未通过。按 sliceAudit 的节点与原因定点修复并复验；资源已加载时不要重复下载或重切。'
                      : capture.sliceAudit?.unverified || capture.sliceAudit?.truncated
                        ? '部分切图未核验。检查条件渲染、节点归属或局部截图；不要把缺少证据当作资源丢失。'
                        : capture.coverage?.comparison
                          ? '局部高清对比图，左侧设计稿，右侧当前运行效果。两侧等比例，留有周边上下文。coverage.comparison 给出设计及运行尺寸和实际子项间距（CSS px）。只验收此区域，仍须检查交互和诊断。'
                          : '已取得当前修订的运行截图及请求的动作断言结果。仅有截图不能证明点击或滑动通过；coverage标明截取范围，未覆盖区域不能当作已验收。按本次需求检查，已通过后停止重复自检。',
          });
          // 未证实播放的截图也能复用作诊断。更换选择器、采样窗口或显式强制检查才重新采样。
          if (stillCaptureKey && generation === changeCount) {
            if (incomplete) checked.delete(stillCaptureKey);
            else {
              checked.set(stillCaptureKey, output);
              checked.set(captureKey, output);
            }
          } else if (!retryable && generation === changeCount) checked.set(captureKey, output);
          while (checked.size > 32) checked.delete(checked.keys().next().value!);
          return output;
        } catch (error) {
          input.signal.throwIfAborted();
          await input.assertLease();
          if (!(error instanceof PreviewCaptureError)) throw error;
          const output = JSON.stringify({
            ok: false,
            status: 'capture_unavailable',
            previewId: preview.previewId,
            reason: error.reason,
            message:
              '页面已编译，但本地浏览器截图不可用。请如实报告，不能声称完成视觉检查；不要为环境问题修改页面源码。',
          });
          if (generation === changeCount) checked.set(captureKey, output);
          while (checked.size > 32) checked.delete(checked.keys().next().value!);
          return output;
        }
      },
    },
    /** 仅识别本 Run 创建的截图，无法借用引用读取其他会话文件。 */
    async resolveImage(ref: string) {
      return images.get(ref) ?? null;
    },
    /** 收尾提交最后一次预览更新后释放截图，不停止共享预览 Worker。 */
    async close() {
      if (scheduled) {
        clearTimeout(scheduled);
        scheduled = undefined;
        await input.service
          .createSession(input.userId, input.sessionId, selectedEntry)
          .catch(() => {});
      }
      await pending;
      checked.clear();
      images.clear();
    },
  };
}
