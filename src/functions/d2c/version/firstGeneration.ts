import { isLottieModulePath } from '../../../shared/lottieModule';

// Reserved server request ID. Manual version IDs cannot contain a colon.
export const FIRST_GENERATION_REQUEST_ID = 'auto:first-generation:v1';

const pageSource = /\.(?:[cm]?[jt]sx?|html|vue|svelte)$/i;
export const FIRST_GENERATION_SOURCE = 'auto:first-generation:source';

export function isPageSource(path: unknown) {
  return (
    typeof path === 'string' &&
    pageSource.test(path) &&
    !isLottieModulePath(path) &&
    !/\.d\.[cm]?ts$/i.test(path)
  );
}

/** 已有作品只在有本系统记录的首次生成写入后，才可作为未完成生成继续交付。 */
export function generationOrigin(
  files: readonly { kind: string | null; path: string | null }[],
  entries: readonly {
    kind?: string | null;
    messageId?: string | null;
    displayPayload?: Record<string, unknown> | null;
  }[],
): 'empty' | 'started' | 'existing' {
  if (entries.some((e) => e.kind === 'file_changed' && e.messageId === FIRST_GENERATION_SOURCE))
    return 'started';
  if (
    files.some((f) => f.kind === 'source' && isPageSource(f.path)) ||
    entries.some((e) => e.kind === 'file_changed' && isPageSource(e.displayPayload?.path))
  )
    return 'existing';
  return 'empty';
}

export function completedFirstGeneration(input: {
  origin: ReturnType<typeof generationOrigin>;
  wroteSource: boolean;
  generationRequired: boolean;
  resumed: boolean;
  validation: { status: string; sourceFiles: number };
}) {
  if (input.validation.status !== 'passed' || input.validation.sourceFiles < 1) return false;
  if (input.origin === 'empty') return input.wroteSource;
  return (
    input.origin === 'started' && input.generationRequired && (input.wroteSource || input.resumed)
  );
}

/** 服务端自动快照请求；保留旧首次生成标识供历史版本恢复。 */
export function automaticVersionRequest(requestId: string | null | undefined) {
  return (
    requestId === FIRST_GENERATION_REQUEST_ID ||
    Boolean(
      requestId?.startsWith('auto:run:') ||
        requestId?.startsWith('auto:before:') ||
        requestId?.startsWith('auto:baseline:'),
    )
  );
}

/** 消息发送前的私有基线只供历史分支使用。 */
export function beforeMessageVersion(requestId: string | null | undefined) {
  return Boolean(requestId?.startsWith('auto:before:') || requestId?.startsWith('auto:baseline:'));
}

export type VersionChatContext = {
  throughSeq: number;
  boundary: 'before' | 'after';
  messageId?: string;
  runId?: string;
  figmaUrl: string | null;
};

/** 公开给有权会话的分支定位；历史设计地址仍只保存在私有配置。 */
export function versionChatContext(config: Record<string, unknown> | null) {
  const context = config?.chatContext as VersionChatContext | undefined;
  if (
    !context ||
    !Number.isSafeInteger(context.throughSeq) ||
    context.throughSeq < 0 ||
    !['before', 'after'].includes(context.boundary)
  )
    return undefined;
  return {
    throughSeq: context.throughSeq,
    boundary: context.boundary,
    ...(typeof context.messageId === 'string' ? { messageId: context.messageId } : {}),
    ...(typeof context.runId === 'string' ? { runId: context.runId } : {}),
  };
}
