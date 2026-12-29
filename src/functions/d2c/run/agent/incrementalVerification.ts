import { editFileSchema, fileSha256Schema } from '../editFile';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { createMiddleware } from 'langchain';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { lottieImportReceipt } from './lottieReceipt';
import { confirmedWrite } from './context';
import { previewInspectionOptionsSchema } from '../../preview/interaction';
import { readToolFeedback } from '../toolFeedback';
import { localInteractionChange } from './followupScope';

/** 已有页面的交互调整采用定点动作验收；明确整页重做和普通讨论沿用各自入口。 */
export function interactionChange(text: string, hasSourceFiles: boolean) {
  return localInteractionChange(text, hasSourceFiles);
}

const inspectionArgs = previewInspectionOptionsSchema.extend({
  entryPath: z.string().max(512).nullish(),
});

export function isInteractionSourceWrite(call: { name: string; args: Record<string, unknown> }) {
  return (
    ['write_file', 'edit_file', 'delete_file'].includes(call.name) &&
    typeof call.args.path === 'string' &&
    /\.(?:[jt]sx?|s?css|sass)$/.test(call.args.path)
  );
}

/** 普通溢出滚动只验横向位移，复合手势继续使用完整交互规则。 */
export function plainHorizontalScroll(text: string) {
  return (
    /(?:左右|横向|水平)(?:滑动|滚动)|(?:滑动|滚动).{0,5}(?:左右|横向|水平)/u.test(text) &&
    !/循环|无限|轮播|回环|选中|切换|吸附|分页|居中|点击|拖动|拖拽|联动|弹窗|表单|纵向|上下|click|tap|loop|drag|infinite/iu.test(
      text,
    )
  );
}

export const horizontalScrollPrompt =
  '普通横向滚动只需一次 inspect_preview：对同一实际滚动容器依次 expect scrollLeft 初值、横向 touch swipe、expect scrollLeft 变化。不要用脚本设置初始偏移代替手势。未产生位移时针对原因修正一次，仍失败就说明缺口。';

/** 每次滑动前后需要有同一容器的数值观测，静态初值、其他元素的变化均不算位移。 */
function horizontalEvidence(actions: unknown[], steps?: unknown[]) {
  const offsets = new Map<string, number>();
  let target: string | undefined;
  let moved = false;
  for (const [index, item] of actions.entries()) {
    const action = item as Record<string, unknown> | null;
    if (!action || typeof action.selector !== 'string') return false;
    const step = steps?.[index] as { type?: string; observed?: unknown } | undefined;
    if (steps && step?.type !== action.type) return false;
    if (action.type === 'swipe') {
      if (
        target ||
        !offsets.has(action.selector) ||
        !(Math.abs(Number(action.deltaX)) > Math.abs(Number(action.deltaY)))
      )
        return false;
      target = action.selector;
    } else if (action.type === 'expect') {
      if (action.state !== 'scrollLeft') continue;
      const value = steps ? step?.observed : index;
      if (typeof value !== 'number' || !Number.isFinite(value)) return false;
      if (target === action.selector) {
        if (offsets.get(target) === value) return false;
        moved = true;
        target = undefined;
      }
      offsets.set(action.selector, value);
    } else return false;
  }
  return moved && !target;
}

export const interactionVerificationPrompt =
  '平台交互验收：按本次要求先用expect记录初始状态，再执行真实操作并断言同一对象发生预期变化。弹窗/面板打开关闭用hidden和visible，表单用value或checked，页签用text或attribute；若切换前后子元素不同，请对同一选中标记检查visible→hidden或hidden→visible，或比较稳定父元素的属性与文本。每次点击后都检查变化，不要用body可见或改默认值代替操作证据。点击居中用centered。拖动途中切换用同一swipe的during两处断言；循环覆盖双向及重复回环。本次单独调用inspect_preview验收最新修订。';

const visualSnapshot = z.object({
  entryPath: z.string().max(512),
  focusSelector: z.string().max(256).optional(),
  fileRevision: z.number().int().nonnegative(),
  imageRef: z.string().regex(/^(?:attachment|preview):\/\/[a-f0-9]{64}$/),
});

