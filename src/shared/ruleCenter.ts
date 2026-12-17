export type RuleStatus = 'pending' | 'observe' | 'enabled' | 'disabled';
export type RuleTarget = 'h5' | 'rn';
export type RuleMetric = 'centerX' | 'centerY' | 'width' | 'height';
export type RuleEntry = {
  id: string;
  name: string;
  source: 'builtin' | 'learned';
  kind: 'soft' | 'hard';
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
  stats?: { checks: number; hits: number; reports: number; latest: string };
};
export type RuleEvidence = {
  id: string;
  mode?: 'enabled' | 'observe';
  result:
    | 'applied'
    | 'passed'
    | 'failed'
    | 'warning'
    | 'skipped'
    | 'hit'
    | 'reviewed'
    | 'unmeasured';
  node?: string;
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
