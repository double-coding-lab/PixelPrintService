import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { GenerationTools } from '../run/types';
import { SessionError } from '../session/access';
import { assertArtifactPath } from '../utils/paths';
import { resolveWorkspaceReadPath } from '../utils/readPath';
import type { LottieSource, prepareLottieModule } from './import';

type ImportArgs = Parameters<NonNullable<GenerationTools['importLottie']>>[0];
type Actions = {
  workspace: string;
  limit: number;
  assertLease: () => Promise<void>;
  prepare: (source: LottieSource) => ReturnType<typeof prepareLottieModule>;
  write: (path: string, content: string) => Promise<{ changed: boolean; replaced: boolean }>;
};

/** 从会话工作目录或远程地址导入，二进制内容留在工具内，模型只收到稳定的资源定位。 */
export async function importWorkspaceAnimation(args: ImportArgs, actions: Actions) {
  await actions.assertLease();
  if (!!args.url === !!args.path)
    return JSON.stringify({ ok: false, message: '请选择一个动画 URL 或当前会话中的文件路径。' });
  let source: LottieSource = { url: args.url, name: args.name };
  if (args.path) {
    if (!/\.(json|js|zip)$/i.test(args.path))
      return JSON.stringify({ ok: false, message: '动画文件支持 JSON、JS 和 ZIP。' });
    let file;
    try {
      const relative = assertArtifactPath(args.path);
      file = await fs.open(await resolveWorkspaceReadPath(actions.workspace, relative), 'r');
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > Math.min(actions.limit, 10 * 1024 * 1024))
        return JSON.stringify({ ok: false, message: '动画文件不可读取或超过上传大小限制。' });
      source = {
        fileName: path.basename(relative),
        fileBase64: (await file.readFile()).toString('base64'),
        name: args.name,
      };
    } catch {
      return JSON.stringify({
        ok: false,
        message: '请从当前会话的源码与资源中选择可读取的动画文件。',
      });
    } finally {
      await file?.close();
    }
  }
  try {
    const {
      path: modulePath,
      moduleSource,
      imageCount,
      archiveUrl,
    } = await actions.prepare(source);
    await actions.assertLease();
    const change = await actions.write(modulePath, moduleSource);
    return JSON.stringify({ ok: true, path: modulePath, imageCount, archiveUrl, ...change });
  } catch (error) {
    if (error instanceof SessionError && error.statusCode < 500)
      return JSON.stringify({ ok: false, message: error.message });
    throw error;
  }
}
