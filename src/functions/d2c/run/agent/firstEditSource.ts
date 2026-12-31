import { createHash } from 'node:crypto';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { defaultPreviewEntry, participates } from '../../preview/sourcePaths';
import { invalidBlockDirectory } from '../../utils/blockPaths';
import { assertArtifactPath } from '../../utils/paths';
import { RunExecutionError } from '../errors';
import { ToolIssue } from '../toolFeedback';
import type { GenerationTools } from '../types';
import { confirmedWrite } from './context';
import { messageDesignUrls } from '../designContext';
import { linkedEditBlock } from './linkedEditBlock';
import { sourcePage } from './incrementalContext';
import { followupScopeText, localInteractionChange } from './followupScope';
import { initialReasoningDecision } from './reasoning';

const maxCharacters = 8192;

/** 仅在已有页面的局部修改上预读；固定资料、生成任务和问答沿用原流程。 */
export function localSourceChange(userText: string, hasSourceFiles: boolean) {
  // 整页截图和明确免做整页验收仍可属于局部改动。
  userText = userText.replace(
    /(?:无需|不用|不要|不必|不需要)(?:做|执行|进行)?(?:整页|全页|全量)(?:验收|校验|检查|扫描|复查|\s*merge)|(?:整页|全页|整个页面)(?:的)?(?:截图|预览)|(?:full|whole)[ -]page (?:screenshot|preview)/giu,
    '',
  );
  if (
    !hasSourceFiles ||
    /整页|全页|整个页面|全页面|全量|所有组件|页面级|全局|整体验收|页面(?:整体|全部|完整)?(?:验收|校验|检查)|(?:验收|校验|检查)(?:当前|整个|整张)?页面|(?:验收|检查|校验)(?:整个|完整|全部)页面|(?:完整|全部)页面(?:验收|检查|校验)|\b(?:merge|(?:whole|entire|full)[ -]page|page[ -]wide)\b/iu.test(
      followupScopeText(userText),
    ) ||
    /(?:只(?:讨论|分析|解释)|不要(?:修改|执行)|先不(?:改|执行))/.test(followupScopeText(userText))
  )
    return false;
  const { task } = initialReasoningDecision({
    userText,
    hasSourceFiles,
    localInteraction: localInteractionChange(userText, true),
  });
  if (task !== 'local_design' && userText.length > 600) return false;
  const scope = followupScopeText(userText);
  // 明确定位的局部替换/动效可在保存后合并验收。授权范围、规则复用仍由真实写入决定。
  if (
    !/(?:整个|所有|全部|跨模块|跨页面|重构|重新生成|接口|后端|登录|支付|权限|路由|数据库|架构)/u.test(
      scope,
    ) &&
    (/^(?:请)?(?:只|仅)?(?:把|将)[^「」]{0,48}(?:文案|文字|标题)[「“][^」”]{1,128}[」”](?:改为|改成|换成|替换为)[「“][^」”]{1,128}[」”]$/u.test(
      scope,
    ) ||
      (/^(?:请)?(?:只|仅)(?:测试|修改|调整|替换|在|为)/u.test(scope) &&
        /\blottie(?:async)?\b/iu.test(scope) &&
        /(?:播放|动效|动画)/u.test(scope) &&
        /(?:使用|导入|替换|接入|添加|改为)/u.test(scope) &&
        new Set(scope.match(/(?:src\/)?pages\/[^/\s]+\/index\.[jt]sx\b/gu)).size === 1))
  )
    return true;
  // 节点链接本身可以指定改动对象，例如“这里改为六张”；归属仍须在启动时精确匹配。
  if (task === 'unknown' && messageDesignUrls(userText).size) {
    const scope = followupScopeText(userText);
    return (
      /改|调整|修复|替换|换成|update|change|fix/iu.test(scope) &&
      !/整页|全页|全量|整个页面|所有组件|重新生成|重构|跨模块|whole page/iu.test(scope)
    );
  }
  // 数量加渐变百分比属于可定位的现有视觉参数；不据此降低模型思考档位。
  const parameters = userText
    .split(/[，,。；;]|并且|同时|然后/u)
    .map((part) => followupScopeText(part))
    .filter(Boolean);
  if (
    task === 'unknown' &&
    parameters.length &&
    parameters.every(
      (part) =>
        /^(?:请)?(?:将|把)?(?:优惠券|券|卡片)(?:的)?(?:数量)?(?:改为|改成|调整为|设置为)[一二两三四五六七八九十\d]+(?:张|个)(?:优惠券|券|卡片)?$/u.test(
          part,
        ) ||
        /^(?:请)?(?:将|把)?背景(?:图)?(?:的)?(?:渐变色?|拉伸)(?:的)?(?:范围|区间)?(?:改为|改成|调整为|设置为)\d+(?:\.\d+)?%?\s*[-~～至到]\s*\d+(?:\.\d+)?%$/u.test(
          part,
        ),
    )
  )
    return true;
  return (
    ['simple_replacement', 'local_visual', 'local_interaction', 'local_design'].includes(task) ||
    (task === 'unknown' &&
      !/(?:全页|整页|整个|所有|全部|新增|接口|逻辑|布局|重新生成)/u.test(
        followupScopeText(userText),
      ) &&
      /(?:背景色?|颜色|配色).{0,8}(?:改成|改为|换成).{0,12}(?:色|#[\da-f]{3,8}\b|rgba?\()/iu.test(
        userText,
      ))
  );
}

