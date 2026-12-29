/** 日期按轮次创建日（UTC）计算，起止日均包含。分组代号只能缩小本人范围。 */
export interface DesignUsageFilter {
  from?: string;
  to?: string;
  group?: string;
}

export const usageViews = ['rows', 'daily', 'workspaces', 'targets', 'channels', 'tasks'] as const;
export type DesignUsageView = (typeof usageViews)[number];

/** 只累计已上报的部分，null 表示没有可用样本。 */
export interface DesignUsageMetrics {
  completedRequests: number | null;
  failedRequests: number | null;
  successRate: number | null;
  firstChunkSamples: number;
  averageFirstChunkMs: number | null;
  cacheInputTokens: number | null;
  cacheHitRate: number | null;
}

export interface DesignUsageTotals extends DesignUsageMetrics {
  sessionCount: number;
  taskCount: number;
  runCount: number;
  inputTokens: number | null;
  outputTokens: number | null;
  complete: boolean;
}

export interface DesignUsageGroup {
  reference: string;
  displayName: string;
}

export interface DesignUsageRow extends DesignUsageGroup, DesignUsageTotals {}

export interface DesignUsageChannel extends DesignUsageGroup, DesignUsageMetrics {
  source: 'platform' | 'user';
  model: string;
}

export interface DesignUsageTask extends DesignUsageRow {
  design: string;
  workspace: string;
  target: string;
  channels: string[];
  firstDay: string | null;
  lastDay: string | null;
  lastStatus: string | null;
}

export interface DesignUsageReport {
  filter: DesignUsageFilter;
  rows: DesignUsageRow[];
  daily: DesignUsageRow[];
  workspaces: DesignUsageRow[];
  targets: DesignUsageRow[];
  channels: DesignUsageChannel[];
  tasks: DesignUsageTask[];
  totals: DesignUsageTotals;
  runLimit: number;
  truncated: boolean;
}
