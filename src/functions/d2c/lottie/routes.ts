import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import responseData from '@/common/response';
import type { FileService } from '../files/service';
import type { LottieDownloadReporter } from './download';
import { imageRuntime } from './nativeLoader';
import { lottieBodyLimit, lottieRequest, lottieSourcePath, prepareLottieModule } from './import';

type Options = {
  reportLottieDownload?: LottieDownloadReporter;
  files: FileService;
  storage: () => Parameters<typeof prepareLottieModule>[1];
  uploadLimit: () => number;
  proxyUrl?: () => Promise<string>;
};

/** 与普通会话文件路由共享登录、同源和隐私保护，网络和持久上传均在短事务之外。 */
export default async function lottieRoutes(app: FastifyInstance, options: Options) {
  app.post(
    '/sessions/:id/lottie-import',
    { bodyLimit: lottieBodyLimit, config: { privatePayload: true } },
    async (request) => {
      const { id } = z.object({ id: z.string().min(1).max(64) }).parse(request.params);
      const { expectedRevision, ...input } = lottieRequest.parse(request.body);
      const actor = (await request.getUser()).userId;
      const path = lottieSourcePath(input);
      const { target, existing } = await options.files.prepareImport(
        actor,
        id,
        path,
        expectedRevision,
      );
      const { moduleSource, imageCount, archiveUrl, hasWebp } = await prepareLottieModule(
        input,
        options.storage(),
        {
          maxBytes: options.uploadLimit(),
          proxyUrl: await options.proxyUrl?.(),
          onDownloadFailure: (details) =>
            options.reportLottieDownload?.({ ...details, sessionId: id }),
        },
      );
      const helper = imageRuntime(target, imageCount, hasWebp);
      const result = existing
        ? await options.files.update(
            actor,
            id,
            existing.fileId,
            existing.revision,
            moduleSource,
            expectedRevision,
            helper,
          )
        : await options.files.create(
            actor,
            id,
            {
              path,
              content: moduleSource,
              baseFileRevision: expectedRevision,
            },
            helper,
          );
      return responseData.success({
        data: { path, imageCount, archiveUrl, fileRevision: result.fileRevision },
      });
    },
  );
}
