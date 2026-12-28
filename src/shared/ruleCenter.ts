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
export type RuleRun = {
  learning?: {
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
