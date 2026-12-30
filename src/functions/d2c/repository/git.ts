import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { SessionError } from '../session/access';
import { assertArtifactPath } from '../utils/paths';
import { participates } from '../preview/sourcePaths';

const fail = (message: string, status = 422) =>
  new SessionError(status, 'REPOSITORY_ERROR', message);
const branch = z
  .string()
  .trim()
  .max(200)
  .regex(/^(?!-)(?!.*(?:\.\.|\/\.|\/\/|\.lock(?:\/|$)))[\p{L}\p{N}_.\/-]+$/u)
  .refine((v) => !v.startsWith('.') && !/[./]$/.test(v) && v !== 'HEAD');
export const connection = z
  .object({
    url: z
      .string()
      .trim()
      .max(512)
      .regex(
        /^https:\/\/(?:gitlab\.com\/(?:[\w-][\w.-]*\/)+|(?:github|gitee)\.com\/[\w-][\w.-]*\/)[\w-][\w.-]*$/,
      )
      .transform((v) => v.replace(/\.git$/, '') + '.git'),
    username: z
      .string()
      .trim()
      .max(128)
      .regex(/^[\w@.+-]*$/)
      .default(''),
    token: z
      .string()
      .max(512)
      .regex(/^[\x21-\x7e]*$/)
      .default(''),
    root: z
      .string()
      .trim()
      .max(400)
      .transform((s) => s.replace(/\/$/, ''))
      .default(''),
    branch: z.union([z.literal(''), branch]).default(''),
    newBranch: z.union([z.literal(''), branch]).default(''),
  })
  .strict();
type Input = z.infer<typeof connection>;
export type Binding = { url: string; branch: string; root: string; sha: string };
const max = 32 * 1024 * 1024;

