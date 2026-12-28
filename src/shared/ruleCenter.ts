export type RuleStatus = 'pending' | 'observe' | 'enabled' | 'disabled';
export type RuleTarget = 'h5' | 'rn';
export type RuleMetric = 'centerX' | 'centerY' | 'width' | 'height';
export const ruleCategories = {
  visual: 'UI 视觉还原',
  structure: '代码质量与内容结构',
  assets: '图片资源管理',
  delivery: '工程合并与交付',
  reliability: '平台执行保障',
} as const;
export type RuleCategory = keyof typeof ruleCategories;

export type RuleEntry = {
  category: RuleCategory;
  id: string;
  name: string;
  source: 'builtin' | 'learned';
  kind: 'soft' | 'hard' | 'automatic';
  status: RuleStatus;
  descriptions: Partial<Record<RuleTarget, string>>;
  action: string;
  revision: string;
  scope?: string;
  scopeName?: string;
  canManage?: boolean;
  updated?: string;
  samples?: number;
  history?: { status: RuleStatus; at: string; reason: string; automatic?: boolean }[];
  byTarget?: Partial<Record<RuleTarget, { checks: number; hits: number; latest: string }>>;
  stats?: { checks: number; hits: number; reports: number; latest: string };
};
export type RuleEvidence = {
  id: string;
  mode?: 'enabled' | 'observe';
  result:
    | 'matched'
    | 'applied'
    | 'passed'
    | 'failed'
    | 'warning'
    | 'skipped'
    | 'hit'
    | 'reviewed'
    | 'unmeasured';
  node?: string;
  detail?: string;
  constraint?: string;
  expected?: number;
  actual?: number;
  revision?: string;
};
export type RuleDirectory = { rules: RuleEntry[]; unavailable: boolean };
export const ruleStages = {
  block: '区块规则检查',
  merge: '页面合并检查',
  baseline: '布局基准读取',
  layout: '浏览器布局检查',
  probe: '视觉样式采集',
  narrow: '窄屏测量',
  visual: '设计与预览比对',
  review: '后台误报复核',
} as const;
export type RuleStage = keyof typeof ruleStages;
export type RuleCosts = {
  stages: Partial<Record<RuleStage, { calls: number; totalMs: number; maxMs: number }>>;
  limited: number;
};
export type RuleRun = {
  learning?: {
    costs?: RuleCosts;
    audits?: string[];
    reason: string;
    rules: string[];
    changes: string[];
    checks: number;
    hits: number;
  };
  target: RuleTarget;
  resource: string;
  counts?: Record<string, { checks: number; hits: number }>;
  events: RuleEvidence[];
  reported: string[];
};

export type RuleRejections = {
  items: {
    ruleId: string;
    runId: string;
    createdAt: string;
    revision?: string;
    reason: string;
    changes: string[];
    workspaceId?: string;
    sessionId?: string;
  }[];
  next: string | null;
};
