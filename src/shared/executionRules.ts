import type { RuleTarget } from './ruleCenter';

type Definition = readonly [name: string, condition: string, platform?: 'native' | 'h5'];

/** 服务端和模板已经执行的检查。只接收已登记的报告编号。 */
export const checks = {
  'GATE-cache-truncation': [
    '设计节点完整性',
    '设计缓存截断或缺少可展开的子层时，提示重新读取设计稿。',
  ],
  'GATE-rule-hits': ['区块规则报告完整性', '检查区块扫描报告是否缺失、损坏，或缺少降级依据。'],
  'GATE-native-rule-scan': [
    '规则扫描与设计稿一致性',
    '重新核对设计输入、扫描指纹和待复核节点，拦截过期或不完整的报告。',
  ],
  'GATE-slice-confirm': ['切图确认状态', '合并时核对切图清单的确认状态，未确认时阻止交付。'],
  'IMG-reconcile': [
    '图片三方对账',
    '对照源码引用、切图清单和实际资源，检查地址冲突、缺图和未使用的切图。',
  ],
  'RN-IMAGE-COVERAGE': [
    '原生图片覆盖',
    '检查可见图片填充是否对应有效切图，源码是否使用该节点的真实图片地址。',
    'native',
  ],
  'DESIGN-GRADIENT': ['渐变还原检查', '检查渐变被纯色覆盖，以及规则矢量背景错误使用图片的情况。'],
  'DESIGN-RADIUS': ['四角圆角检查', '对照设计稿的四个角，检查可静态识别的样式中遗漏或置零的圆角。'],
  'H5-BLOCK-DEPENDENCY': ['页面独立交付', '合并后页面仍依赖区块目录时，要求合入组件和样式。', 'h5'],
  INVALID_ASSET_URL: ['本地图片引用拦截', '写入或检查源码时，拦截无法映射到平台地址的本地图片。'],
  RULES_REPORT_INVALID: [
    '检查报告有效性',
    '检查脚本重试后仍缺失报告、结构不完整或检查范围不一致时拦截。',
  ],
  'DELIVERY-SOURCE': [
    '交付源码与依赖完整性',
    '交付时检查页面入口、空源码、区块依赖和本地引用文件是否完整。',
  ],
  'SLICE-SIZE': ['切图尺寸偏差', '导出像素宽高与节点边界按倍率换算后相差超过 4 像素时告警。'],
  'layout-color': ['实测文字颜色', '对照预览节点的实测文字颜色与预期色值。'],
  'layout-overflow': ['实测内容溢出', '预览时检查指定节点是否出现内容溢出。'],
} as const satisfies Record<string, Definition>;

/** 自动处理按本轮实际采用的节点或文件计数，与违规、误报和纠错学习分开。 */
export const strategies = {
  'SLICE-MERGE': [
    '图片自动合并',
    '将相互重叠的静态图标、插画或蒙版组合整体导出，保留独立的业务文字和交互。',
  ],
  'SLICE-DECORATION': ['装饰文字随图合并', '仅将确认属于插画的装饰字随父图导出。'],
  'SLICE-PARENT': ['合并图复用', '请求已由合并图覆盖的子层时，直接返回已验证的父图。'],
  'SLICE-COVERAGE': [
    '合并图节点覆盖复核',
    '核实父图引用与地址后，消除被覆盖子层的重复渲染或缺失误判。',
  ],
  'SLICE-SHARE': ['相同切图去重', '复用同构列表、相同矢量图形或导出内容一致的切图。'],
  'SLICE-HD': ['小图高清导出', '按设计基准宽换算小图，使用三倍图保留细节。'],
  'SLICE-FALLBACK': ['高清切图降级', '三倍导出不可用时回退到二倍图。'],
  'BG-GEOMETRY': ['背景尺寸与偏移', '按背景与父层边界计算尺寸和偏移，区分父层背景和溢出装饰。'],
  'BG-TRIM': ['背景透明边裁剪', '裁掉透明边并记录裁剪框，用于还原背景位置。', 'h5'],
  'PAINT-GRADIENT': ['原生与 CSS 渐变', '在切图方案中保留可用 CSS 或原生线性渐变组件表达的渐变。'],
  'PAINT-VECTOR': [
    '矢量渐变背景识别',
    '按矢量路径识别矩形、圆角矩形或圆形，优先使用线性渐变组件。',
    'native',
  ],
  'PAINT-SLICE': ['复杂渐变切图兜底', '渐变无法用代码表达且可安全导出时，单独切出背景或蒙层。'],
  'PAINT-ISOLATE': ['渐变与业务内容分离', '复杂渐变包含业务子层时，要求分离背景并保留可编辑内容。'],
  'PAINT-CLIP': ['圆角裁剪规划', '记录设计节点的四角半径与裁剪要求，供背景还原使用。'],
  'NATIVE-IMAGE-URL': [
    '原生网图替换',
    '保存源码时将可解析的本地切图引用改写为已登记的网图。',
    'native',
  ],
  'H5-FONT': ['字体声明补齐', '按实际使用的字族与字重补入缺失的字体声明。', 'h5'],
  'H5-STYLES': ['区块样式合并', '将区块样式依照导入顺序合入页面。', 'h5'],
  'H5-SYNC': ['区块修改同步页面', '可确认对应关系时，将区块修改和页面副本一起保存。', 'h5'],
} as const satisfies Record<string, Definition>;

/** 仅在预览有实测依据时记录，偏差作为提示。 */
export const visualChecks = {
  'UI-TYPE': ['文字排版', '按画板宽度换算字号、行高和字间距，核对字重。忽略混合样式和自动行高。'],
  'UI-SPACING': [
    '元素间距与对齐',
    '在水平或垂直自动布局中核对相邻元素的间距和交叉轴偏移，容差 3 px。',
  ],
  'UI-EFFECT': [
    '阴影、模糊与透明度',
    '核对代码绘制图层的阴影、模糊效果是否存在，以及不透明度和混合模式。',
  ],
  'UI-STROKE': ['边框与描边', '核对矩形的统一描边宽度和实线、虚线样式。'],
  'UI-IMAGE-FIT': ['图片裁剪与缩放', '核对直接使用原图时的填满裁剪和等比完整展示模式。'],
  'UI-WRAP': ['多行换行与截断', '核对设计指定的最大行数、省略处理与多行文本的换行能力。'],
  'UI-RESPONSIVE': ['窄屏自适应', '分别测量 375 px 和 320 px 视口下的页面横向溢出，容差 3 px。'],
  'UI-REGION': [
    '局部截图差异',
    '对比同一节点的局部设计图与运行截图。RGB 平均差超过 24 的采样点占比超过 15% 时提示复核。',
  ],
} as const satisfies Record<string, Definition>;
export type VisualId = keyof typeof visualChecks;

export type CheckId = keyof typeof checks;
export type StrategyId = keyof typeof strategies;
export function applies(definition: Definition, target: RuleTarget) {
  return !definition[2] || (definition[2] === 'h5' ? target === 'h5' : target !== 'h5');
}

export function executionName(id: string) {
  if (Object.hasOwn(strategies, id)) return strategies[id as StrategyId][0];
  if (Object.hasOwn(visualChecks, id)) return visualChecks[id as VisualId][0];
  if (Object.hasOwn(checks, id)) return checks[id as CheckId][0];
}
