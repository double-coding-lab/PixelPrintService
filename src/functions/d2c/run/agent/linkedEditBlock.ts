import { createHash } from 'node:crypto';
import type { GenerationTools } from '../types';
import { designTarget } from '../sliceCache';
import { sourcePage } from './incrementalContext';
import { subagentBlockDirectory } from './subagentTools';

const mappingPath = '.d2c-cache/block-paths.json';
const maxEvidenceBytes = 256 * 1024;

/** 只解析当前版本的完整文本回执。可选定位证据超限时由 Agent 自行定位。 */
async function evidence(tools: GenerationTools, path: string) {
  const raw = await tools.read(path, false, 0, maxEvidenceBytes, maxEvidenceBytes);
  if (raw.length > maxEvidenceBytes * 6 + 1024) return;
  const page = sourcePage(raw, path);
  if (
    !page ||
    page.offset !== 0 ||
    page.nextOffset !== null ||
    createHash('sha256').update(page.content).digest('hex') !== page.sha256
  )
    return;
  try {
    return JSON.parse(page.content);
  } catch {
    return;
  }
}

/** 仅作首轮定位：读取已保存的报告头或平台迁移映射，正式规则校验仍由 check_rules 执行。 */
export async function linkedEditBlock(
  tools: GenerationTools,
  files: readonly string[],
  candidates: string[],
  links: Set<string>,
) {
  const blocks = new Map<string, string[]>();
  for (const file of candidates) {
    const directory = subagentBlockDirectory(file);
    if (!directory || file.slice(0, file.lastIndexOf('/')) !== directory) continue;
    if (!blocks.has(directory)) blocks.set(directory, []);
    blocks.get(directory)!.push(file);
  }
  if (!blocks.size || links.size > 8) return;
  const inventory = new Set(files);
  const reports = files.filter((file) => {
    const directory = subagentBlockDirectory(file);
    return directory && file === directory + '/rule-hits.json';
  });
  // 不能从截取的部分清单推断唯一；整轮最多读取一个映射和十二个报告。
  if (reports.length > 12) return;
  const targets = [...links].map((url) => designTarget(url));
  const address = await tools.figmaTarget?.();
  const bound = address ? designTarget(address) : undefined;
  const mappings = new Map<string, Set<string>>();
  if (inventory.has(mappingPath)) {
    const value = await evidence(tools, mappingPath);
    if (value?.version !== 1 || !Array.isArray(value.renames)) return;
    for (const entry of value.renames) {
      if (!blocks.has(entry?.to) || entry.nodeId === undefined) continue;
      if (typeof entry.nodeId !== 'string' || !entry.nodeId) return;
      if (!mappings.has(entry.to)) mappings.set(entry.to, new Set());
      mappings.get(entry.to)!.add(entry.nodeId);
    }
  }
  const matches: string[] = [];
  const directories = new Set([
    ...blocks.keys(),
    ...reports.map((file) => file.slice(0, -'/rule-hits.json'.length)),
  ]);
  for (const dir of directories) {
    const ids = mappings.get(dir) ?? new Set<string>();
    let key = bound?.fileKey;
    if (inventory.has(dir + '/rule-hits.json')) {
      const report = await evidence(tools, dir + '/rule-hits.json');
      if (!report || typeof report !== 'object' || Array.isArray(report)) return;
      if (
        report.nativeScan ||
        report.generated_by === 'native-rule-scan' ||
        report.context?.scan_kind === 'design_triggers'
      ) {
        const root = report.context?.rootNodeId;
        if (
          report.block !== dir ||
          report.generated_by !== 'native-rule-scan' ||
          !Array.isArray(report.hits) ||
          report.context?.scan_kind !== 'design_triggers' ||
          typeof root !== 'string' ||
          !root ||
          typeof report.cache_key !== 'string' ||
          !report.cache_key ||
          !/^[a-f0-9]{64}$/.test(report.nativeScan?.fingerprint ?? '') ||
          !Array.isArray(report.context.scope_nodeIds) ||
          !report.context.scope_nodeIds.includes(root)
        )
          return;
        if (ids.size && bound && bound.fileKey !== report.cache_key) return;
        key = report.cache_key;
        ids.add(root);
      }
    }
    if (!targets.some((target) => target.fileKey === key && ids.has(target.rootNodeId))) continue;
    if (ids.size !== 1 || (bound && key !== bound.fileKey)) return;
    matches.push(dir);
  }
  if (matches.length !== 1) return;
  const [dir] = matches;
  const sources = blocks.get(dir)?.sort();
  if (!sources?.length || sources.length > 12 || sources.join('').length > 2048) return;
  const code = sources.filter((file) => /\.[jt]sx?$/.test(file));
  const primary = code.find((file) => /\/index\.[jt]sx?$/.test(file)) ?? code[0] ?? sources[0];
  const parent = dir.slice(0, dir.lastIndexOf('blocks/'));
  const pages = candidates.filter(
    (file) => file === parent + 'index.jsx' || file === parent + 'index.tsx',
  );
  const preview = pages.length === 1 ? pages[0] : '当前页面入口';
  const guidance = [
    '本次消息的设计节点精确匹配目标区块 ' +
      JSON.stringify(dir) +
      '。在这些区块源文件中按需编辑：' +
      JSON.stringify(sources) +
      '。',
    '其他组件态链接用作设计参考。' +
      JSON.stringify(preview) +
      ' 仅用于预览截图。改后执行 check_rules(' +
      JSON.stringify({ path: dir, mode: 'block' }) +
      ') 并核对当前修订截图。',
    '局部要求已满足时即可交付，无需为此恢复整页根缓存、全页 rescan 或 merge。若实际修改页面公共区域、共享依赖或用户要求整页验收，按影响范围扩展编辑与校验。',
  ].join('');
  return { primary, sources, guidance, directory: dir };
}

/** 仅纠正本区块及其所属页面入口，其他路径或非法参数仍由正常工具处理。 */
export function localRuleArguments(directory: string, args: Record<string, unknown>) {
  if (typeof args.path !== 'string' || (args.mode !== 'merge' && args.mode !== 'block')) return;
  const requested = args.path.replace(/\/$/u, '');
  const page = directory.split('/').slice(0, -2).join('/');
  if (
    !(requested === directory && args.mode === 'merge') &&
    !(page && [page, page + '/index.tsx', page + '/index.jsx'].includes(requested))
  )
    return;
  return { path: directory, mode: 'block' as const };
}
