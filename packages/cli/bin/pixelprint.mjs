#!/usr/bin/env node
import { main } from '../lib/main.mjs';
import * as tls from 'node:tls';
// 保留系统与Node根证书，兼容自部署服务的可信证书。
if (
  typeof tls.setDefaultCACertificates === 'function' &&
  typeof tls.getCACertificates === 'function'
)
  tls.setDefaultCACertificates([
    ...tls.getCACertificates('default'),
    ...tls.getCACertificates('system'),
  ]);
const controller = new AbortController();
process.once('SIGINT', () => controller.abort());
process.once('SIGTERM', () => controller.abort());
try {
  process.exitCode = await main(process.argv.slice(2), { signal: controller.signal });
} catch (error) {
  if (controller.signal.aborted) {
    console.error('已退出本地等待；平台任务继续执行。');
    process.exitCode = 130;
  } else {
    console.error(error?.message || '命令执行失败');
    process.exitCode = error?.exitCode || 1;
  }
}
