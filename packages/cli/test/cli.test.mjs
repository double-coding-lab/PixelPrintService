import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, readFile, stat, writeFile, symlink, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import { main } from '../lib/main.mjs';
import { ConfigStore, serverOrigin } from '../lib/config.mjs';
import { extractArchive, inspectArchive } from '../lib/archive.mjs';
import { ApiClient } from '../lib/http.mjs';

/** 真实HTTP接口模拟平台契约，全部在回环地址，不使用外部身份或模型。 */
async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'pixelprint-cli-'));
  const output = [];
  const calls = [];
  const state = {
    authorized: false,
    complete: false,
    pendingQuestion: null,
    versionPoll: 0,
    disconnections: 0,
  };
  const token = 'offline-credential-do-not-print';
  const server = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : undefined;
    const url = new URL(req.url, 'http://localhost');
    calls.push({ method: req.method, path: url.pathname, query: url.searchParams, body });
    const send = (data, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          success: status < 400,
          data,
          resultMessage: status < 400 ? '成功' : '权限拒绝',
        }),
      );
    };
    if (url.pathname === '/api/cli/auth/start') {
      state.challenge = body.codeChallenge;
      return send({
        authUrl: `http://${req.headers.host}/auth/cli?request=test`,
        pollKey: 'private-poll-key',
        expiresIn: 300,
        interval: 2,
      });
    }
    if (url.pathname === '/api/cli/auth/poll') {
      assert.equal(createHash('sha256').update(body.codeVerifier).digest('hex'), state.challenge);
      return send({
        status: 'ok',
        token,
        expiresAt: Date.now() + 3600000,
        user: { userId: 'github-123', provider: 'github' },
      });
    }
    if (req.headers.authorization !== `Bearer ${token}`) return send(null, 401);
    if (req.method === 'POST') assert.equal(req.headers['x-requested-with'], 'PixelPrint');
    if (url.pathname === '/api/d2c/credentials/model/status')
      return send({ configured: state.modelConfigured !== false, modelName: 'test-model' });
    if (url.pathname === '/api/d2c/credentials/figma/status')
      return send({ configured: state.figmaConfigured !== false, credentialId: 'figma-a' });
    if (
      url.pathname === '/api/d2c/credentials/model' ||
      url.pathname === '/api/d2c/credentials/figma'
    ) {
      if (state.echoSecret) {
        res.writeHead(422, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ success: false, resultMessage: body.token }));
      }
      return send({ configured: true, credentialId: 'saved', token: body.token, ...body });
    }
    if (url.pathname === '/api/d2c/workspaces' && req.method === 'POST')
      return send({ workspaceId: 'w1' });
    if (url.pathname === '/api/d2c/workspaces/w1')
      return send({ workspaceId: 'w1', status: 'ready' });
    if (url.pathname === '/api/d2c/workspaces/w1/sessions')
      return send({ sessionId: 's1', workspaceId: 'w1', activeRunId: 'r1' }, 201);
    if (url.pathname === '/api/d2c/sessions/s1')
      return send({
        sessionId: 's1',
        workspaceId: 'w1',
        fileRevision: 7,
        activeRunId: state.complete ? null : 'r1',
        activeRunStatus: state.pendingQuestion
          ? 'waiting_input'
          : state.complete
            ? null
            : 'running',
        pendingQuestion: state.pendingQuestion,
      });
    if (url.pathname.endsWith('/timeline'))
      return send({
        entries: [],
        nextSeq: Number(url.searchParams.get('afterSeq')),
        hasMore: false,
      });
    if (url.pathname.endsWith('/events')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (state.holdStream) {
        res.write(': heartbeat\n\n');
        return;
      }
      const frame = (seq, kind, data) =>
        `id: ${seq}\nevent: ${kind}\ndata: ${JSON.stringify({ sessionId: 's1', runId: 'r1', seq, kind, data })}\n\n`;
      if (state.disconnections++ === 0) {
        res.end(frame(1, 'message', { role: 'assistant', text: '已开始实现' }));
        return;
      }
      state.complete = true;
      res.write(frame(1, 'message', { role: 'assistant', text: '这条重复事件不应输出' }));
      res.write(frame(2, 'tool_result', { name: 'check_rules', status: 'completed' }));
      res.end(frame(3, 'run_status', { status: 'succeeded' }));
      return;
    }
    if (url.pathname.endsWith('/versions') && req.method === 'POST')
      return send({ versionId: 'v1', status: 'saving' }, 202);
    if (url.pathname.endsWith('/versions'))
      return send({
        rows: [{ versionId: 'v1', status: ++state.versionPoll > 1 ? 'ready' : 'saving' }],
        total: 1,
      });
    if (url.pathname.endsWith('/archive')) {
      res.writeHead(200, { 'content-type': 'application/zip' });
      res.end(
        zipSync({
          'pages/home/index.tsx': strToU8(
            'export default function Home() { return <div>Hello</div> }',
          ),
          'assets/card.txt': strToU8('asset'),
        }),
      );
      return;
    }
    if (['/answer', '/messages', '/resume'].some((x) => url.pathname.endsWith(x)))
      return send({ runId: 'r1', status: 'queued' }, 202);
    return send(null, 404);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const store = new ConfigStore(path.join(dir, 'private'));
  const run = async (args) =>
    main([...args, '--server', origin, '--json'], {
      store,
      output: (line) => output.push(JSON.parse(line)),
      pause: async () => {},
    });
  await run(['login', '--no-open']);
  return { dir, output, calls, state, origin, store, run, token };
}