const deferredEdit = z.object({
  id: z.string().min(1),
  name: z.literal('edit_file'),
  args: editFileSchema.safeExtend({ expectedSha256: fileSha256Schema }),
});

/** 删除采用平台的精确回执，其余源码修改沿成功保存合同判断。 */
function confirmedSourceChange(
  call: { name: string; args: Record<string, unknown> },
  result: ToolMessage,
) {
  if (call.name === 'import_lottie') return !!lottieImportReceipt(call.name, result)?.invalidates;
  return (
    isInteractionSourceWrite(call) &&
    (call.name === 'delete_file'
      ? result.status !== 'error' &&
        (!result.name || result.name === call.name) &&
        result.text === `已删除：${String(call.args.path)}`
      : confirmedWrite(result, call.name, call.args.path))
  );
}

/** 成功读取的新资料或新源码版本表示进展；重复回执和参数错误不刷新进展。 */
function progressKeys(
  call: { name: string; args: Record<string, unknown> },
  result: ToolMessage,
  state: Verification,
): string[] {
  if (
    result.status === 'error' ||
    (result.name && result.name !== call.name) ||
    readToolFeedback(result.content)
  )
    return [];
  const key = (...parts: unknown[]) =>
    createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  const { path, resource } = call.args;
  if (call.name === 'read_file') {
    // 首次验收前分页探索仍算进展；失败后只认实际入口的版本，同版本的不同页共用键。
    if (state.inspections && (!state.inspectedEntry || state.inspectedEntry !== path || resource))
      return [];
    const keys = state.inspections ? [] : [key(call.name, path, resource, result.text)];
    try {
      const file = JSON.parse(result.text);
      if (
        !resource &&
        typeof file?.content === 'string' &&
        file.content.length &&
        (file.path === undefined || file.path === path) &&
        typeof file.sha256 === 'string' &&
        /^[a-f0-9]{64}$/.test(file.sha256)
      )
        keys.push(key(path, file.sha256));
    } catch {
      // 初次探索也可能读取非 JSON 资料。
    }
    return keys;
  }
  if (call.name === 'import_lottie') {
    const receipt = lottieImportReceipt(call.name, result);
    return receipt?.invalidates ? [key(receipt.path, receipt.archiveUrl)] : [];
  }
  if (!confirmedSourceChange(call, result)) return [];
  if (call.name === 'delete_file') return [key(path, 'deleted')];
  let version: unknown;
  try {
    version = JSON.parse(result.text).sha256;
  } catch {
    // 整文件保存的可信回执没有摘要时，原始写入内容提供版本身份。
  }
  if (typeof version !== 'string') {
    if (call.name !== 'write_file' || typeof call.args.content !== 'string') return [];
    version = createHash('sha256').update(call.args.content).digest('hex');
  }
  return [key(path, version)];
}

const checkpointSchema = z.object({
  admissionId: z.string().optional(),
  guidance: z.array(z.string()).default([]),
  text: z.string(),
  enabled: z.boolean(),
  seen: z.array(z.string()).default([]),
  inspections: z.number().int().nonnegative().default(0),
  repeatedFailures: z.number().int().nonnegative().optional(),
  inspectedEntry: z.string().max(512).optional(),
  bestMatchedAssertions: z.number().int().nonnegative().default(0),
  reminders: z.number().int().nonnegative().default(0),
  sinceInspection: z.number().int().nonnegative().default(0),
  progress: z.array(z.string()).default([]),
  passed: z.boolean().default(false),
  supplemented: z.boolean().default(false),
  verificationOnly: z.boolean().default(false),
  pendingInspection: inspectionArgs.optional(),
  pendingEdits: z.array(deferredEdit).max(32).optional(),
  pendingEditInspection: inspectionArgs.optional(),
  sourceChanged: z.boolean().default(false),
  baselineAttempted: z.boolean().default(false),
  visualBaseline: visualSnapshot.optional(),
  visualCandidate: visualSnapshot.optional(),
  actionRevision: z.number().int().nonnegative().optional(),
  visualConclusion: z.string().max(300).optional(),
  visualRepairAttempted: z.boolean().default(false),
  stopped: z.boolean().default(false),
  problems: z.array(z.string().max(200)).max(6).default([]),
});
// 早期检查点只记录验收总数；已有连续失败计数的版本优先沿用该计数。
const schema = checkpointSchema.transform((state) => ({
  ...state,
  repeatedFailures: state.repeatedFailures ?? (state.passed ? 0 : state.inspections),
}));
export const incrementalVerificationStateSchema = z.object({
  _pixelprintIncrementalVerification: schema.optional(),
});
type Verification = z.infer<typeof schema>;

