import { lstat, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Remove completed npm Git workspaces before cache upload, retaining downloaded tarballs. */
export async function cleanCiNpmTemporary(root, env = process.env) {
  if (!['true', '1'].includes(env.CI) && env.GITLAB_CI !== 'true') return;
  const started = Date.now();
  // Never traverse a cache root redirected outside the project.
  for (const relative of ['.npm', '.npm/_cacache']) {
    try {
      const entry = await lstat(path.join(root, relative));
      if (!entry.isDirectory() || entry.isSymbolicLink()) return;
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
  }
  await rm(path.join(root, '.npm/_cacache/tmp'), { recursive: true, force: true });
  console.log('[ci:cache:trim] ' + JSON.stringify({ elapsedMs: Date.now() - started }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  cleanCiNpmTemporary(fileURLToPath(new URL('../', import.meta.url))).catch(() => {
    console.error('[ci:cache:error] npm 临时缓存清理失败');
    process.exitCode = 1;
  });
}