test('完整HTTP闭环：浏览器授权、个人工作区、带需求生成、SSE重连去重、冻结下载源码', async (t) => {
  const f = await fixture(t);
  const destination = path.join(f.dir, 'source');
  assert.equal(
    await f.run([
      'generate',
      'https://www.figma.com/design/AbC123/demo?node-id=1-2',
      '--prompt',
      '实现切换交互',
      '--out',
      destination,
    ]),
    0,
  );
  assert.equal(
    f.calls.filter((x) => x.path.endsWith('/sessions') && x.method === 'POST').length,
    1,
  );
  assert.equal(f.calls.find((x) => x.path === '/api/d2c/workspaces').body.teamId, null);
  assert.equal(
    f.calls.find((x) => x.path.endsWith('/sessions')).body.initialMessage,
    '实现切换交互',
  );
  assert.equal(
    f.calls.find((x) => x.path.endsWith('/versions') && x.method === 'POST').body.baseFileRevision,
    7,
  );
  assert.match(await readFile(path.join(destination, 'pages/home/index.tsx'), 'utf8'), /Hello/);
  assert.equal(f.output.filter((x) => x.type === 'event' && x.seq === 1).length, 1);
  assert.equal(
    f.output.some((x) => x.text?.includes('重复事件')),
    false,
  );
  assert.equal(
    f.output.some((x) => x.type === 'download' && x.files === 2),
    true,
  );
  assert.equal(JSON.stringify(f.output).includes(f.token), false);
  assert.equal((await stat(f.store.filename)).mode & 0o077, 0);
  assert.equal((await stat(f.store.directory)).mode & 0o077, 0);
});

test('续聊明确区分新消息、原轮次恢复与Agent提问回答', async (t) => {
  const f = await fixture(t);
  await f.run(['chat', 's1', '增加按钮', '--no-watch', '--request-id', 'request-a']);
  assert.deepEqual(f.calls.find((x) => x.path.endsWith('/messages')).body, {
    clientRequestId: 'request-a',
    content: '增加按钮',
  });
  await f.run(['chat', 's1', '--resume', '--no-watch']);
  assert.equal(f.calls.find((x) => x.path.endsWith('/resume')).body.runId, 'r1');
  f.state.pendingQuestion = {
    questionId: '12345678-1234-4123-8123-123456789012',
    question: '选择颜色？',
  };
  await f.run(['chat', 's1', '蓝色', '--no-watch']);
  const answer = f.calls.find((x) => x.path.endsWith('/answer')).body;
  assert.equal(answer.answer, '蓝色');
  assert.equal(answer.questionId, f.state.pendingQuestion.questionId);
});