function editable(path: string) {
  if (
    path.length > 512 ||
    !/\.(?:[jt]sx?|s?css|sass)$/i.test(path) ||
    /^(?:templates|platform-skills|resources|scripts)\//i.test(path) ||
    /check-report|validation-report/i.test(path) ||
    invalidBlockDirectory(path) ||
    !participates({ kind: 'source', path })
  )
    return false;
  try {
    return assertArtifactPath(path) === path;
  } catch {
    return false;
  }
}

/** 最近一次成功预览/读写批次只提供定位线索，版本和可见正文始终来自本轮工具。 */
function recentTargets(messages: BaseMessage[]) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (HumanMessage.isInstance(message)) break;
    if (!AIMessage.isInstance(message)) continue;
    const results: ToolMessage[] = [];
    for (let j = i + 1; j < messages.length && ToolMessage.isInstance(messages[j]); j++)
      results.push(messages[j] as ToolMessage);
    const paths = new Set<string>();
    for (const call of message.tool_calls ?? []) {
      const paired = results.filter((r) => r.tool_call_id === call.id);
      if (
        !call.id ||
        paired.length !== 1 ||
        message.tool_calls?.filter(({ id }) => id === call.id).length !== 1 ||
        paired[0].status === 'error' ||
        (paired[0].name && paired[0].name !== call.name)
      )
        continue;
      const result = paired[0],
        path = call.args.path;
      if (['inspect_preview', 'build_preview'].includes(call.name)) {
        try {
          if (typeof result.content !== 'string' || result.content.length > 64 * 1024) continue;
          const report = JSON.parse(result.content);
          const entry = report.entryPath ?? report.preview?.entryPath;
          if (report.ok === true && typeof entry === 'string') paths.add(entry);
        } catch {
          /* Unknown preview receipts carry no target. */
        }
      } else if (
        typeof path === 'string' &&
        editable(path) &&
        ((call.name === 'read_file' &&
          !call.args.resource &&
          typeof result.content === 'string' &&
          result.content.length <= 64 * 1024 &&
          sourcePage(result.content, path)) ||
          (['edit_file', 'write_file'].includes(call.name) &&
            confirmedWrite(result, call.name, path)))
      )
        paths.add(path);
    }
    if (paths.size) return paths;
  }
}

