import fs from 'node:fs/promises';
import { resolveWorkspacePath } from '../../utils/paths';
import { toolIssue } from '../toolFeedback';

/** 区块归属不确定时将具体路径交回主 Agent 修正，再启动规则脚本。 */
export function invalidBlockScope(path: string, detail: string) {
  return toolIssue(
    'INVALID_ARGUMENT',
    'VALIDATION_FAILED',
    { stage: 'tool', tool: 'check_rules' },
    { path, detail },
  );
}

/** 已通过当前指纹门禁的本块报告与平台迁移映射必须指向同一个节点。 */
export async function blockRuleRoot(
  workspace: string,
  directory: string,
  reportRoot: string | undefined,
  pageRoot: string,
  cache: { node?: DesignNode } | undefined,
): Promise<string> {
  const roots = new Set<string>();
  if (reportRoot) roots.add(reportRoot);
  const filename = await resolveWorkspacePath(workspace, '.d2c-cache/block-paths.json');
  try {
    const mapping = JSON.parse(await fs.readFile(filename, 'utf8'));
    if (mapping?.version !== 1 || !Array.isArray(mapping.renames))
      throw invalidBlockScope(directory, '无法识别 block-paths.json 的映射格式。');
    for (const entry of mapping.renames) {
      if (entry?.to !== directory || entry.nodeId === undefined) continue;
      if (typeof entry.nodeId !== 'string' || !entry.nodeId || entry.nodeId.length > 200)
        throw invalidBlockScope(directory, '区块迁移映射缺少有效的节点 ID。');
      roots.add(entry.nodeId);
    }
  } catch (error) {
    if (error instanceof SyntaxError)
      throw invalidBlockScope(directory, '区块迁移映射无效，请核对 block-paths.json。');
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (roots.size !== 1)
    throw invalidBlockScope(
      directory,
      roots.size
        ? '原生报告或映射给出多个区块根，请核对目录映射。'
        : '缺少区块根，请为此目录生成原生规则报告或核对区块映射。',
    );
  const [root] = roots;
  // 原生报告已通过 scanRules 对当前缓存的校验。仅有迁移映射时，须在绑定的页面子树中精确命中一次。
  if (!reportRoot) {
    const pending = cache?.node?.id === pageRoot ? [cache.node] : [];
    let matches = 0;
    while (pending.length) {
      const node = pending.pop()!;
      if (typeof node?.id !== 'string' || (node.children != null && !Array.isArray(node.children)))
        throw invalidBlockScope(directory, '页面缓存中的节点无效，请重新读取当前主稿。');
      if (node.id === root) matches++;
      for (const child of node.children ?? []) pending.push(child);
    }
    if (matches !== 1)
      throw invalidBlockScope(
        directory,
        '映射的区块根在当前页面缓存中不存在或不唯一，请核对设计稿与映射。',
      );
  }
  return root;
}

type DesignNode = { id: string; children?: DesignNode[] };
