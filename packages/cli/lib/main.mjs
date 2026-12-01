import { parseArgs } from 'node:util';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { ConfigStore, DEFAULT_SERVER, serverOrigin } from './config.mjs';
import { ApiClient, limitedBody, safeText, pause } from './http.mjs';
import { watchProgress } from './progress.mjs';
import { extractArchive, requireNewOutput } from './archive.mjs';
import { configureCredentials } from './credentials.mjs';

const help = `PixelPrint 开源平台远程 D2C CLI（Node.js 24+）

  pixelprint login [--server HTTPS地址] [--no-open]
  pixelprint logout [--server HTTPS地址]
  pixelprint credentials status
  pixelprint credentials model --base-url HTTPS地址 --model 模型名称 [--token-stdin]
  pixelprint credentials figma [--token-stdin]
  pixelprint generate <Figma地址> [--workspace ID | --new-workspace 名称]
      [--target h5|rn] [--name 名称] [--credential ID] [--prompt 需求]
      [--out 新目录] [--no-watch]
  pixelprint chat <会话ID> <需求或问题回答> [--no-watch] [--request-id UUID]
  pixelprint chat <会话ID> --resume [--no-watch] [--request-id UUID]
  pixelprint progress <会话ID> [--watch] [--after 序号]
  pixelprint pull <会话ID> --out 新目录 [--version 版本ID]

通用：--server 地址  --json  --timeout 秒（默认10800）  --help
浏览器登录并确认授权，支持平台启用的GitHub、本地账号和访客身份。
模型API Key与Figma Token使用隐藏输入或标准输入，不放命令参数。
关闭终端不会停止平台任务；下载拒绝覆盖已有目录。`;

/** 解析业务标识，只将已编码的单一标识放入平台路径。 */
function identifier(value, label) {
  if (!value || value.length > 64 || !/^[A-Za-z0-9_-]+$/.test(value))
    throw new Error(`${label}格式无效`);
  return value;
}
function seconds(value, fallback) {
  const n = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 86400) throw new Error('--timeout 需为 1～86400 秒');
  return n * 1000;
}
/** 打开浏览器使用固定可执行程序和独立参数，不通过shell解释URL。 */
function openBrowser(url) {
  const parsed = new URL(url);
  if (parsed.origin !== serverOrigin(parsed.origin) || parsed.username || parsed.password)
    throw new Error('授权地址无效');
  const [program, args] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
        : ['xdg-open', [url]];
  const child = execFile(program, args, { timeout: 5000 }, () => {});
  child.unref();
}