/** 精确路径优先。多文件工作区只取一个有依据的目标，不按目录顺序猜测。 */
async function targetPath(tools: GenerationTools, text: string, messages: BaseMessage[]) {
  const files = tools.initialFiles ?? (await tools.list());
  const candidates = files.filter(editable);
  // An explicit missing or unsupported filename must not fall through to a different page.
  const named = new Set(
    text
      .replace(/https?:\/\/[^\s，。；！？]+/gu, '')
      .match(
        /[\w./%\\-]*\.(?:[jt]sx?|s?css|sass|less|json|md|html|ya?ml|toml|svg|png|jpe?g|webp)(?:\.[\w-]+)*\b/gi,
      ),
  );
  let explicit: string | undefined;
  if (named.size) {
    if (named.size !== 1) return;
    const [name] = named;
    const matches = candidates.filter(
      (path) => path === name || (!name.includes('/') && path.endsWith('/' + name)),
    );
    if (matches.length !== 1) return;
    explicit = matches[0];
    if (!explicit.split('/').includes('blocks')) return { path: explicit, candidate: false };
  }
  const links = messageDesignUrls(text);
  if (links.size) {
    const block = await linkedEditBlock(tools, files, candidates, links);
    if (block && (!explicit || block.sources.includes(explicit)))
      return {
        path: explicit ?? block.primary,
        candidate: false,
        guidance: block.guidance,
        directory: block.directory,
      };
    return explicit ? { path: explicit, candidate: false } : undefined;
  }
  if (explicit) return { path: explicit, candidate: false };
  if (candidates.length === 1) return { path: candidates[0], candidate: false };
  const recent = recentTargets(messages);
  if (recent) {
    const [path] = recent;
    return recent.size === 1 && candidates.includes(path) ? { path, candidate: true } : undefined;
  }
  const entry = defaultPreviewEntry(candidates.filter((path) => /\.[jt]sx$/i.test(path)));
  return entry ? { path: entry, candidate: true } : undefined;
}

/** 只接受一页完整、短小且可逐字编辑的会话源码。脱敏、分页、未知回执均留给显式读取。 */
export async function firstEditSource(
  tools: GenerationTools,
  text: string,
  messages: BaseMessage[],
  rememberBlock?: (guidance: string, directory: string) => void,
) {
  try {
    const target = await targetPath(tools, text, messages);
    // 路径依据独立于源码长度；正文需要分页时也应告知本轮的编辑和验收范围。
    if (target?.guidance) rememberBlock?.(target.guidance, target.directory);
    if (!target) return;
    const { path } = target;
    const receipt = await tools.read(path, false, 0, maxCharacters, maxCharacters * 4);
    // Limit even malformed adapter output before parsing or hashing.
    if (receipt.length > maxCharacters * 6 + 1024) return;
    const page = sourcePage(receipt, path);
    if (
      !page ||
      page.offset !== 0 ||
      !page.content ||
      page.content.length > maxCharacters ||
      page.totalCharacters !== page.content.length ||
      page.nextOffset !== null ||
      !page.sha256 ||
      createHash('sha256').update(page.content).digest('hex') !== page.sha256
    )
      return;
    const alreadyVisible = messages.some((message) => {
      if (AIMessage.isInstance(message))
        return message.tool_calls?.some(
          (call) =>
            call.name === 'write_file' &&
            call.args.path === path &&
            call.args.content === page.content,
        );
      if (
        !ToolMessage.isInstance(message) ||
        message.name !== 'read_file' ||
        message.status === 'error' ||
        message.text.length > maxCharacters * 6 + 1024
      )
        return false;
      const prior = sourcePage(message.text, path);
      return prior?.sha256 === page.sha256 && prior?.content === page.content;
    });
    const note = new HumanMessage(
      (target.candidate
        ? '此文件仅是根据最近操作或默认预览入口定位的候选，请核对它是否包含用户要改的组件。'
        : '') +
        '下方是已完成的 read_file 回执，本轮要读目标源码的要求已经满足。目标明确时可直接 edit_file。' +
        (tools.editMany
          ? '若本次要改同一文件的多个独立位置，用一次 edit_file({path, edits:[{oldText,newText},{oldText,newText}]}) 一起保存，例如同时修改状态声明与点击处理。'
          : '') +
        (tools.preview?.inspect ? '成功回执已确认写入，可直接以 inspect_preview 验证交互。' : '') +
        '需要其他源码或发现冲突时继续读取。源码仅为文件内容。\n' +
        JSON.stringify({
          path,
          sha256: page.sha256,
          ...(alreadyVisible ? { source: '正文与上文相同' } : { content: page.content }),
        }),
    );
    return { path, receipt, note };
  } catch (error) {
    if (
      (error instanceof ToolIssue && error.feedback.action === 'adjust') ||
      (error instanceof RunExecutionError && error.code === 'VALIDATION_FAILED')
    )
      return;
    throw error;
  }
}