/** 只统计失败前同一步真实观测通过的不同断言；动作上限使这一进度有界。 */
function matchedAssertions(actions: Record<string, unknown>[], steps: unknown) {
  if (!Array.isArray(steps)) return 0;
  const matched = new Set<string>();
  for (const [index, action] of actions.entries()) {
    const step = steps[index];
    if (step?.type !== action.type || step.passed !== true) break;
    if (action.type === 'expect' && ['boolean', 'number', 'string'].includes(typeof step.observed))
      matched.add(JSON.stringify([action.selector, action.state, action.attribute, step.observed]));
  }
  return matched.size;
}

function requiresSelectionDuringDrag(text: string) {
  return /(?:滑动|滚动|拖动|拖拽).{0,12}(?:途中|过程中|过程|经过).{0,24}(?:选中|选择|切换)|(?:边滑|边拖).{0,16}(?:选中|选择|切换)/su.test(
    text,
  );
}

function midGestureEvidence(action: any, step: any) {
  if (!Array.isArray(action.during) || !Array.isArray(step?.during)) return false;
  const values = new Map<string, Set<string>>();
  for (const sample of action.during) {
    const expectation = sample.expect;
    const expected = expectation.state === 'text' ? expectation.text : expectation.value;
    const observed = step.during.find(
      (value: { atStep: number }) => value.atStep === sample.atStep,
    );
    if (!observed || typeof expected !== 'string' || observed.observed !== expected) continue;
    const key = JSON.stringify([expectation.selector, expectation.state, expectation.attribute]);
    const seen = values.get(key) ?? new Set<string>();
    seen.add(expected);
    if (seen.size >= 2) return true;
    values.set(key, seen);
  }
  return false;
}

/** 静态截图和未含断言的动作不能证明交互通过；循环任务需双向及重复边界操作。 */
export function satisfiesInteractionPlan(text: string, actions: unknown) {
  if (!Array.isArray(actions) || !actions.length) return false;
  if (plainHorizontalScroll(text)) return horizontalEvidence(actions);
  const records = actions.filter((value) => value && typeof value === 'object') as Record<
    string,
    unknown
  >[];
  if (!records.some((value) => value.type === 'expect')) return false;
  if (/点击.{0,35}(?:居中|在中间|到中间|正中)|click.{0,35}center/isu.test(text)) {
    const click = records.findIndex((value) => value.type === 'click');
    if (click < 0) return false;
    const subsequent = records.slice(click + 1);
    const nextAction = subsequent.findIndex((value) => value.type !== 'expect');
    if (
      !subsequent
        .slice(0, nextAction < 0 ? undefined : nextAction)
        .some((value) => value.state === 'centered')
    )
      return false;
  }
  if (/点击|click|tap/iu.test(text) && !records.some((value) => value.type === 'click'))
    return false;
  const swipes = records.filter((value) => value.type === 'swipe');
  if (/滑动|拖拽|拖动|swipe|drag/iu.test(text) && !swipes.length) return false;
  if (/循环|无限|loop|infinite/iu.test(text)) {
    if (
      swipes.length < 3 ||
      !swipes.some((v) => Number(v.deltaX) < 0 || Number(v.deltaY) < 0) ||
      !swipes.some((v) => Number(v.deltaX) > 0 || Number(v.deltaY) > 0)
    )
      return false;
  }
  // 每段动作后必须观察预期状态，避免只在最后断言一个无关元素可见。
  let pending = false;
  for (const value of records) {
    if (['click', 'swipe', 'scroll'].includes(String(value.type))) {
      if (pending) return false;
      pending = true;
    }
    if (value.type === 'expect') pending = false;
  }
  return !pending;
}