test('一次查看进度和等待输入会给出明确状态且不调用模型接口', async (t) => {
  const f = await fixture(t);
  f.state.pendingQuestion = { questionId: 'q1', question: '需要什么交互？' };
  assert.equal(await f.run(['progress', 's1']), 2);
  assert.equal(f.output.at(-1).pendingQuestion.question, '需要什么交互？');
  assert.equal(
    f.calls.some((x) => x.path.endsWith('/messages')),
    false,
  );
});

test('登录凭据按平台隔离，过期与退出后不能发业务请求', async (t) => {
  const f = await fixture(t);
  const cfg = await f.store.load();
  cfg.profiles[f.origin].expiresAt = 1;
  await f.store.save(cfg);
  await assert.rejects(f.run(['progress', 's1']), /过期/);
  await f.run(['login', '--no-open']);
  await f.run(['logout']);
  await assert.rejects(f.run(['progress', 's1']), /尚未登录/);
});

test('参数错误先拒绝，不创建远程工作区或会话', async (t) => {
  const f = await fixture(t);
  const before = f.calls.length;
  await assert.rejects(
    f.run(['generate', 'https://www.figma.com/design/abc', '--no-watch', '--out', 'existing']),
    /不能同时/,
  );
  assert.equal(f.calls.length, before);
  assert.throws(() => serverOrigin('http://example.com'), /HTTPS/);
  assert.throws(() => serverOrigin('https://u:p@example.com'), /HTTPS/);
});

test('下载已有版本，拒绝覆盖本地目录', async (t) => {
  const f = await fixture(t);
  const out = path.join(f.dir, 'download');
  await f.run(['pull', 's1', '--version', 'v1', '--out', out]);
  await assert.rejects(f.run(['pull', 's1', '--version', 'v1', '--out', out]), /已存在/);
  assert.equal(
    f.calls.filter((x) => x.path.endsWith('/versions') && x.method === 'POST').length,
    0,
  );
});

test('API拒绝跨站重定向、认证错误和超限响应，不重试写请求', async () => {
  let attempts = 0;
  const client = new ApiClient('https://platform.example.test', 'private-value', {
    fetch: async (_url, options) => {
      attempts++;
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers.Authorization, 'Bearer private-value');
      return new Response(
        JSON.stringify({ success: false, resultMessage: 'private-value denied' }),
        { status: 503 },
      );
    },
  });
  await assert.rejects(
    client.data('/api/d2c/workspaces', {}),
    (error) => !error.message.includes('private-value'),
  );
  assert.equal(attempts, 1);
  await assert.rejects(client.data('//attacker.example.test/api'), /路径/);
});

test('ZIP预检拒绝路径穿越、重复大小写路径、符号链接和解压超限', () => {
  for (const name of ['../escape', '/escape', 'a\\b', 'C:/escape', 'dir/../escape', 'CON.txt'])
    assert.throws(() => inspectArchive(zipSync({ [name]: strToU8('x') })), /不安全/);
  assert.throws(
    () => inspectArchive(zipSync({ 'A.txt': strToU8('a'), 'a.txt': strToU8('b') })),
    /重复/,
  );
  const link = Buffer.from(zipSync({ link: strToU8('target') }));
  const central = link.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  link.writeUInt32LE((0o120777 << 16) >>> 0, central + 38);
  assert.throws(() => inspectArchive(link), /不安全/);
  const bomb = Buffer.from(zipSync({ huge: strToU8('x') }));
  bomb.writeUInt32LE(101 * 1024 * 1024, bomb.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 24);
  assert.throws(() => inspectArchive(bomb), /限制/);
});

