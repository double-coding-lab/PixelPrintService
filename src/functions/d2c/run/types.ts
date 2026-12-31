import type { FileEdit } from './editFile';
import type { PreviewInspectionOptions } from '../preview/interaction';
import type { NativeRuleScanResult } from './ruleScan/index';

/** 持久图片只保存会话内身份；capture 由预览解析器处理，不接受外部 URL。 */
export type StoredImageReference = { sessionId?: string } & (
  | { attachmentId: string; captureId?: never }
  | { captureId: string; attachmentId?: never }
);
export type StoredImageBlock = { type: 'input_image' } & StoredImageReference;
export type StoredTextBlock = {
  type: 'input_text' | 'output_text';
  text: string;
  annotations?: unknown[];
  providerData?: Record<string, unknown>;
};

/** 已存储的文本和图片引用历史；不持久化模型请求的 data URI。 */
export type StoredAgentMessage =
  | {
      type?: 'message';
      role: 'user' | 'assistant';
      content: string | Array<StoredTextBlock | StoredImageBlock>;
      status?: 'completed' | 'in_progress' | 'incomplete';
      id?: string;
      reasoningContent?: string;
      providerData?: Record<string, unknown>;
    }
  | {
      type: 'function_call';
      callId: string;
      name: string;
      arguments: string;
      status?: 'completed' | 'in_progress' | 'incomplete';
      id?: string;
      namespace?: string | null;
      caller?: { type: string };
      reasoningContent?: string;
      providerData?: Record<string, unknown>;
    }
  | {
      type: 'function_call_result';
      callId: string;
      name?: string;
      status: 'completed' | 'in_progress' | 'incomplete';
      output: string | { type: 'text'; text: string } | Array<{ type: 'input_text'; text: string }>;
      id?: string;
      namespace?: string | null;
      caller?: { type: string };
      providerData?: Record<string, unknown>;
    };

export type AgentRecord = {
  streamId?: string;
  kind: 'message' | 'tool_call' | 'tool_result';
  sdkItem: Record<string, unknown>;
  text?: string;
  name?: string;
  callId?: string;
};

export type SliceDesign = {
  figmaUrl: string;
  baseUrl?: string;
  names?: Record<string, string>;
};

/** 文件与脚本能力由执行器提供，执行内核不持有数据库连接或 Figma 凭据。 */
export interface GenerationTools {
  /** 仅平台编排读取；不注册成模型工具。 */
  acceptanceSnapshot?(): Promise<
    import('./agent/acceptanceController').AcceptanceSnapshot | undefined
  >;
  /** 由主 Agent 导入用户指定的动画；工具回执只包含定位与数量。 */
  importLottie?(source: { url?: string; path?: string; name?: string }): Promise<string>;
  /** 平台子任务记录委派时目标，后续变化不能静默替换正在处理的设计稿。 */
  figmaTarget?(): Promise<string | undefined>;
  /** 服务端固定输入摘要，用于子任务恢复失效判断，不注册为模型工具。 */
  subagentContext?(role?: string): Promise<string>;
  /** 本轮统一的目录与合并约定，只由平台生成。 */
  outputPlan?: string;
  /** 按已读文件摘要精确替换一个片段，权限与完整写入相同。 */
  edit?(
    relative: string,
    oldText: string,
    newText: string,
    expectedSha256: string,
  ): Promise<string>;
  /** 同一文件的多个片段共用版本、写权限和一次保存。 */
  editMany?(relative: string, edits: FileEdit[], expectedSha256: string): Promise<string>;
  /** 构建 outputPlan 时的清单，只供首轮定位使用。 */
  initialFiles?: readonly string[];
  list(): Promise<string[]>;
  read(
    relative: string,
    resource: boolean,
    offset?: number,
    length?: number,
    maxBytes?: number,
  ): Promise<string>;
  write(relative: string, content: string): Promise<string>;
  remove(relative: string): Promise<string>;
  figma(
    command: string,
    args: {
      figmaUrl?: string;
      bindSession?: boolean;
      rootNodeId?: string;
      nodeId?: string;
      depth?: number;
      filename?: string;
      format?: string;
      scale?: number;
      decorativeTextNodeId?: string;
      subtree?: boolean;
      offset?: number;
      limit?: number;
    },
    scope?: { figmaUrl: string | null; blockOnly?: boolean },
  ): Promise<string>;
  /** scope仅由平台委派注入，模型工具不暴露此参数；merge始终完整验收。 */
  rules(
    relative: string,
    mode: 'block' | 'merge',
    scope?: {
      rootNodeId?: string;
      figmaUrl?: string | null;
      userDesignUrls?: readonly string[];
      recoverMissingReference?: boolean;
    },
  ): Promise<string>;
  /** 本轮实际保存的产物是否全部源自指定区块，供主 Agent 分派规则工具。 */
  onlyWroteBlock?(directory: string): Promise<boolean>;
  /** 仅证明当前单节点修改和整页检查关系，不改变整页验收状态。 */
  localCopyEvidence?(
    entry: string,
  ): Promise<{ change: import('./ruleScan/copyEdit').CopyChange; historical: number } | undefined>;
  /** 同修订的规则失败说明，供最终结论与下一步补验使用。 */
  localRuleIssue?(entry: string): Promise<string | undefined>;
  localRulesPassed?(entry: string, requireMerge?: boolean): Promise<boolean>;
  /** 仅从本轮已保存文件确定唯一页面及是否具备绑定主稿。 */
  localPreviewTarget?(): Promise<
    { entry: string; design: boolean; needsPageMerge?: boolean } | undefined
  >;
  localSelfCheckEligible?(): Promise<boolean>;
  /** 当前轮次仅修改一个真实区块时返回其目录，页面及多区块修改保持原范围。 */
  localRuleDirectory?(): Promise<string | undefined>;
  /** 仅计算绑定设计稿规则报告；保存由调用方沿用既有写权限和租约事务。 */
  scanRules?(relative: string, nodeId?: string): Promise<NativeRuleScanResult>;
  slices(
    slug: string,
    options?: Omit<SliceDesign, 'figmaUrl'> & { figmaUrl?: string; rootNodeId?: string },
  ): Promise<string>;
  /** 当前会话预览和实际截图；测试或未装配环境可省略，不影响文本工具。 */
  preview?: {
    /** 已有自动编译的有界失败诊断；只读查询，不创建构建，同一失败只返回一次。 */
    feedback?(): Promise<string | undefined>;
    build(entryPath?: string): Promise<string>;
    inspect(entryPath?: string, options?: PreviewInspectionOptions): Promise<string>;
    needsInspection(): Promise<boolean>;
    inspectionIssue?(entry: string): string | undefined;
    minimum?(entry: string): import('../preview/editAcceptance').EditMinimum | undefined;
    latestPassingCapture?():
      | { revision?: number; entry: string; page: boolean; interaction: boolean }
      | undefined;
  };
}
