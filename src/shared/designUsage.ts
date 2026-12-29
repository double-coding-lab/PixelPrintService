/** 只累计已上报的部分，null 表示没有可用样本。 */
export interface DesignUsageTotals {
  sessionCount: number;
  taskCount: number;
  runCount: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheInputTokens: number | null;
  cacheHitRate: number | null;
  complete: boolean;
}

export interface DesignUsageRow extends DesignUsageTotals {
  reference: string;
  displayName: string;
}

export interface DesignUsageReport {
  rows: DesignUsageRow[];
  totals: DesignUsageTotals;
  runLimit: number;
  truncated: boolean;
}