/** 对比真实观测：每段动作必须改变同一可观察状态，循环还需出现回环。 */
export function interactionStateEvidence(text: string, actions: unknown, steps: unknown) {
  if (!Array.isArray(actions) || !Array.isArray(steps) || actions.length !== steps.length)
    return false;
  if (plainHorizontalScroll(text)) return horizontalEvidence(actions, steps);
  const histories = new Map<string, Array<string | number | boolean>>();
  let duringDrag = false;
  let moving = false,
    changed = false,
    returned = false;
  for (let index = 0; index < actions.length; index++) {
    const action = actions[index];
    if (action?.type === 'swipe' && requiresSelectionDuringDrag(text))
      duringDrag ||= midGestureEvidence(action, steps[index]);
    if (['click', 'swipe', 'scroll'].includes(action?.type)) {
      if (moving && !changed) return false;
      moving = true;
      changed = false;
    }
    if (
      action?.type !== 'expect' ||
      ![
        'text',
        'attribute',
        'scrollLeft',
        'centered',
        'visible',
        'hidden',
        'value',
        'checked',
      ].includes(action.state)
    )
      continue;
    const observed = steps[index]?.observed;
    if (!['string', 'number', 'boolean'].includes(typeof observed)) continue;
    const key = JSON.stringify([
      action.selector,
      ['visible', 'hidden'].includes(action.state) ? 'visibility' : action.state,
      action.attribute ?? '',
    ]);
    const history = histories.get(key) ?? [];
    if (moving && history.length && history.at(-1) !== observed) {
      changed = true;
      if (history.includes(observed) && history.length >= 2) returned = true;
    }
    history.push(observed);
    histories.set(key, history);
  }
  return (
    moving &&
    changed &&
    (!requiresSelectionDuringDrag(text) || duringDrag) &&
    (!/循环|无限|loop|infinite/iu.test(text) || returned)
  );
}

/** 模型请求提示和自动截图分支共用同一持久状态。 */
export function incrementalVerification(state: Record<string, unknown>) {
  const parsed = schema.safeParse(state._pixelprintIncrementalVerification);
  return parsed.success && parsed.data.enabled ? parsed.data : undefined;
}

/**
 * 选中标记被另一元素替换时，原有文本检查只能证明各自存在。
 * 保留全部原断言，在独立预览中实测同一标记的显隐。仅扩充两次点击后回到初态的计划。
 */
export function supplementToggleCheck(args: unknown) {
  const parsed = inspectionArgs.safeParse(args);
  if (!parsed.success) return;
  const actions = parsed.data.actions;
  if (
    !actions ||
    actions.length > 9 ||
    actions.some((a) => a.type !== 'click' && a.type !== 'expect')
  )
    return;
  const clicks = actions.flatMap((a, i) => (a.type === 'click' ? [i] : []));
  if (clicks.length !== 2) return;
  const [first, second] = clicks;
  for (const initial of actions.slice(0, first)) {
    if (initial.type !== 'expect' || initial.state !== 'text' || !initial.text.trim()) continue;
    const { selector, text } = initial;
    const middle = actions.slice(first + 1, second);
    if (
      middle.some((a) => a.selector === selector) ||
      !middle.some((a) => a.type === 'expect' && a.state === 'text' && a.text === text) ||
      !actions
        .slice(second + 1)
        .some(
          (a) =>
            a.type === 'expect' && a.state === 'text' && a.selector === selector && a.text === text,
        )
    )
      continue;
    const visible = { type: 'expect', selector, state: 'visible' } as const;
    return inspectionArgs.parse({
      ...parsed.data,
      actions: [
        ...actions.slice(0, first),
        visible,
        ...actions.slice(first, second),
        { ...visible, state: 'hidden' },
        ...actions.slice(second),
        visible,
      ],
    });
  }
}