test('本机凭据配置拒绝符号链接，解压不会触及输出目录之外', async (t) => {
  const f = await fixture(t);
  const link = path.join(f.dir, 'linked');
  await symlink(f.store.directory, link);
  await assert.rejects(new ConfigStore(link).load(), /普通私有/);
  const marker = path.join(f.dir, 'marker');
  await writeFile(marker, 'keep');
  await assert.rejects(
    extractArchive(zipSync({ '../marker': strToU8('overwrite') }), path.join(f.dir, 'bad')),
    /不安全/,
  );
  assert.equal(await readFile(marker, 'utf8'), 'keep');
});

test('用户中断只关闭进度连接，不调用平台停止接口', async (t) => {
  const f = await fixture(t);
  f.state.holdStream = true;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30);
  t.after(() => clearTimeout(timer));
  await assert.rejects(
    main(['progress', 's1', '--watch', '--server', f.origin, '--json'], {
      store: f.store,
      signal: controller.signal,
      output: () => {},
    }),
  );
  assert.equal(
    f.calls.some((call) => call.path.endsWith('/stop') || call.path.endsWith('/cancel')),
    false,
  );
});

test('会话权限与响应体积错误及时失败，凭据不会随重定向发送', async (t) => {
  const f = await fixture(t);
  const client = new ApiClient(f.origin, f.token, {
    fetch: async () => new Response('', { status: 401 }),
  });
  await assert.rejects(client.data('/api/d2c/sessions/s1'), /登录已失效/);
  const oversized = new ApiClient(f.origin, f.token, {
    fetch: async () =>
      new Response('{}', { headers: { 'content-length': String(17 * 1024 * 1024) } }),
  });
  await assert.rejects(oversized.data('/api/d2c/sessions/s1'), /响应读取失败/);
  let received = false;
  const sink = createServer((req, res) => {
    received = true;
    res.end('unexpected');
  });
  sink.listen(0, '127.0.0.1');
  await once(sink, 'listening');
  t.after(() => new Promise((resolve) => sink.close(resolve)));
  const redirect = createServer((req, res) => {
    res.writeHead(302, { Location: `http://127.0.0.1:${sink.address().port}/steal` });
    res.end();
  });
  redirect.listen(0, '127.0.0.1');
  await once(redirect, 'listening');
  t.after(() => new Promise((resolve) => redirect.close(resolve)));
  await assert.rejects(
    new ApiClient(`http://127.0.0.1:${redirect.address().port}`, f.token).data('/api/test'),
    /无法连接/,
  );
  assert.equal(received, false);
});

test('已有输出路径在提交生成或冻结版本之前就被拒绝', async (t) => {
  const f = await fixture(t);
  const before = f.calls.length;
  await assert.rejects(
    f.run(['generate', 'https://www.figma.com/design/abc', '--out', f.dir]),
    /已存在/,
  );
  await assert.rejects(f.run(['pull', 's1', '--out', f.dir]), /已存在/);
  assert.equal(f.calls.length, before);
});

test('ZIP注释中的第二份目录不会被解压，预检与解压共用已验证终点', async (t) => {
  const f = await fixture(t);
  const base = Buffer.from(zipSync({ 'safe.txt': strToU8('a') }));
  const hidden = Buffer.from(zipSync({ 'hidden.txt': new Uint8Array(65536).fill(65) }));
  const signature = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
  const central = hidden.indexOf(signature),
    end = hidden.length - 22;
  hidden.writeUInt32LE(hidden.readUInt32LE(central + 42) + base.length, central + 42);
  hidden.writeUInt32LE(hidden.readUInt32LE(end + 16) + base.length, end + 16);
  hidden.writeUInt16LE(1, end + 20); // 无效注释长度使预检选择外层目录，解压器原先却选择末尾签名。
  base.writeUInt16LE(hidden.length, base.length - 2);
  const archive = Buffer.concat([base, hidden]);
  assert.deepEqual(
    inspectArchive(archive).map((x) => x.name),
    ['safe.txt'],
  );
  const out = path.join(f.dir, 'canonical');
  const result = await extractArchive(archive, out);
  assert.equal(result.files, 1);
  assert.equal(await readFile(path.join(out, 'safe.txt'), 'utf8'), 'a');
  await assert.rejects(readFile(path.join(out, 'hidden.txt')), (error) => error.code === 'ENOENT');
});