/** Fixed HTTPS origins, no checkout, hooks, persisted credentials or caller Git configuration. */
async function isolated<T>(
  input: Input,
  fn: (git: (args: string[], stdin?: Buffer) => Promise<Buffer>, prefix: string) => Promise<T>,
) {
  const prefix = input.root ? input.root + '/' : '';
  safe(prefix + 'file');
  const cwd = await mkdtemp(join(tmpdir(), 'pp-git-'));
  const signal = AbortSignal.timeout(90000);
  try {
    const git = (args: string[], stdin?: Buffer) =>
      new Promise<Buffer>((resolve, reject) => {
        const remote = ['fetch', 'push', 'ls-remote'].includes(args[0]);
        const child = spawn(
          'git',
          [
            '-c',
            'core.hooksPath=/dev/null',
            '-c',
            'http.followRedirects=false',
            '-c',
            'credential.helper=!f() { if [ "$1" = get ]; then printf "username=%s\\npassword=%s\\n" "$PP_USER" "$PP_KEY"; fi; }; f',
            ...args,
          ],
          {
            cwd,
            signal,
            env: {
              PATH: process.env.PATH,
              HOME: cwd,
              GIT_CONFIG_NOSYSTEM: '1',
              GIT_CONFIG_GLOBAL: '/dev/null',
              GIT_TERMINAL_PROMPT: '0',
              GIT_ALLOW_PROTOCOL: 'https',
              GIT_AUTHOR_NAME: 'PixelPrint',
              GIT_COMMITTER_NAME: 'PixelPrint',
              GIT_AUTHOR_EMAIL: 'pixelprint@users.noreply.local',
              GIT_COMMITTER_EMAIL: 'pixelprint@users.noreply.local',
              ...(remote && input.token
                ? { PP_USER: input.username || 'oauth2', PP_KEY: input.token }
                : {}),
            },
          },
        );
        const chunks: Buffer[] = [];
        let size = 0;
        child.on('error', () => reject(fail('Git 不可用或已超时，请检查服务环境', 503)));
        child.stderr.resume();
        child.stdin.on('error', () => {});
        child.stdin.end(stdin);
        child.stdout.on('data', (b: Buffer) => {
          size += b.length;
          if (size > max) child.kill();
          else chunks.push(b);
        });
        child.on('close', (code) =>
          code === 0 && size <= max
            ? resolve(Buffer.concat(chunks))
            : reject(
                fail(
                  args[0] === 'push'
                    ? '推送未确认，请先检查远端提交、分支保护和写权限'
                    : '无法读取仓库，请检查地址、分支、令牌权限和项目大小',
                ),
              ),
        );
      });
    await git(['init', '--bare', '--quiet']);
    return await fn(git, prefix);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
function safe(path: string) {
  try {
    if (assertArtifactPath(path) === path && !/[\x00-\x1f\\:]/.test(path) && !path.startsWith('-'))
      return;
  } catch {}
  throw fail('仓库路径不合法或含隐藏目录');
}

/** Use the same source and private-path exclusions for discovery and import. */
function importable(path: string) {
  return (
    participates({ kind: 'source', path }) &&
    !path
      .split('/')
      .some(
        (part) =>
          part.startsWith('.') ||
          /^(env|secrets?|credentials?|private[-_]?key|tokens?|passwords?)([._-]|$)/i.test(part),
      )
  );
}

/** Only offer refs accepted by the import path. Keep the head for a later consistency check. */
function branchHeads(refs: string) {
  const heads = refs.split('\n').flatMap((line) => {
    const match = /^([a-f0-9]+)\trefs\/heads\/(.+)$/.exec(line);
    return match && branch.safeParse(match[2]).success ? [{ branch: match[2], sha: match[1] }] : [];
  });
  if (!heads.length) throw fail('没有可导入的分支，请先向仓库推送代码');
  return { heads, defaultBranch: refs.match(/^ref: refs\/heads\/(.+)\tHEAD/m)?.[1] };
}

/** Listing does not depend on the current branch still existing or having a valid tree. */
export async function repositoryBranches(raw: Input) {
  const input = connection.parse(raw);
  return isolated(input, async (git) =>
    branchHeads(
      (await git(['ls-remote', '--symref', input.url, 'HEAD', 'refs/heads/*'])).toString(),
    ),
  );
}

/** Inspect one branch without checking out files or creating remote refs. */
export async function repositorySources(raw: Input) {
  const input = connection.parse(raw);
  return isolated(input, async (git) => {
    const refs = (
      await git(['ls-remote', '--symref', input.url, 'HEAD', 'refs/heads/*'])
    ).toString();
    const { heads, defaultBranch } = branchHeads(refs);
    const branches = heads.map((head) => head.branch);
    const selected =
      input.branch ||
      (defaultBranch && branches.includes(defaultBranch) ? defaultBranch : branches[0]);
    if (!branches.includes(selected)) throw fail('分支不存在，请重新加载仓库');
    await git([
      'fetch',
      '--depth=1',
      '--filter=blob:none',
      '--no-tags',
      '--quiet',
      input.url,
      'refs/heads/' + selected,
    ]);
    const tree = await git(['ls-tree', '-rz', 'FETCH_HEAD']);
    const directories = new Set<string>();
    for (const row of tree.toString().split('\0')) {
      const path = /^100(?:644|755) blob [a-f0-9]+\t(.+\.[jt]sx)$/.exec(row)?.[1];
      if (!path || !importable(path)) continue;
      try {
        safe(path);
      } catch {
        continue;
      }
      let dir = '';
      directories.add(dir);
      for (const segment of path.split('/').slice(0, -1)) {
        dir = dir ? dir + '/' + segment : segment;
        if (dir.length > 400) break;
        directories.add(dir);
      }
      if (directories.size > 10000) throw fail('可选目录过多，请缩小仓库范围');
    }
    return { branches, defaultBranch, branch: selected, directories: [...directories].sort() };
  });
}

/** Read a branch snapshot, or construct one commit only after a matching review. */
export async function repository(
  raw: Input,
  delivery?: {
    files: Map<string, Buffer>;
    plan?: string;
    reviewScope?: [string, string, number];
    beforePush: () => Promise<void>;
    expected?: string;
    message: string;
  },
) {
  const input = connection.parse(raw);
  return isolated(input, async (git, prefix) => {
    const refs = (
      await git(['ls-remote', '--symref', input.url, 'HEAD', 'refs/heads/*'])
    ).toString();
    const empty = !refs.trim();
    if (empty && !delivery) throw fail('仓库为空，请先从设计稿会话推送代码');
    const source = branch.parse(
      input.branch || (empty ? 'main' : refs.match(/^ref: refs\/heads\/(.+)\tHEAD/m)?.[1]),
    );
    const target = input.newBranch || source;
    const ref = (name: string) => 'refs/heads/' + name;
    if (input.newBranch && refs.split('\n').some((line) => line.endsWith('\t' + ref(target))))
      throw fail('新分支已存在，请改用已有分支');
    if (!empty) await git(['fetch', '--depth=1', '--no-tags', '--quiet', input.url, ref(source)]);
    const sha = (await git(empty ? ['mktree'] : ['rev-parse', 'FETCH_HEAD'])).toString().trim();
    if (delivery?.expected && sha !== delivery.expected)
      throw fail('仓库分支已有新提交，请刷新远端，在最新会话中重新审阅', 409);
    const binding = { url: input.url, root: input.root, branch: source, sha };
    const tree = new Map<string, { mode: string; oid: string; size: number }>();
    for (const row of (await git(['ls-tree', '-rlz', sha])).toString().split('\0')) {
      const m = row.match(/^(\d+) \w+ ([a-f0-9]+) +([\d-]+)\t(.+)$/);
      if (m) tree.set(m[4], { mode: m[1], oid: m[2], size: Number(m[3]) });
    }
    const files = new Map<string, Buffer>();
    if (!delivery) {
      let total = 0;
      const selected = [...tree].filter(([key, item]) => {
        const path = key.slice(prefix.length);
        if (!key.startsWith(prefix) || !/^100(644|755)$/.test(item.mode) || !importable(path))
          return false;
        safe(key);
        total += item.size;
        return true;
      });
      if (!selected.some(([p]) => /\.[jt]sx$/.test(p)))
        throw fail('未找到 React 页面，请选择包含 JSX 或 TSX 的项目目录');
      if (total > max || selected.length > 1000)
        throw fail('源码超过 32 MiB 或 1000 个文件，请选择更小的目录');
      const batch = await git(
        ['cat-file', '--batch'],
        Buffer.from(selected.map(([, f]) => f.oid + '\n').join('')),
      );
      let offset = 0;
      for (const [key, item] of selected) {
        const end = batch.indexOf(10, offset);
        if (batch.toString('utf8', offset, end) !== item.oid + ' blob ' + item.size)
          throw fail('仓库文件不完整');
        files.set(key.slice(prefix.length), batch.subarray(end + 1, end + 1 + item.size));
        offset = end + item.size + 2;
      }
      return { binding, files };
    }
    await git(['read-tree', sha]);
    const changes: string[] = [];
    const index: string[] = [];
    for (const [path, bytes] of delivery.files) {
      const key = prefix + path;
      safe(key);
      const old = tree.get(key);
      if (old && !/^100(644|755)$/.test(old.mode)) throw fail('不能覆盖链接或子模块');
      if (
        old?.oid ===
        createHash('sha1')
          .update('blob ' + bytes.length + '\0')
          .update(bytes)
          .digest('hex')
      )
        continue;
      const oid = (await git(['hash-object', '-w', '--stdin'], bytes)).toString().trim();
      if (old?.oid === oid) continue;
      changes.push(key);
      index.push((old?.mode || '100644') + ' ' + oid + '\t' + key + '\0');
    }
    if (index.length)
      await git(['update-index', '-z', '--index-info'], Buffer.from(index.join('')));
    const next = (await git(['write-tree'])).toString().trim();
    const plan = createHash('sha256')
      .update(JSON.stringify([binding, target, next, delivery.message, delivery.reviewScope]))
      .digest('hex');
    if (!delivery.plan) {
      const diff = (
        await git(['diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-renames', sha])
      )
        .toString()
        .slice(0, 80000);
      return {
        binding,
        changes,
        target,
        plan,
        diff: diff.length === 80000 ? diff + '\n差异预览已截断，请核对上方完整路径列表。' : diff,
      };
    }
    if (!changes.length || delivery.plan !== plan)
      throw fail('审阅人、会话或代码已变化，请重新审阅', 409);
    const commit = (
      await git(
        ['commit-tree', next, ...(empty ? [] : ['-p', sha]), '-F', '-'],
        Buffer.from(delivery.message),
      )
    )
      .toString()
      .trim();
    await delivery.beforePush();
    await git([
      'push',
      '--force-with-lease=' + ref(target) + ':' + (input.newBranch || empty ? '' : sha),
      input.url,
      commit + ':' + ref(target),
    ]);
    return { binding: { ...binding, branch: target, sha: commit }, commit };
  });
}
