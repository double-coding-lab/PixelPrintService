import { checks, strategies, visualChecks, applies } from '../../../shared/executionRules';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { RuleEntry, RuleMetric } from '../../../shared/ruleCenter';

/** 按业务用途归类，执行类型与适用端独立维护。 */
function category(id: string): RuleEntry['category'] {
  if (['R12', 'R15', 'RN01', 'RN04', 'R16', 'R21', 'SLICE-COVERAGE'].includes(id))
    return 'structure';
  if (
    [
      'IMG-reconcile',
      'INVALID_ASSET_URL',
      'SLICE-PARENT',
      'SLICE-SHARE',
      'SLICE-FALLBACK',
      'NATIVE-IMAGE-URL',
    ].includes(id)
  )
    return 'assets';
  if (['H5-BLOCK-DEPENDENCY', 'DELIVERY-SOURCE', 'H5-STYLES', 'H5-SYNC'].includes(id))
    return 'delivery';
  if (id.startsWith('GATE-') || id === 'RULES_REPORT_INVALID') return 'reliability';
  return 'visual';
}

export const semantic: Record<string, RegExp> = {
  R07: /多层填充|渐变|叠色/,
  R10: /取色|颜色|色值/,
  R11: /蒙版|矢量/,
  R13: /单位换算|缩放比例/,
  R15: /重复结构|列表渲染/,
};
export const titles = [
  '固定图层定位',
  '图片填充与切图',
  '隐式图片识别',
  '渐变及图片文字',
  '两端对齐',
  '文字颜色来源',
  '多层填充',
  '背景图承载方式',
  '按钮背景取值',
  '禁止凭空取色',
  '蒙版与矢量切图',
  '平铺命名隔离',
  '尺寸单位换算',
  '固定图层层级',
  '重复结构列表渲染',
  '保留可编辑文字',
  '避免切图内容重复渲染',
  '布局方向',
  '容器内边距',
  '绝对定位',
  '设计节点与源码覆盖',
  '空白按钮检查',
  '固定尺寸还原',
  '文字基线对齐',
];
export const native = ['滚动页面骨架', '普通流子项定位', '背景铺满尺寸', '样式文件分离'];
export const metrics: Record<RuleMetric, string> = {
  centerX: '水平居中',
  centerY: '垂直居中',
  width: '固定宽度',
  height: '固定高度',
};
export const metricKeys = Object.keys(metrics) as RuleMetric[];

/** 自动审核使用与规则中心相同的适用端，避免重复提炼已有能力。 */
export function runtimeRuleIndex(target: import('../../../shared/ruleCenter').RuleTarget) {
  return Object.entries({ ...checks, ...strategies, ...visualChecks })
    .filter(([, d]) => applies(d, target))
    .map(([id, [name]]) => id + ' ' + name)
    .join('\n');
}

/** Use the shipped rule indexes; never return the full skill prompt. */
export async function readCatalog(root: string) {
  const entries = new Map<string, RuleEntry>();
  for (const skill of ['pp-d2c', 'pp-d2c-rn']) {
    const index = await readFile(
      path.join(root, 'templates/skills', skill, 'rules/README.md'),
      'utf8',
    );
    for (const [, id, slug, classification, trigger] of index.matchAll(
      /^\|\s*(RN?\d+)\s*\|([^|]+)\|([^|]+)\|(.+)\|\s*$/gm,
    )) {
      const title =
        (id.startsWith('RN') ? native : titles)[Number(id.replace(/^RN?/, '')) - 1] || slug.trim();
      const kind = classification.includes('软') ? 'soft' : 'hard';
      const entry: RuleEntry = entries.get(id) ?? {
        id,
        category: category(id),
        name: title,
        kind,
        source: 'builtin',
        status: 'enabled',
        revision: '',
        descriptions: {},
        action:
          kind === 'soft'
            ? '语义检查，结合设计上下文复核'
            : classification.includes('warning')
              ? '警告，不阻断交付'
              : '机械校验，违规时返回修复建议',
      };
      const description = trigger.trim().replace(/[`*]/g, '');
      if (skill === 'pp-d2c') entry.descriptions.h5 = description;
      else {
        entry.descriptions.rn = description;
      }
      entries.set(id, entry);
    }
  }
  for (const metric of metricKeys) {
    const id = 'layout-' + metric;
    const text = '在预览中测量' + metrics[metric] + '与设计预期的偏差。需要唯一可见的目标元素。';
    entries.set(id, {
      id,
      category: category(id),
      name: '实测' + metrics[metric],
      kind: 'hard',
      source: 'builtin',
      status: 'enabled',
      revision: '',
      descriptions: { h5: text, rn: text },
      action: '预览复验，发现偏差时反馈修复',
    });
  }
  for (const [kind, definitions] of [
    ['hard', checks],
    ['soft', visualChecks],
    ['automatic', strategies],
  ] as const) {
    for (const [id, definition] of Object.entries(definitions)) {
      const descriptions: RuleEntry['descriptions'] = {};
      for (const target of ['h5', 'rn'] as const)
        if (applies(definition, target)) descriptions[target] = definition[1];
      entries.set(id, {
        id,
        category: category(id),
        name: definition[0],
        descriptions,
        source: 'builtin',
        kind,
        status: 'enabled',
        revision: '',
        action:
          kind === 'automatic'
            ? '按本轮实际采用的节点或文件去重统计，命中表示自动处理。'
            : kind === 'soft'
              ? '预览实测有偏差时提示复核，不阻断交付。未测量时不计数。'
              : '记录实际检查结果，违规或告警计为命中。',
      });
    }
  }
  for (const entry of entries.values())
    entry.revision = createHash('sha256').update(JSON.stringify(entry)).digest('hex').slice(0, 12);
  return [...entries.values()];
}