test('生成前检查本人模型和Figma配置，缺失时不创建工作区或会话', async (t) => {
  const f = await fixture(t);
  for (const kind of ['model', 'figma']) {
    f.state.modelConfigured = kind !== 'model';
    f.state.figmaConfigured = kind !== 'figma';
    await assert.rejects(
      f.run(['generate', 'https://www.figma.com/design/AbC/demo', '--no-watch']),
      /配置/,
    );
  }
  assert.equal(
    f.calls.filter((x) => x.method === 'POST' && x.path === '/api/d2c/workspaces').length,
    0,
  );
});

test('个人凭据配置只提交当前平台，输出和本地配置均不保存模型及Figma密钥', async (t) => {
  const f = await fixture(t);
  const secret = 'personal-secret-not-for-display';
  for (const kind of ['model', 'figma']) {
    const args =
      kind === 'model' ? ['--base-url', 'https://model.example/v1', '--model', 'test-model'] : [];
    assert.equal(
      await main(['credentials', kind, ...args, '--server', f.origin, '--json'], {
        store: f.store,
        output: (text) => f.output.push(JSON.parse(text)),
        readSecret: async () => secret,
      }),
      0,
    );
    const call = f.calls.find(
      (x) => x.path === '/api/d2c/credentials/' + kind && x.method === 'POST',
    );
    assert.equal(call.body.token, secret);
    if (kind === 'model') assert.equal(call.body.modelName, 'test-model');
  }
  assert.equal(JSON.stringify(f.output).includes(secret), false);
  assert.equal((await readFile(f.store.filename, 'utf8')).includes(secret), false);
  f.state.echoSecret = true;
  await assert.rejects(
    main(['credentials', 'figma', '--server', f.origin], {
      store: f.store,
      output: (text) => f.output.push(text),
      readSecret: async () => secret,
    }),
    (e) => !e.message.includes(secret) && e.message.includes('已隐藏'),
  );
});

test('CLI拒绝命令行密钥、非法模型地址和不支持的生成目标', async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    f.run(['credentials', 'figma', '--token', 'must-not-use-argv']),
    /Unknown option/,
  );
  await assert.rejects(
    f.run([
      'credentials',
      'model',
      '--base-url',
      'https://u:secret@model.example/v1',
      '--model',
      'm',
    ]),
    /模型地址/,
  );
  await assert.rejects(
    f.run(['generate', 'https://www.figma.com/design/AbC/demo', '--target', 'xtaro']),
    /h5、rn/,
  );
});

test('浏览器授权地址不能离开所选平台，也不会把轮询秘密写入日志', async () => {
  const output = [];
  let calls = 0;
  await assert.rejects(
    main(['login', '--server', 'https://selected.example', '--no-open'], {
      store: { load: async () => ({ version: 1, profiles: {} }) },
      output: (value) => output.push(value),
      fetch: async () => {
        calls++;
        return Response.json({
          success: true,
          data: { authUrl: 'https://evil.example/auth/cli?request=x', pollKey: 'poll-secret' },
        });
      },
    }),
    /授权地址/,
  );
  assert.equal(calls, 1);
  assert.deepEqual(output, []);
});

test(
  '读取既有登录配置也校验目录权限，拒绝被其他用户修改的配置来源',
  { skip: process.platform === 'win32' },
  async (t) => {
    const f = await fixture(t);
    await chmod(f.store.directory, 0o755);
    await assert.rejects(f.store.load(), /chmod 700/);
    await chmod(f.store.directory, 0o700);
    assert.ok((await f.store.load()).profiles[f.origin]);
  },
);