/** 仅描述本轮用户要求，避免把其他交互的检查项目带入结果。 */
function interactionLabel(text: string) {
  if (plainHorizontalScroll(text)) return '横向滚动';
  if (requiresSelectionDuringDrag(text)) return '拖动过程中的选中变化';
  if (/循环|无限|loop|infinite/iu.test(text)) return '循环切换';
  if (/点击.{0,35}(?:居中|在中间|到中间|正中)|click.{0,35}center/isu.test(text))
    return '点击后的居中效果';
  if (/弹窗|面板|对话框|dialog|modal/iu.test(text)) return '弹窗或面板的显隐变化';
  if (/复选|勾选|checkbox/iu.test(text)) return '勾选状态变化';
  if (/滑动|拖拽|拖动|swipe|drag/iu.test(text)) return '滑动后的页面变化';
  if (/点击|click|tap/iu.test(text))
    return /切换|选中|选择|select|toggle/iu.test(text) ? '点击切换选中状态' : '点击后的页面变化';
  return '操作后的页面变化';
}

/** 自动结束时只报告已经核实的范围，不把动作成功当成整页验收。 */
function verificationSummary(state: Verification) {
  const label = interactionLabel(state.text);
  const saved = state.sourceChanged ? '修改已保存。' : '';
  const reason = state.problems[0];
  const missing =
    !reason || reason.includes('浏览器证据') || reason.includes('scrollLeft')
      ? '还无法确认操作前后的变化。'
      : reason;
  const check = state.passed
    ? `已在预览中验证${label}。`
    : `${label}尚未通过验证。${missing}请在运行预览中手动确认。`;
  const visual =
    state.visualConclusion ??
    (state.visualBaseline && state.sourceChanged ? '改动前后的外观还未确认。' : '');
  return saved + check + visual;
}

/**
 * 原生检查点累计无进展的验收失败；新的源码版本或更多已证实的断言允许复验。
 * 通过即交付，不制造基础设施中断或以总检查次数截断有效修复。
 */
