import { lookup } from 'node:dns';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { ProxyAgent, request as proxyRequest } from 'undici';
import ipaddr from 'ipaddr.js';
import { SessionError } from '../session/access';

export type LottieDownloadFailure = {
  stage: 'animation' | 'image';
  host: string;
  elapsedMs: number;
  errorCode: string;
  httpStatus?: number;
};

export type LottieDownloadReporter = (
  failure: LottieDownloadFailure & { sessionId: string; runId?: string },
) => void;

/** 只记录系统错误码，不读取上游响应正文、错误文本或带签名的资源路径。 */
function downloadErrorCode(error: unknown, signal: AbortSignal) {
  if (signal.aborted) return signal.reason?.name === 'TimeoutError' ? 'ETIMEDOUT' : 'ABORT_ERR';
  if (error instanceof SessionError) return error.reason;
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,79}$/.test(code) ? code : 'DOWNLOAD_ERROR';
}

const invalid = () =>
  new SessionError(422, 'LOTTIE_REMOTE_URL', '动画和图片地址须为公网 HTTP(S) 地址');

/** 仅接收公网单播地址。IPv6 限定全球单播前缀，并排除映射和专用地址段。 */
function publicAddress(address: string) {
  const parsed = ipaddr.parse(address);
  return (
    parsed.range() === 'unicast' &&
    (parsed.kind() === 'ipv4' || (parsed.toByteArray()[0] & 0xe0) === 0x20)
  );
}

/** 解析单跳 URL；每次跳转都重新经过地址检查。 */
export function remoteUrl(value: string, base?: URL) {
  try {
    const url = new URL(value, base);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      url.port ||
      url.username ||
      url.password ||
      (isIP(host)
        ? !publicAddress(host)
        : !host.includes('.') || /(?:^|\.)(localhost|local)\.?$/i.test(host))
    )
      throw invalid();
    url.hash = '';
    return url;
  } catch {
    throw invalid();
  }
}

/** 直连经过验证的 DNS 结果；不转发身份、Cookie、代理环境或上游错误正文。 */
export async function downloadLottieResource(
  value: string,
  limit: number,
  deadline?: AbortSignal,
  onFailure?: (failure: Omit<LottieDownloadFailure, 'stage'>) => void,
  proxyUrl?: string,
) {
  const started = performance.now();
  let httpStatus: number | undefined;
  let url = remoteUrl(value);
  const timeout = AbortSignal.timeout(15000);
  const signal = deadline ? AbortSignal.any([deadline, timeout]) : timeout;
  let proxy: ProxyAgent | undefined;
  try {
    for (let hop = 0; ; hop++) {
      httpStatus = undefined;
      const get = url.protocol === 'https:' ? httpsRequest : httpRequest;
      // 代理仅用于固定的 HTTPS CDN。每次跳转重新校验，直连 DNS 校验失败时禁止转发。
      const canRetry =
        proxyUrl &&
        url.protocol === 'https:' &&
        ['images3.c-ctrip.com', 'file.c-ctrip.com'].includes(url.hostname);
      const connect = new AbortController();
      const directSignal = canRetry ? AbortSignal.any([signal, connect.signal]) : signal;
      let verified = false;
      const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
        const request = get(
          url,
          {
            agent: false,
            signal: directSignal,
            lookup(host, options, done) {
              lookup(host, { all: true, verbatim: false }, (err, addresses) => {
                if (
                  err ||
                  !addresses.length ||
                  addresses.some((item) => !publicAddress(item.address))
                ) {
                  done(err ?? invalid(), '', 0);
                  return;
                }
                verified = true;
                const first = addresses[0];
                done(null, options.all ? addresses : first.address, first.family);
              });
            },
          },
          resolve,
        );
        // 收到响应头后沿用整次下载的时间预算，避免截断较大动画。
        if (canRetry) {
          const timer = setTimeout(() => connect.abort(), 4000);
          request.once('response', () => clearTimeout(timer));
          request.once('error', () => clearTimeout(timer));
        }
        request.once('error', reject);
        request.end();
      }).catch(async (error) => {
        if (
          !canRetry ||
          !verified ||
          signal.aborted ||
          (!directSignal.aborted &&
            !['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH'].includes(
              error?.code,
            ))
        )
          throw error;
        proxy ??= new ProxyAgent(proxyUrl);
        const result = await proxyRequest(url, { dispatcher: proxy, method: 'GET', signal });
        return { statusCode: result.statusCode, headers: result.headers, body: result.body };
      });
      const body = 'body' in response ? response.body : response;
      try {
        const status = response.statusCode;
        httpStatus = status;
        if (status && [301, 302, 303, 307, 308].includes(status) && response.headers.location) {
          const location = response.headers.location;
          if (typeof location !== 'string') throw invalid();
          const next = remoteUrl(location, url);
          if (hop === 3) throw Object.assign(new Error(), { code: 'TOO_MANY_REDIRECTS' });
          url = next;
          continue;
        }
        if (status !== 200) throw Object.assign(new Error(), { code: 'HTTP_STATUS' });
        const tooLarge = () =>
          new SessionError(413, 'LOTTIE_SIZE_LIMIT', '动画或图片超过导入大小限制');
        if (Number(response.headers['content-length']) > limit) throw tooLarge();
        let size = 0;
        const parts: Buffer[] = [];
        for await (const chunk of body) {
          const part = Buffer.from(chunk);
          size += part.length;
          if (size > limit) throw tooLarge();
          parts.push(part);
        }
        return { bytes: Buffer.concat(parts, size), url: url.href };
      } finally {
        body.destroy();
      }
    }
  } catch (error) {
    const failure = {
      host: url.hostname,
      elapsedMs: Math.round(performance.now() - started),
      errorCode: downloadErrorCode(error, signal),
      ...(httpStatus === undefined ? {} : { httpStatus }),
    };
    try {
      onFailure?.(failure);
    } catch {
      // 诊断上报异常不能覆盖原始下载结果。
    }
    if (error instanceof SessionError) throw error;
    throw new SessionError(
      422,
      'LOTTIE_DOWNLOAD_FAILED',
      '下载动画或图片失败，请确认链接可公开访问，或上传本地文件',
    );
  } finally {
    await proxy?.destroy();
  }
}
