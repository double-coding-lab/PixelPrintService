import { imageRuntime, imageRuntimePath } from './nativeLoader';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { GenerationTools } from '../run/types';
import { SessionError } from '../session/access';
import { assertArtifactPath } from '../utils/paths';
import { resolveWorkspaceReadPath } from '../utils/readPath';
import type { LottieSource, prepareLottieModule } from './import';

type ImportArgs = Parameters<NonNullable<GenerationTools['importLottie']>>[0];
type Actions = {
  target: import('../utils/targets').PixelPrintTarget;
  workspace: string;
  limit: number;
  assertLease: () => Promise<void>;
  prepare: (source: LottieSource) => ReturnType<typeof prepareLottieModule>;
  write: (path: string, content: string) => Promise<{ changed: boolean; replaced: boolean }>;
};

/** 以常见页面目录示例，调用方按页面适配路径、容器和播放要求。 */
export function playbackExample(
  target: Actions['target'],
  modulePath: string,
  images: number,
  hasWebp = images > 0,
) {
  const src = '../../' + modulePath;
  const helper = '../../' + imageRuntimePath;
  if (target === 'h5') {
    const loader = hasWebp
      ? `import('${src}').then(async m => ({ default: await selectLottieImages(m.default) }))`
      : `import('${src}')`;
    const setup = hasWebp ? `import { selectLottieImages } from '${helper}';\n` : '';

    return (
      setup +
      `优先复用项目 LottieAsync，缺少时用 lottie-web/build/player/lottie_light 封装。\n<div className="animation"><LottieAsync jsonLoader={() => ${loader}} options={{loop:true, autoplay:true}} /></div>`
    );
  }
  const shared = images
    ? `import { selectLottieImages, loadLottieForNative } from '${helper}';\n`
    : '';
  let example =
    shared +
    `import LottieView from 'lottie-react-native';\nimport animation from '${src}';\n<LottieView source={${images ? 'source' : 'animation'}} style={styles.animation} autoPlay loop />`;
  if (images)
    example +=
      '\nWeb 使用 await selectLottieImages(animation)，原生端使用 await loadLottieForNative(animation, signal, Image)，Image 从 react-native 引入，等待 source 就绪后再挂载。';

  return example;
}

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
      playback,
      imageCount,
      hasWebp,
      archiveUrl,
    } = await actions.prepare(source);
    await actions.assertLease();
    const runtime = imageRuntime(actions.target, imageCount, hasWebp);
    if (runtime) {
      await actions.write(runtime.path, runtime.content);
      await actions.assertLease();
    }
    const change = await actions.write(modulePath, moduleSource);
    return JSON.stringify({
      ok: true,
      path: modulePath,
      imageCount,
      archiveUrl,
      ...change,
      playback,
      ...(runtime ? { imageRuntime: runtime.path } : {}),
      example: playbackExample(actions.target, modulePath, imageCount, hasWebp),
      guidance:
        '按页面调整相对路径并沿用原容器尺寸。直接用组件和本地 JS，勿手写播放器或改引原 JSON。局部替换在同次 inspect_preview 传 animation.selector 核对画面变化。',
    });
  } catch (error) {
    if (error instanceof SessionError && error.statusCode < 500)
      return JSON.stringify({ ok: false, message: error.message });
    throw error;
  }
}