export function createIncrementalVerificationMiddleware(input: {
  admissionId?: string;
  userText: string;
  hasSourceFiles: boolean;
  finish: (message: AIMessage) => Promise<void>;
}) {
  const terminal = async (state: Verification) => {
    const message = new AIMessage({
      id: createHash('sha256')
        .update(JSON.stringify([state.admissionId ?? 'resume', state.guidance.at(-1) ?? 'initial']))
        .digest('hex'),
      content: verificationSummary(state),
    });
    await input.finish(message);
    return {
      _pixelprintIncrementalVerification: { ...state, stopped: true },
      messages: [message],
      jumpTo: 'end' as const,
    };
  };
  return createMiddleware({
    name: 'PixelPrintIncrementalVerification',
    stateSchema: incrementalVerificationStateSchema,
    beforeModel: {
      canJumpTo: ['end'],
      hook: async (state) => {
        const previous = state._pixelprintIncrementalVerification;
        let current = schema.parse(
          previous && (!input.admissionId || previous.admissionId === input.admissionId)
            ? structuredClone(previous)
            : {
                admissionId: input.admissionId,
                text: input.userText,
                enabled: interactionChange(input.userText, input.hasSourceFiles),
                guidance: [],
              },
        );
        // Middleware states are scoped: detect durable HumanMessage IDs rather than another middleware's private watermark.
        const latest = [...state.messages]
          .reverse()
          .find(
            (value) =>
              HumanMessage.isInstance(value) &&
              value.id &&
              value.text.trim() &&
              !/^(?:平台交付核对|平台交互验收|平台视觉复核|\[平台通知\]|以下是.*(?:图片|截图)|继续[。！!\s]*$|继续(?:当前任务|执行)(?:[。！!\s]|$))/u.test(
                value.text,
              ),
          );
        if (
          latest?.id &&
          latest.id !== current.admissionId &&
          !current.guidance.includes(latest.id)
        ) {
          current = schema.parse({
            admissionId: current.admissionId,
            text: latest.text,
            enabled: interactionChange(latest.text, input.hasSourceFiles),
            guidance: [...current.guidance, latest.id].slice(-32),
          });
        }
        if (!current.enabled) return { _pixelprintIncrementalVerification: current };
        if (current.stopped) return terminal(current);
        if (current.pendingEdits?.length) {
          const issued = new Set(
            state.messages.flatMap((message) =>
              AIMessage.isInstance(message)
                ? (message.tool_calls ?? []).map((call) => call.id)
                : [],
            ),
          );
          if (current.pendingEdits.some((edit) => issued.has(edit.id))) {
            const paired = current.pendingEdits.map(
              (edit) =>
                state.messages.filter(
                  (message) => ToolMessage.isInstance(message) && message.tool_call_id === edit.id,
                ) as ToolMessage[],
            );
            const known = paired.every((results) => results.length === 1);
            const saved = current.pendingEdits.every(
              (edit, index) =>
                paired[index].length === 1 && confirmedSourceChange(edit, paired[index][0]),
            );
            const changed = current.pendingEdits.some(
              (edit, index) =>
                paired[index].length === 1 && confirmedSourceChange(edit, paired[index][0]),
            );
            if (changed) {
              current.sourceChanged = true;
              current.supplemented = false;
              current.problems = [];
              current.passed = false;
              current.visualCandidate = undefined;
            }
            current.pendingInspection = saved ? current.pendingEditInspection : undefined;
            current.pendingEdits = undefined;
            current.pendingEditInspection = undefined;
            if (!known)
              return {
                _pixelprintIncrementalVerification: {
                  ...current,
                  sourceChanged: true,
                  passed: false,
                  visualCandidate: undefined,
                  verificationOnly: false,
                },
                messages: [
                  new HumanMessage({
                    id: createHash('sha256')
                      .update(JSON.stringify([...issued]))
                      .digest('hex'),
                    content:
                      '平台交付核对：此前局部编辑已发出但结果未确认，禁止自动重放。先read_file核对真实源码与版本，再完成剩余修改和验收。',
                  }),
                ],
              };
          }
        }
        let index = state.messages.length - 1;
        const results: ToolMessage[] = [];
        while (index >= 0 && ToolMessage.isInstance(state.messages[index]))
          results.unshift(state.messages[index--] as ToolMessage);
        const source = state.messages[index];
        const mutated =
          source &&
          AIMessage.isInstance(source) &&
          results.some((result) => {
            const call = source.tool_calls?.find((value) => value.id === result.tool_call_id);
            return (
              call &&
              !current.seen.includes(result.tool_call_id) &&
              confirmedSourceChange(call, result)
            );
          });
        if (mutated) {
          current.sourceChanged = true;
          current.supplemented = false;
          current.problems = [];
          current.passed = false;
          current.visualCandidate = undefined;
        }
        if (source && AIMessage.isInstance(source)) {
          if (source.tool_calls?.some((call) => !current.seen.includes(call.id ?? ''))) {
            if (
              current.pendingEdits?.some((edit) =>
                results.some((result) => result.tool_call_id === edit.id),
              )
            ) {
              current.pendingEdits = undefined;
              current.pendingEditInspection = undefined;
            }
            const edits = z
              .array(deferredEdit)
              .min(1)
              .max(32)
              .safeParse(source.response_metadata.platformDeferredEdits);
            if (edits.success) {
              current.pendingEdits = edits.data;
              const planned = inspectionArgs.safeParse(
                source.response_metadata.platformDeferredEditInspection,
              );
              if (planned.success) current.pendingEditInspection = planned.data;
            }
            const pending = inspectionArgs.safeParse(
              source.response_metadata.platformDeferredInteraction,
            );
            if (pending.success) current.pendingInspection = pending.data;
          }
          for (const result of results) {
            if (current.seen.includes(result.tool_call_id)) continue;
            const call = source.tool_calls?.find((value) => value.id === result.tool_call_id);
            if (!call) continue;
            current.seen = [...current.seen, result.tool_call_id].slice(-128);
            current.sinceInspection++;
            const progress = progressKeys(call, result, current).filter(
              (key) => !current.progress.includes(key),
            );
            if (progress.length) {
              current.progress = [...current.progress, ...progress].slice(-256);
              if (!plainHorizontalScroll(current.text)) current.repeatedFailures = 0;
              if (call.name !== 'read_file') current.bestMatchedAssertions = 0;
              current.sinceInspection = 0;
              current.verificationOnly = false;
              current.reminders = 0;
            }
            if (call.name !== 'inspect_preview') continue;
            current.pendingInspection = undefined;
            // Also protect a pre-upgrade checkpoint whose mixed tools already ran.
            if (mutated) {
              const pending = inspectionArgs.safeParse(call.args);
              if (pending.success && pending.data.actions?.length)
                current.pendingInspection = pending.data;
              continue;
            }
            if (!Array.isArray(call.args.actions) || !call.args.actions.length) {
              if (!current.sourceChanged) current.baselineAttempted = true;
              try {
                const report = JSON.parse(result.text);
                const snapshot = visualSnapshot.safeParse({
                  ...report,
                  focusSelector: call.args.focusSelector,
                });
                if (
                  report.ok &&
                  !report.coverage?.comparison &&
                  !report.missingAssets?.length &&
                  snapshot.success
                ) {
                  if (!current.sourceChanged && !current.visualBaseline)
                    current.visualBaseline = snapshot.data;
                  else if (
                    current.passed &&
                    current.actionRevision === snapshot.data.fileRevision &&
                    current.visualBaseline?.entryPath === snapshot.data.entryPath &&
                    current.visualBaseline.focusSelector === snapshot.data.focusSelector
                  )
                    current.visualCandidate = snapshot.data;
                }
              } catch {
                // An unavailable screenshot cannot serve as visual evidence.
              }
              continue;
            }
            current.verificationOnly = false;
            current.inspections++;
            current.sinceInspection = 0;
            current.inspectedEntry = undefined;
            let matched = 0;
            try {
              const report = JSON.parse(result.text);
              if (
                result.status !== 'error' &&
                typeof report.entryPath === 'string' &&
                report.entryPath.length <= 512
              )
                current.inspectedEntry = report.entryPath;
              const validPlan = satisfiesInteractionPlan(current.text, call.args.actions);
              const steps = report.interaction?.steps;
              const actions = call.args.actions;
              const ran = result.status !== 'error' && report.ok === true;
              const completed =
                report.interaction?.passed === true &&
                Array.isArray(steps) &&
                steps.length === call.args.actions.length &&
                steps.every(
                  (step: { type?: string; passed?: boolean }, i: number) =>
                    step.passed === true && step.type === actions[i].type,
                );
              const clean =
                !report.errors?.some(
                  (error: { code?: string }) =>
                    ![
                      'SCREENSHOT_HEIGHT_LIMIT',
                      'SCREENSHOT_BYTE_LIMIT',
                      'NESTED_SCROLL_CONTAINER_CLIPPED',
                    ].includes(error.code ?? ''),
                ) && !report.missingAssets?.length;
              const evidence =
                completed &&
                validPlan &&
                interactionStateEvidence(current.text, call.args.actions, steps);
              if (ran && validPlan) matched = matchedAssertions(call.args.actions, steps);
              current.passed = ran && completed && clean && evidence;
              if (current.passed && Number.isSafeInteger(report.fileRevision))
                current.actionRevision = report.fileRevision;
              current.problems = [];
              if (!ran) current.problems.push('预览未能正常运行。');
              else if (!completed) {
                const reason = steps?.find((step: { passed: boolean }) => !step.passed)?.reason;
                current.problems.push(
                  ['not_found', 'not_visible', 'ambiguous_selector', 'invalid_selector'].includes(
                    reason,
                  )
                    ? '自动检查没能准确找到要操作的元素。'
                    : reason === 'assertion_failed'
                      ? '实际显示的状态与预期不符。'
                      : '浏览器未能完成预期操作。',
                );
              } else if (!clean)
                current.problems.push(
                  report.missingAssets?.length ? '预览中有资源未加载。' : '预览运行时出现错误。',
                );
              else if (!evidence) {
                current.problems.push(
                  !validPlan
                    ? '自动检查未覆盖要求的操作。'
                    : plainHorizontalScroll(current.text)
                      ? '没有检测到内容横向移动。'
                      : '操作已执行，但未能确认同一元素前后的状态变化。',
                );
                if (!current.supplemented && !plainHorizontalScroll(current.text)) {
                  current.supplemented = true;
                  if (validPlan) current.pendingInspection = supplementToggleCheck(call.args);
                  if (!current.pendingInspection) current.verificationOnly = true;
                }
              }
            } catch {
              current.passed = false;
              current.problems = ['浏览器没有返回完整的检查结果。'];
            }
            if (
              current.passed ||
              (!plainHorizontalScroll(current.text) && matched > current.bestMatchedAssertions)
            )
              current.repeatedFailures = 0;
            if (!current.passed) current.repeatedFailures++;
            current.bestMatchedAssertions = Math.max(current.bestMatchedAssertions, matched);
          }
        }
        // 同批并行修改和截图不能证明最后保存的源码已通过，要求对新修订单独复验。
        if (mutated && current.pendingInspection) {
          current.problems = ['已保存修改，正在等待最新修订的浏览器检查。'];
        }
        if (current.passed) {
          if (
            current.visualBaseline &&
            current.visualCandidate &&
            current.visualCandidate.fileRevision > current.visualBaseline.fileRevision
          )
            return { _pixelprintIncrementalVerification: current };
          const finishedActions = results.some(
            (result) =>
              source &&
              AIMessage.isInstance(source) &&
              source.tool_calls?.some(
                (call) =>
                  call.id === result.tool_call_id &&
                  call.name === 'inspect_preview' &&
                  Array.isArray(call.args.actions) &&
                  call.args.actions.length,
              ),
          );
          if (finishedActions && current.sourceChanged && current.visualBaseline) {
            current.pendingInspection = {
              entryPath: current.visualBaseline.entryPath,
              focusSelector: current.visualBaseline.focusSelector,
              ...(!current.visualBaseline.focusSelector ? { fullPage: true } : {}),
            };
            return { _pixelprintIncrementalVerification: current };
          }
          // 运行中追加的交互只是本轮的一部分。保留原任务的合并与交付检查，让模型合并回答。
          if (current.guidance.length) return { _pixelprintIncrementalVerification: current };
          return terminal(current);
        }
        if (plainHorizontalScroll(current.text) && current.repeatedFailures >= 2)
          return terminal(current);
        if (current.repeatedFailures >= 3) return terminal(current);
        if (current.sinceInspection >= 8) {
          if (current.supplemented && !current.pendingInspection && !current.verificationOnly)
            return terminal(current);
          if (current.verificationOnly && !current.pendingInspection)
            return terminal({
              ...current,
              problems: ['自动检查未能启动。'],
            });
          current.verificationOnly = true;
          current.supplemented = true;
        }
        return { _pixelprintIncrementalVerification: current };
      },
    },
    afterModel: {
      canJumpTo: ['model', 'end'],
      hook: async (state) => {
        const current = state._pixelprintIncrementalVerification;
        const last = state.messages.at(-1);
        if (!current?.enabled || !last || !AIMessage.isInstance(last) || last.tool_calls?.length)
          return;
        if (current.passed) {
          if (current.visualCandidate) {
            const prefix = /^(视觉一致|发现视觉变化|无法对比)[：:](.{1,240})$/u.exec(
              last.text.trim(),
            );
            if (
              prefix?.[1] === '发现视觉变化' &&
              !current.visualRepairAttempted &&
              current.inspections < 3
            ) {
              return {
                _pixelprintIncrementalVerification: {
                  ...current,
                  passed: false,
                  visualCandidate: undefined,
                  visualRepairAttempted: true,
                  visualConclusion: prefix[0],
                  problems: [prefix[0]],
                  reminders: 0,
                },
                messages: [
                  new HumanMessage(
                    '平台视觉复核发现非预期样式变化。对照改前的运行截图，仅修复该差异并保留已实现的交互。保存后重新执行同一动作验收和视觉对比。只补一次修正。' +
                      prefix[0],
                  ),
                ],
                jumpTo: 'model' as const,
              };
            }
            return terminal({
              ...current,
              visualConclusion: prefix ? prefix[0] : '外观对比未得到明确结论。',
            });
          }
          if (current.guidance.length && last.text.trim()) return;
          return terminal(current);
        }
        if (current.supplemented || current.verificationOnly || current.reminders >= 1)
          return terminal({
            ...current,
            problems: current.problems.length ? current.problems : ['自动检查未能启动。'],
          });
        return {
          _pixelprintIncrementalVerification: {
            ...current,
            supplemented: true,
            verificationOnly: true,
            reminders: current.reminders + 1,
          },
          messages: [
            new HumanMessage({
              content: interactionVerificationPrompt,
            }),
          ],
          jumpTo: 'model' as const,
        };
      },
    },
  });
}