/** 将登录与业务命令装配为可离线集成测试的单一入口。 */
export async function main(argv, context = {}) {
  const { values: flags, positionals: args } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      server: { type: 'string' },
      json: { type: 'boolean' },
      timeout: { type: 'string' },
      'no-open': { type: 'boolean' },
      'token-stdin': { type: 'boolean' },
      'base-url': { type: 'string' },
      model: { type: 'string' },
      'no-watch': { type: 'boolean' },
      watch: { type: 'boolean' },
      resume: { type: 'boolean' },
      workspace: { type: 'string' },
      'new-workspace': { type: 'string' },
      target: { type: 'string' },
      name: { type: 'string' },
      credential: { type: 'string' },
      prompt: { type: 'string' },
      out: { type: 'string' },
      after: { type: 'string' },
      version: { type: 'string' },
      'request-id': { type: 'string' },
    },
  });
  const command = args.shift();
  const output = context.output || ((text) => process.stdout.write(text + '\n'));
  if (flags.help || !command) {
    output(help);
    return 0;
  }
  if (!['login', 'logout', 'credentials', 'generate', 'chat', 'progress', 'pull'].includes(command))
    throw new Error('未知命令，请运行 pixelprint --help');
  const emit = (type, data) => {
    if (flags.json) output(JSON.stringify({ type, ...data }));
    else output(safeText(data.text || data.message || `${type}: ${JSON.stringify(data)}`));
  };
  const store = context.store || new ConfigStore();
  const config = await store.load();
  const server = serverOrigin(
    flags.server || process.env.PIXELPRINT_SERVER || config.server || DEFAULT_SERVER,
  );
  const profile = config.profiles[server];
  const signal = context.signal;
  const timeoutMs = seconds(flags.timeout, command === 'login' ? 300 : 10800);
  if (command === 'logout') {
    delete config.profiles[server];
    await store.save(config);
    emit('logout', { server, message: '已清除本地登录凭据；既有平台任务继续运行' });
    return 0;
  }
  const client = new ApiClient(
    server,
    command === 'login' ? undefined : process.env.PIXELPRINT_TOKEN || profile?.token,
    { signal, fetch: context.fetch },
  );
  if (command === 'login') {
    const codeVerifier = randomBytes(32).toString('base64url');
    const codeChallenge = createHash('sha256').update(codeVerifier).digest('hex');
    client.secrets.add(codeVerifier);
    const start = await client.data('/api/cli/auth/start', { codeChallenge });
    if (!start?.authUrl || typeof start?.pollKey !== 'string' || !start.pollKey)
      throw new Error('平台未返回有效授权信息');
    client.secrets.add(start.pollKey);
    const url = new URL(start.authUrl);
    if (url.origin !== server || url.pathname !== '/auth/cli' || url.username || url.password)
      throw new Error('平台授权地址无效');
    emit('login', { server, message: `请在浏览器登录并确认授权：${start.authUrl}` });
    if (!flags['no-open']) (context.openBrowser || openBrowser)(start.authUrl);
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      signal?.throwIfAborted();
      const data = await client.data('/api/cli/auth/poll', {
        pollKey: start.pollKey,
        codeVerifier,
      });
      if (data?.status === 'invalid') throw new Error('授权已过期或已领取，请重新 login');
      if (data?.status === 'ok') {
        if (typeof data.token !== 'string' || !data.token || /[\r\n]/.test(data.token))
          throw new Error('平台登录凭据无效');
        const expiresAt = Number(data.expiresAt);
        if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now())
          throw new Error('平台授权时限无效');
        config.profiles[server] = {
          token: data.token,
          expiresAt,
        };
        config.server = server;
        await store.save(config);
        emit('login', {
          server,
          provider: data.user?.provider,
          expiresAt,
          message: '登录成功，授权保存在本机私有文件；仅在有效期内使用当前账号',
        });
        return 0;
      }
      if (data?.status !== 'pending') throw new Error('平台授权状态无效');
      await (context.pause || pause)(
        Math.max(1000, Math.min(10000, Number(start.interval || 2) * 1000)),
        signal,
      );
    }
    throw new Error('授权等待超时，请重新 login');
  }
  if (
    !client.token ||
    (!process.env.PIXELPRINT_TOKEN && profile?.expiresAt && profile.expiresAt <= Date.now())
  )
    throw new Error('尚未登录或登录已过期，请运行 pixelprint login');
  if (command === 'credentials')
    return configureCredentials(args, flags, { client, emit, signal, ...context });
  const getSession = (id) => client.data(`/api/d2c/sessions/${encodeURIComponent(id)}`);
  const watch = (id, runId) =>
    watchProgress(client, id, { runId, signal, emit, timeoutMs, follow: true });
  const waitReady = async (workspaceId) => {
    const started = Date.now();
    for (;;) {
      const workspace = await client.data(`/api/d2c/workspaces/${encodeURIComponent(workspaceId)}`);
      if (workspace.status === 'ready') return;
      if (workspace.status === 'failed') throw new Error('工作区初始化失败，请在平台查看资源状态');
      if (Date.now() - started > Math.min(timeoutMs, 120000))
        throw new Error(`工作区仍在初始化，已保存ID ${workspaceId}；稍后使用 --workspace 继续`);
      await (context.pause || pause)(1000, signal);
    }
  };
  const pull = async (id) => {
    if (!flags.out) throw new Error('下载源码需要 --out 指定新的输出目录');
    await requireNewOutput(flags.out);
    let versionId = flags.version && identifier(flags.version, '版本ID');
    if (!versionId) {
      const session = await getSession(id);
      const clientRequestId = flags['request-id'] || randomUUID();
      emit('request', { message: `冻结源码版本，请求ID ${clientRequestId}`, clientRequestId });
      const version = await client.data(`/api/d2c/sessions/${id}/versions`, {
        clientRequestId,
        baseFileRevision: session.fileRevision,
      });
      versionId = identifier(version?.versionId, '平台版本ID');
      const started = Date.now();
      let status = version.status;
      while (status !== 'ready') {
        if (status === 'failed') throw new Error(`源码版本打包失败，版本ID ${versionId}`);
        if (Date.now() - started > Math.min(timeoutMs, 300000))
          throw new Error(`版本仍在打包，稍后使用 --version ${versionId} 下载`);
        await (context.pause || pause)(1000, signal);
        const page = await client.data(`/api/d2c/sessions/${id}/versions?page=1&pageSize=50`);
        const row = page?.rows?.find((item) => item.versionId === versionId);
        if (row) status = row.status;
      }
    }
    const { response, signal: requestSignal } = await client.response(
      `/api/d2c/sessions/${id}/versions/${versionId}/archive`,
      { accept: 'application/zip', timeoutMs: 120000 },
    );
    if (!response.ok || !response.headers.get('content-type')?.includes('application/zip')) {
      await response.body?.cancel();
      throw new Error(`源码ZIP下载失败（HTTP ${response.status}）`);
    }
    const bytes = await limitedBody(response, 100 * 1024 * 1024, requestSignal);
    const result = await extractArchive(bytes, flags.out);
    emit('download', { sessionId: id, versionId, ...result });
  };
  if (command === 'generate') {
    if (args.length !== 1) throw new Error('generate 需要一个 Figma 地址');
    if (flags['no-watch'] && flags.out)
      throw new Error('--no-watch 与 --out 不能同时使用，请完成后单独 pull');
    if (flags.out) await requireNewOutput(flags.out);
    const url = new URL(args[0]);
    if (
      url.protocol !== 'https:' ||
      !['www.figma.com', 'figma.com'].includes(url.hostname) ||
      url.username ||
      url.password ||
      !/^\/(design|file)\/[A-Za-z0-9]+/.test(url.pathname)
    )
      throw new Error('请提供有效的 Figma 设计稿地址');
    const target = flags.target || 'h5';
    if (!['h5', 'rn'].includes(target)) throw new Error('--target 支持 h5、rn');
    if (flags.workspace && flags['new-workspace'])
      throw new Error('--workspace 与 --new-workspace 互斥');
    const model = await client.data('/api/d2c/credentials/model/status');
    if (!model?.configured)
      throw new Error(
        '请先配置本人的模型连接：pixelprint credentials model --base-url <地址> --model <名称>',
      );
    let credentialId = flags.credential && identifier(flags.credential, '凭据ID');
    if (!credentialId) {
      const figma = await client.data('/api/d2c/credentials/figma/status');
      if (!figma?.configured || !figma.credentialId)
        throw new Error('请先配置本人Figma凭据：pixelprint credentials figma');
      credentialId = identifier(figma.credentialId, '凭据ID');
    }
    let workspaceId = flags.workspace && identifier(flags.workspace, '工作区ID');
    if (!workspaceId) {
      const workspace = await client.data('/api/d2c/workspaces', {
        name: flags['new-workspace'] || `CLI D2C ${new Date().toISOString()}`,
        teamId: null,
      });
      workspaceId = identifier(workspace?.workspaceId, '平台工作区ID');
      emit('workspace', { workspaceId, message: `已创建个人工作区 ${workspaceId}` });
    }
    await waitReady(workspaceId);
    const session = await client.data(`/api/d2c/workspaces/${workspaceId}/sessions`, {
      target,
      figmaUrl: url.href,
      ...(flags.name ? { name: flags.name } : {}),
      credentialId,
      ...(flags.prompt ? { initialMessage: flags.prompt } : {}),
    });
    const id = identifier(session?.sessionId, '平台会话ID');
    emit('session', {
      sessionId: id,
      workspaceId,
      url: `${server}/workbench/${workspaceId}/sessions/${id}`,
    });
    if (!flags['no-watch']) {
      const result = await watch(id, session.activeRunId);
      if (result.status !== 'succeeded') return result.status === 'waiting_input' ? 2 : 1;
      if (flags.out) await pull(id);
    }
    return 0;
  }
  const id = identifier(args.shift(), '会话ID');
  if (command === 'chat') {
    const content = args.join(' ').trim();
    const session = await getSession(id);
    const clientRequestId = identifier(flags['request-id'] || randomUUID(), '请求ID');
    emit('request', { clientRequestId, message: `提交请求ID ${clientRequestId}` });
    let result;
    if (flags.resume) {
      if (content || !session.activeRunId)
        throw new Error('--resume 不接受新消息，且需要存在可继续的轮次');
      result = await client.data(`/api/d2c/sessions/${id}/resume`, {
        runId: session.activeRunId,
        clientRequestId,
      });
    } else if (session.pendingQuestion) {
      if (!content) throw new Error('请输入问题回答');
      result = await client.data(`/api/d2c/sessions/${id}/answer`, {
        runId: session.activeRunId,
        questionId: session.pendingQuestion.questionId,
        clientRequestId,
        answer: content,
      });
    } else {
      if (!content) throw new Error('请输入续聊需求，或使用 --resume 继续中断轮次');
      result = await client.data(`/api/d2c/sessions/${id}/messages`, { clientRequestId, content });
    }
    emit('message', { sessionId: id, runId: result.runId, status: result.status });
    if (flags['no-watch']) return 0;
    const progress = await watch(id, result.runId);
    return progress.status === 'succeeded' ? 0 : progress.status === 'waiting_input' ? 2 : 1;
  }
  if (args.length) throw new Error('命令参数过多');
  if (command === 'pull') {
    await pull(id);
    return 0;
  }
  const after = Number(flags.after || 0);
  if (!Number.isSafeInteger(after) || after < 0 || after > 4294967295)
    throw new Error('--after 需为合法时间线序号');
  const result = await watchProgress(client, id, {
    after,
    signal,
    emit,
    timeoutMs,
    follow: !!flags.watch,
  });
  return flags.watch && ['failed', 'interrupted', 'cancelled'].includes(result.status)
    ? 1
    : result.status === 'waiting_input'
      ? 2
      : 0;
}
