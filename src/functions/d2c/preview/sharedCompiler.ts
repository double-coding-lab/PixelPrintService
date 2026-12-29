import { createHash } from 'node:crypto';
import { editMemory } from '../edit/hotCache';
import { validatePreviewBuildInput, type runPreviewBuild } from './runner';

type Input = Parameters<typeof runPreviewBuild>[0];
type Output = Awaited<ReturnType<typeof runPreviewBuild>>;
export type SessionCompiler = (
  scope: string,
  input: Input,
  metrics?: Record<string, number>,
) => Promise<Output>;
type Flight = { controller: AbortController; result: Promise<Output>; readers: number };

/** 两个入口分别授权后计算相同的范围，后台任务只保存摘要，不保存操作者凭据。 */
export function compilerScope(
  userId: string,
  sessionId: string,
  config: Record<string, unknown>,
  limits: { textFileBytes: number; filesPerSession: number; uploadBytes: number },
) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        userId,
        sessionId,
        config.hash,
        config.resourceRevisionId,
        limits.textFileBytes,
        limits.filesPerSession,
        limits.uploadBytes,
      ]),
    )
    .digest('hex');
}

/** 两个发布流程独立持有产物，避免共享可写的 Buffer。 */
function copy(files: Output) {
  return files.map((file) => ({ ...file, content: Buffer.from(file.content) }));
}

/** 每个服务实例只绑定一个固定模板。相同入口复用进程，实际输入字节一致才共享结果。 */
export function createSharedCompiler(run: SessionCompiler): SessionCompiler {
  const outputs = editMemory<Output>(32 * 1024 * 1024, 16);
  const flights = new Map<string, Flight>();
  return async (scope, input, metrics) => {
    const files = validatePreviewBuildInput(input);
    const { signal, target, entryPath, unit } = input;
    const lane = createHash('sha256')
      .update(JSON.stringify([scope, target, entryPath, unit.outputUnit, unit.outputBase]))
      .digest('hex');
    const hash = createHash('sha256').update(lane);
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    for (const file of files) {
      hash.update(JSON.stringify([file.path, file.content.length])).update(file.content);
    }
    const digest = hash.digest('hex');
    const hit = outputs.get(digest);
    if (hit) {
      if (metrics) metrics.sharedCacheHit = 1;
      return copy(hit);
    }
    let flight = flights.get(digest);
    if (!flight) {
      const controller = new AbortController();
      const result = run(lane, { ...input, files, signal: controller.signal })
        .then((built) => {
          controller.signal.throwIfAborted();
          if (built.length <= 500 && built.some((file) => file.path === 'index.html')) {
            outputs.set(
              digest,
              built,
              built.reduce((sum, file) => sum + file.content.length, 0),
            );
          }
          return built;
        })
        .finally(() => {
          if (flights.get(digest)?.controller === controller) flights.delete(digest);
        });
      flight = { controller, result, readers: 0 };
      flights.set(digest, flight);
    } else if (metrics) metrics.joinedBuild = 1;

    // 一个窗口离开只撤销自己的等待，最后一个等待者退出后才终止底层构建。
    flight.readers++;
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
    try {
      const built = await Promise.race([flight.result, cancelled]);
      signal.throwIfAborted();
      return copy(built);
    } finally {
      signal.removeEventListener('abort', abort);
      if (--flight.readers === 0 && flights.get(digest) === flight) {
        flights.delete(digest);
        flight.controller.abort();
      }
    }
  };
}
