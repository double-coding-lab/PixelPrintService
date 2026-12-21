import { setTimeout as wait } from 'node:timers/promises';
import { z } from 'zod';
import { checkAbort, TextContentError } from './store';

const delays = [250, 500];
const networkCodes = z.enum([
  'ECONNRESET',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);
const httpStatus = z.number().int().min(100).max(599);
export const verificationSchema = z.object({
  phase: z.literal('checkpoint_upload_readback'),
  attempts: z
    .number()
    .int()
    .min(1)
    .max(delays.length + 1),
  elapsedMs: z.number().int().nonnegative(),
  statusCode: httpStatus.optional(),
  networkCode: networkCodes.optional(),
  retryable: z.boolean(),
});
export type VerificationDiagnostic = z.infer<typeof verificationSchema>;

/** Only transport classifications leave the file client. Never retain a URL, body or raw cause. */
export class ContentDownloadError extends TextContentError {
  readonly statusCode?: number;
  readonly networkCode?: z.infer<typeof networkCodes>;
  constructor(error: unknown) {
    super('DOWNLOAD_FAILED');
    if (!(error instanceof Error)) return;
    const cause = error as NodeJS.ErrnoException & {
      stage?: string;
      statusCode?: number;
      reason?: string;
      upstreamStatusCode?: number;
      networkCode?: string;
    };
    if (cause.stage && cause.stage !== 'download') return;
    // The storage adapter maps all unknown failures to 503, including permanent client errors.
    const status = httpStatus.safeParse(
      cause.reason === 'UNAVAILABLE' ? cause.upstreamStatusCode : cause.statusCode,
    );
    if (status.success) this.statusCode = status.data;
    const network = networkCodes.safeParse(
      cause.name === 'TimeoutError' ? 'ETIMEDOUT' : (cause.networkCode ?? cause.code),
    );
    if (network.success) this.networkCode = network.data;
  }
}

/** Retain the public storage code while letting the worker distinguish exhausted transient reads. */
export class CheckpointVerificationError extends TextContentError {
  constructor(readonly verification: VerificationDiagnostic) {
    super('VERIFY_FAILED');
  }
}

/** Retry only the GET of a freshly uploaded immutable checkpoint, never the upload or a historical read. */
export async function verifyCheckpointRead(
  read: () => Promise<Uint8Array>,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const start = performance.now();
  for (let attempt = 0; ; attempt++) {
    checkAbort(signal);
    try {
      return await read();
    } catch (error) {
      checkAbort(signal);
      if (error instanceof TextContentError && error.code !== 'DOWNLOAD_FAILED') throw error;
      const { statusCode, networkCode } =
        error instanceof ContentDownloadError ? error : new ContentDownloadError(error);
      const retryable =
        statusCode === undefined
          ? networkCode !== undefined
          : statusCode === 404 || statusCode >= 500;
      if (!retryable || attempt >= delays.length) {
        throw new CheckpointVerificationError({
          phase: 'checkpoint_upload_readback',
          attempts: attempt + 1,
          elapsedMs: Math.round(performance.now() - start),
          statusCode,
          networkCode,
          retryable,
        });
      }
      await wait(delays[attempt], undefined, { signal });
    }
  }
}
