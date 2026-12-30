import { PUBLIC_TEAM_ID } from '../src/shared/publicTeam';
import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { Op, Sequelize } from 'sequelize';
import {
  forkSession,
  forkPublishedSession,
  type ForkInput,
} from '../src/functions/d2c/sharing/fork';
import { parseD2cRuntimeConfig } from '../src/config/d2c';
import { projectConfig } from '../src/config/project';
import { createModelCredentialService } from '../src/functions/d2c/credential/model';
import { personalModelId, platformModelId } from '../src/functions/d2c/credential/modelOptions';
import { createSharingService } from '../src/functions/d2c/sharing/service';
import { SessionError } from '../src/functions/d2c/session/access';
import { sameUser } from '../src/functions/d2c/team/access';
import { createAttachmentService } from '../src/functions/d2c/session/attachments';
import { createFileService } from '../src/functions/d2c/files/service';
import { prepareTextContent, resolveTextContent } from '../src/functions/d2c/content/runtime';
import { enableTextContent } from './helpers/content';
import { createRunCheckpointSaver } from '../src/functions/d2c/run/agent/checkpoint';
import { replayHistory } from '../src/functions/d2c/run/history';
import { storedHistoryToMessages } from '../src/functions/d2c/run/agent/history';
import { initD2cAgentCheckpoint } from '../src/models/D2cAgentCheckpoint';
import { initD2cAgentWrite } from '../src/models/D2cAgentWrite';

type Row = Record<string, any>;
type Query = { table: string; operation: string; options: Row };
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=',
  'base64',
);
const rejects = (statusCode: number, reason: string) => (error: unknown) =>
  error instanceof SessionError && error.statusCode === statusCode && error.reason === reason;

/** 使用离线配置和独立测试密钥，校验真实个人凭据的读写。 */
function readConfig() {
  const { runtime } = projectConfig;
  return parseD2cRuntimeConfig({
    ...runtime,
    d2c: {
      ...runtime.d2c,
      secrets: { activeKeyId: 'test', keys: { test: 'offline-test-encryption-material' } },
    },
  });
}

/** 小型 Sequelize 替身：真实筛选/排序/投影、脱离原行的读取、串行事务及全表回滚。 */
function fixture() {
  const shareId = randomUUID();
  const input: ForkInput = {
    workspaceId: 'target-workspace',
    credentialId: 'own-figma',
    clientRequestId: randomUUID(),
  };
  const tables: Record<string, Row[]> = {
    D2cVersion: [],
    D2cVersionFile: [],
    D2cSessionShare: [{ shareId, sessionId: 'source-session', enabled: true }],
    D2cWorkspace: [
      { workspaceId: 'source-workspace', createdUserId: 'author', teamId: null },
      {
        workspaceId: input.workspaceId,
        createdUserId: 'viewer',
        teamId: null,
        status: 'ready',
        activeResourceRevisionId: 'own-resources',
        configJson: { private: 'TARGET_CONFIG' },
      },
    ],
    D2cSession: [
      {
        sessionId: 'source-session',
        workspaceId: 'source-workspace',
        createdUserId: 'author',
        name: '公开作品',
        target: 'h5',
        fileRevision: 7,
        timelineSeq: 9,
        activeRunId: 'source-run',
        credentialId: 'author-figma',
        modelCredentialId: 'author-model',
        figmaUrl: 'https://figma.com/design/private-source',
        contextSummary: 'PRIVATE_SUMMARY',
        summaryThroughSeq: 8,
        validationState: { status: 'passed' },
      },
    ],
    D2cCredential: [
      {
        credentialId: input.credentialId,
        ownerUserId: 'viewer',
        kind: 'figma',
        status: 'active',
        encryptedValue: 'FAKE_CREDENTIAL_MARKER',
      },
    ],
    D2cTeam: [{ teamId: 'team' }],
    D2cTeamMember: [{ teamId: 'team', userId: 'viewer' }],
    D2cFile: [],
    D2cTimeline: [],
    D2cMessageAttachment: [],
    D2cRun: [{ sessionId: 'source-session', runId: 'source-run', state: 'PRIVATE_RUN' }],
    D2cCheckpoint: [{ sessionId: 'source-session', state: 'PRIVATE_CHECKPOINT' }],
  };
  const personalModelCredential = async (userId: string) => {
    assert.equal(userId, 'viewer');
    return 'own-model';
  };
  const queries: Query[] = [];
  const writes: Query[] = [];
  let beforeTransaction: (() => void) | undefined;
  let failWrite: string | undefined;
  let tail = Promise.resolve();
  const transactions = new Set<Row>();

  function match(row: Row, where: Row = {}): boolean {
    return Reflect.ownKeys(where).every((key) => {
      const value = where[key as string];
      if (key === Op.and) return value.every((part: Row) => match(row, part));
      if (key === Op.or) return value.some((part: Row) => match(row, part));
      assert.equal(typeof key, 'string', 'unsupported where operator');
      const actual = String(key)
        .split('.')
        .reduce((current, part) => current?.[part], row);
      if (value && typeof value === 'object')
        return Reflect.ownKeys(value).every((operator) => {
          if (operator === Op.in) return value[operator].includes(actual);
          if (operator === Op.gt) return actual > value[operator];
          if (operator === Op.lte) return actual <= value[operator];
          throw new Error(`unsupported predicate: ${String(operator)}`);
        });
      return actual === value;
    });
  }
  function select(table: string, options: Row): Row[] {
    const rows = tables[table].filter(
      (row) => (options.paranoid === false || !row.deletedAt) && match(row, options.where),
    );
    for (const [key, direction] of [...(options.order ?? [])].reverse())
      rows.sort(
        (a, b) =>
          (a[key] > b[key] ? 1 : a[key] < b[key] ? -1 : 0) * (direction === 'DESC' ? -1 : 1),
      );
    return rows
      .slice(
        options.offset ?? 0,
        options.limit === undefined ? undefined : (options.offset ?? 0) + options.limit,
      )
      .map((row) => {
        const attrs = options.attributes;
        if (Array.isArray(attrs))
          return structuredClone(Object.fromEntries(attrs.map((key) => [key, row[key]])));
        return structuredClone(
          Object.fromEntries(Object.entries(row).filter(([key]) => !attrs?.exclude?.includes(key))),
        );
      });
  }
  function insert(table: string, values: Row[], options: Row) {
    assert.ok(transactions.has(options.transaction), `${table} write must be transactional`);
    writes.push({ table, operation: 'insert', options });
    for (const value of values) {
      const unique =
        table === 'D2cSession'
          ? 'sessionId'
          : table === 'D2cFile'
            ? 'fileId'
            : table === 'D2cTimeline'
              ? 'entryId'
              : 'attachmentId';
      assert.ok(!tables[table].some((row) => row[unique] === value[unique]), `duplicate ${unique}`);
      tables[table].push(structuredClone(value));
    }
    // Throw after mutation, so the test exercises rollback rather than pre-write validation.
    if (failWrite === table) throw new Error(`injected ${table} write failure`);
    return structuredClone(values);
  }
  const models = Object.fromEntries(
    Object.keys(tables).map((table) => [
      table,
      {
        async findOne(options: Row) {
          queries.push({ table, operation: 'findOne', options });
          const row = select(table, { ...options, limit: 1 })[0] ?? null;
          if (row && table === 'D2cVersion')
            row.update = async (values: Row) => {
              Object.assign(
                tables[table].find((value) => value.versionId === row.versionId)!,
                values,
              );
              Object.assign(row, values);
            };
          return row;
        },
        async findAll(options: Row) {
          queries.push({ table, operation: 'findAll', options });
          return select(table, options);
        },
        async create(value: Row, options: Row) {
          return insert(table, [value], options)[0];
        },
        async bulkCreate(values: Row[], options: Row) {
          return insert(table, values, options);
        },
      },
    ]),
  );
  const mysql = {
    models,
    async transaction(callback: (tx: Row) => Promise<unknown>) {
      const previous = tail;
      let release!: () => void;
      tail = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      beforeTransaction?.();
      const snapshot = structuredClone(tables);
      const tx = { LOCK: { UPDATE: 'UPDATE' } };
      transactions.add(tx);
      try {
        return await callback(tx);
      } catch (error) {
        for (const key of Object.keys(tables)) tables[key] = snapshot[key];
        throw error;
      } finally {
        transactions.delete(tx);
        release();
      }
    },
  } as unknown as Sequelize;
  function file(
    path = 'src/App.tsx',
    content: string | null = 'export default "你好";',
    kind = 'source',
  ) {
    const data = content === null ? png : content;
    const row = {
      fileId: randomUUID(),
      sessionId: 'source-session',
      path,
      pathHash: sha(path),
      kind,
      content,
      objectLocator: content === null ? { provider: 'memory', key: 'image' } : null,
      size: Buffer.byteLength(data),
      sha256: sha(data),
      mimeType: content === null ? 'image/png' : 'text/plain',
      revision: 7,
    };
    tables.D2cFile.push(row);
    return row;
  }
  function message(seq: number, text: string, extra: Row = {}) {
    const row = {
      entryId: `source-entry-${seq}`,
      messageId: `source-message-${seq}`,
      sessionId: 'source-session',
      seq,
      kind: 'message',
      completed: true,
      displayPayload: { role: seq === 1 ? 'user' : 'assistant', text },
      sdkItem: { type: 'tool_call', content: 'PRIVATE_SDK_HISTORY' },
      ...extra,
    };
    tables.D2cTimeline.push(row);
    return row;
  }
  function attachment() {
    const row = {
      attachmentId: 'source-image',
      sessionId: 'source-session',
      userId: 'author',
      messageId: 'source-message-1',
      mimeType: 'image/png',
      width: 1,
      height: 1,
      size: png.length,
      sha256: sha(png),
      fileName: 'image.png',
      expiresAt: null,
      objectLocator: { provider: 'memory', key: 'attachment' },
    };
    tables.D2cMessageAttachment.push(row);
    const ref = {
      attachmentId: row.attachmentId,
      url: `/api/d2c/sessions/source-session/attachments/${row.attachmentId}`,
      mimeType: row.mimeType,
      width: row.width,
      height: row.height,
      size: row.size,
    };
    message(1, `公开图片 ${ref.url}`, {
      displayPayload: { role: 'user', text: '公开图片', attachments: [ref] },
    });
    return { row, ref };
  }
  return {
    mysql,
    tables,
    queries,
    writes,
    input,
    shareId,
    file,
    message,
    attachment,
    fork: (patch: Partial<ForkInput> = {}) =>
      forkPublishedSession(
        mysql,
        'viewer',
        shareId,
        { ...input, ...patch },
        { personalModelCredential, readConfig },
      ),
    direct: (patch: Partial<ForkInput> = {}) =>
      createSharingService(mysql, {
        binary: () => assert.fail('fork must not download binary objects'),
        personalModelCredential,
        readConfig,
      }).forkSession('viewer', 'source-session', { ...input, ...patch }),
    beforeTransaction: (fn: () => void) => {
      beforeTransaction = fn;
    },
    failWrite: (table?: string) => {
      failWrite = table;
    },
  };
}

/** 实际 fork ID 必须被正式执行检查点接受，复制历史须能接入下一条用户消息。 */
test('fork session ID and imported history work with execution checkpoint and SDK replay', async () => {
  const f = fixture();
  f.attachment();
  f.message(2, '原始公开助手正文');
  const result = await f.fork();
  assert.equal((await f.fork()).sessionId, result.sessionId);

  const mysql = new Sequelize('offline', 'offline', '', { dialect: 'mysql', logging: false });
  initD2cAgentCheckpoint(mysql);
  initD2cAgentWrite(mysql);
  try {
    const checkpoint = createRunCheckpointSaver(
      mysql,
      {
        commit: async () => assert.fail('构造检查点和转换历史不应执行数据库写入'),
      },
      { sessionId: result.sessionId, runId: randomUUID(), owner: 'offline-worker' },
    );
    assert.equal(checkpoint.config().configurable?.thread_id, `d2c:${result.sessionId}`);

    const copied = f.tables.D2cTimeline.filter((row) => row.sessionId === result.sessionId).map(
      (row) => ({ completed: row.completed === true, sdkItem: row.sdkItem ?? null }),
    );
    const content = '请继续讨论，不要生成代码';
    const next = {
      completed: true,
      kind: 'message',
      messageId: randomUUID(),
      sdkItem: { type: 'message', role: 'user', content, status: 'completed' },
    };
    const history = replayHistory([...copied, next]);
    const messages = storedHistoryToMessages(history);
    assert.deepEqual(
      messages.map((message) => message.type),
      ['ai', 'human', 'ai', 'human'],
    );
    assert.equal(messages[2].text, '原始公开助手正文');
    assert.equal(messages.at(-1)!.text, content);
    const last = history.at(-1);
    assert.ok(last && 'role' in last && last.role === 'user');
    assert.equal(last.content, content);
    const attachment = f.tables.D2cMessageAttachment.find(
      (row) => row.sessionId === result.sessionId,
    )!;
    assert.ok(Array.isArray(messages[1].content));
    assert.match(
      JSON.stringify(messages[1].content),
      new RegExp(`attachment://${attachment.attachmentId}`),
    );
    assert.doesNotMatch(JSON.stringify(history), /source-image|PRIVATE_SDK_HISTORY/);
  } finally {
    await mysql.close();
  }
});

test('plaza fork requires login and a ready workspace owned by the viewer', async (t) => {
  for (const [label, patch, status, reason] of [
    ['other owner', { createdUserId: 'stranger' }, 404, 'WORKSPACE_NOT_FOUND'],
    ['team member', { createdUserId: 'stranger', teamId: 'team' }, 403, 'OWNED_WORKSPACE_REQUIRED'],
    ['not ready', { status: 'building' }, 409, 'WORKSPACE_NOT_READY'],
    ['no resources', { activeResourceRevisionId: null }, 409, 'WORKSPACE_NOT_READY'],
  ] as const)
    await t.test(label, async () => {
      const f = fixture();
      Object.assign(f.tables.D2cWorkspace[1], patch);
      await assert.rejects(f.fork(), rejects(status, reason));
      assert.equal(f.writes.length, 0);
    });
  const f = fixture();
  await assert.rejects(
    forkPublishedSession(f.mysql, '', f.shareId, f.input),
    rejects(401, 'LOGIN_REQUIRED'),
  );
  assert.equal(f.queries.length, 0);
});

test('fork accepts only the current user active Figma credential, including a final transaction recheck', async (t) => {
  for (const patch of [{ ownerUserId: 'author' }, { status: 'disabled' }, { kind: 'model' }])
    await t.test(JSON.stringify(patch), async () => {
      const f = fixture();
      Object.assign(f.tables.D2cCredential[0], patch);
      await assert.rejects(f.fork(), rejects(422, 'CREDENTIAL_UNAVAILABLE'));
      assert.equal(f.writes.length, 0);
    });
  const f = fixture();
  f.file();
  f.beforeTransaction(() => {
    f.tables.D2cCredential[0].status = 'disabled';
  });
  await assert.rejects(f.fork(), rejects(422, 'CREDENTIAL_UNAVAILABLE'));
  assert.equal(f.tables.D2cSession.length, 1);
  assert.equal(f.writes.length, 0);
});

test('public fork rejects missing model resolver or an unconfigured personal model without writes', async (t) => {
  for (const entry of ['direct', 'sharing'] as const)
    await t.test(entry, async () => {
      const f = fixture();
      f.file();
      f.attachment();
      const before = structuredClone(f.tables);
      const call =
        entry === 'direct'
          ? () => forkPublishedSession(f.mysql, 'viewer', f.shareId, f.input)
          : () =>
              createSharingService(f.mysql, {
                binary: () => {
                  throw new Error('must not access binary storage');
                },
              }).fork('viewer', f.shareId, f.input);
      await assert.rejects(call(), rejects(503, 'MODEL_CREDENTIAL_UNAVAILABLE'));
      assert.deepEqual(f.tables, before);
      assert.equal(f.writes.length, 0);
    });
  const f = fixture();
  f.file();
  const callers: string[] = [];
  await assert.rejects(
    forkPublishedSession(f.mysql, 'viewer', f.shareId, f.input, {
      personalModelCredential: async (userId) => {
        callers.push(userId);
        throw new SessionError(422, 'MODEL_CREDENTIAL_UNAVAILABLE', '请配置本人的模型');
      },
    }),
    rejects(422, 'MODEL_CREDENTIAL_UNAVAILABLE'),
  );
  assert.deepEqual(callers, ['viewer']);
  assert.equal(f.tables.D2cSession.length, 1);
  assert.equal(f.writes.length, 0);
});

test('广场和历史分支允许本地账号选择平台模型，无需个人模型凭据且不创建轮次', async () => {
  const modelId = platformModelId(readConfig().modelConfigs[0]);
  for (const entry of ['plaza', 'message', 'version']) {
    const f = entry === 'plaza' ? fixture() : accessibleFixture();
    f.tables.D2cCredential.length = 1;
    f.file();
    const message = f.message(1, '修改颜色');
    const version =
      entry === 'message'
        ? pinnedVersion(f, 'before', 0, message.messageId)
        : pinnedVersion(f, 'after', 1);
    frozenFile(f, version.versionId, 'page');
    const branch =
      entry === 'plaza'
        ? await f.fork({ modelId })
        : await f.direct(
            entry === 'message'
              ? { beforeMessageId: message.messageId, modelId }
              : { versionId: version.versionId, modelId },
          );
    assert.equal(branch.activeRunId, null);
    assert.equal(f.tables.D2cSession[1].modelCredentialId, null);
    assert.equal(f.tables.D2cSession[1].credentialId, f.input.credentialId);
    assert.equal(f.tables.D2cRun.length, 1);
  }
});

test('分支选项只接受本人的有效个人修订，提交时失效不能改用平台', async () => {
  const f = fixture();
  f.file();
  const runtime = readConfig();
  const db = f.mysql.models.D2cCredential as any;
  db.unscoped = () => db;
  db.max = async () => 0;
  db.create = async (row: Row) => f.tables.D2cCredential.push(row);
  const credentials = createModelCredentialService(
    f.mysql,
    () => runtime.d2c.secrets,
    () => runtime.modelConfigs,
  );
  const saved = await credentials.save('viewer', 'offline-test-token');
  const modelId = personalModelId('viewer', saved.credentialId);
  const fork = (id: string) =>
    forkPublishedSession(
      f.mysql,
      'viewer',
      f.shareId,
      { ...f.input, clientRequestId: randomUUID(), modelId: id },
      { readConfig: () => runtime },
    );
  await assert.rejects(
    fork(personalModelId('author', saved.credentialId)),
    rejects(422, 'MODEL_OPTION_UNAVAILABLE'),
  );
  const branch = await fork(modelId);
  assert.equal(f.tables.D2cSession[1].modelCredentialId, saved.credentialId);
  assert.equal(branch.activeRunId, null);
  assert.ok(!JSON.stringify(branch).includes(saved.credentialId));
  f.beforeTransaction(() => {
    f.tables.D2cCredential[1].status = 'revoked';
  });
  await assert.rejects(fork(modelId), rejects(422, 'MODEL_OPTION_UNAVAILABLE'));
  assert.equal(f.tables.D2cSession.length, 2);
});

test('分支拒绝外部账号指定平台、无效选项以及不属于本人的 Figma 凭据', async () => {
  const modelId = platformModelId(readConfig().modelConfigs[0]);
  for (const userId of ['github-42', 'guest-' + randomUUID()]) {
    const f = fixture();
    f.file();
    f.tables.D2cWorkspace[1].createdUserId = userId;
    f.tables.D2cCredential[0].ownerUserId = userId;
    await assert.rejects(
      forkPublishedSession(f.mysql, userId, f.shareId, { ...f.input, modelId }, { readConfig }),
      rejects(422, 'MODEL_OPTION_UNAVAILABLE'),
    );
    assert.equal(f.writes.length, 0);
  }
  const f = fixture();
  f.file();
  await assert.rejects(
    f.fork({ modelId: '0'.repeat(64) }),
    rejects(422, 'MODEL_OPTION_UNAVAILABLE'),
  );
  await assert.rejects(
    f.fork({ modelId, credentialId: 'author-figma' }),
    rejects(422, 'CREDENTIAL_UNAVAILABLE'),
  );

  assert.equal(f.writes.length, 0);
});

test('public sharing fork binds only the caller model credential and preserves sameUser ownership rules', async () => {
  const f = fixture();
  f.file();
  f.tables.D2cWorkspace[1].createdUserId = ' VIEWER ';
  assert.equal(sameUser(f.tables.D2cWorkspace[1].createdUserId, 'viewer'), true);
  f.tables.D2cCredential.push(
    {
      credentialId: 'author-model',
      ownerUserId: 'author',
      kind: 'model',
      status: 'active',
      ciphertext: 'PRIVATE_AUTHOR_MODEL_SECRET',
    },
    {
      credentialId: 'own-model',
      ownerUserId: 'viewer',
      kind: 'model',
      status: 'active',
      ciphertext: 'PRIVATE_VIEWER_MODEL_SECRET',
    },
  );
  const before = structuredClone(f.tables.D2cCredential);
  const callers: string[] = [];
  const service = createSharingService(f.mysql, {
    binary: () => {
      throw new Error('must not access binary storage');
    },
    personalModelCredential: async (userId) => {
      callers.push(userId);
      const credential = (await f.mysql.models.D2cCredential.findOne({
        where: { ownerUserId: userId, kind: 'model', status: 'active' },
        attributes: ['credentialId'],
      })) as unknown as Row | null;
      if (!credential) throw new SessionError(422, 'MODEL_CREDENTIAL_UNAVAILABLE', '模型未配置');
      return credential.credentialId as string;
    },
  });
  const result = await service.fork('viewer', f.shareId, f.input, 'Viewer');
  const session = f.tables.D2cSession.find((row) => row.sessionId === result.sessionId)!;
  assert.deepEqual(callers, ['viewer']);
  assert.equal(session.createdUserId, 'viewer');
  assert.equal(session.credentialId, 'own-figma');
  assert.equal(session.modelCredentialId, 'own-model');
  assert.equal(session.activeRunId, null);
  assert.deepEqual(f.tables.D2cCredential, before);
  assert.equal(f.tables.D2cRun.length, 1);
  assert.doesNotMatch(JSON.stringify(session), /author-model|PRIVATE_.*_MODEL_SECRET/);
});

test('fork copies public completed messages and artifacts with new IDs, provenance and idle state only', async () => {
  const f = fixture();
  const sourceFile = f.file();
  const image = f.file('assets/picture.png', null, 'asset');
  for (const path of [
    '.d2c-cache/state.json',
    'node_modules/pkg/index.js',
    'SKILL.md',
    'pp-d2c.config.json',
  ])
    f.file(path);
  f.file('private-state.json', 'PRIVATE_INTERNAL', 'internal');
  f.message(6, '回答', {
    displayPayload: { role: 'assistant', text: '回答', secret: 'PRIVATE_DISPLAY' },
  });
  f.message(
    1,
    `https://www.figma.com/design/public-node?node-id=1-2\n/api/d2c/sessions/source-session/files/${sourceFile.fileId}`,
  );
  f.message(2, 'PRIVATE_TOOL', { kind: 'tool' });
  f.message(3, 'PRIVATE_STAGE', { kind: 'stage' });
  f.message(4, 'PRIVATE_DRAFT', { completed: false });
  f.message(5, 'PRIVATE_REASONING', { kind: 'reasoning_delta' });
  f.message(10, 'AFTER_SNAPSHOT');
  const before = structuredClone(f.tables);
  const modelRequests: string[] = [];
  const result = await forkPublishedSession(
    f.mysql,
    'viewer',
    f.shareId,
    { ...f.input, name: '  我的分支  ' },
    {
      personalModelCredential: async (userId) => {
        modelRequests.push(userId);
        return 'own-model';
      },
    },
    ' Viewer ',
  );
  const session = f.tables.D2cSession.find((row) => row.sessionId === result.sessionId)!;
  assert.equal(session.workspaceId, f.input.workspaceId);
  assert.equal(session.createdUserId, 'viewer');
  assert.equal(session.creatorName, 'Viewer');
  assert.equal(session.name, '我的分支');
  assert.equal(session.target, 'h5');
  assert.equal(session.credentialId, 'own-figma');
  assert.equal(session.modelCredentialId, 'own-model');
  assert.equal(session.figmaUrl, 'https://www.figma.com/design/public-node?node-id=1-2');
  assert.equal(session.activeRunId, null);
  assert.equal(session.contextSummary, null);
  assert.equal(session.summaryThroughSeq, 0);
  assert.equal(session.fileRevision, 1);
  assert.deepEqual(session.validationState, { status: 'not_checked' });
  assert.deepEqual(modelRequests, ['viewer']);
  const copiedFiles = f.tables.D2cFile.filter((row) => row.sessionId === result.sessionId);
  assert.deepEqual(copiedFiles.map((row) => row.path).sort(), [
    'assets/picture.png',
    'src/App.tsx',
  ]);
  for (const row of copiedFiles) {
    const original = [sourceFile, image].find((file) => file.path === row.path)!;
    assert.notEqual(row.fileId, original.fileId);
    assert.equal(row.revision, 1);
    assert.equal(row.sha256, original.sha256);
    assert.equal(row.size, original.size);
    assert.deepEqual(row.objectLocator, original.objectLocator);
  }
  const entries = f.tables.D2cTimeline.filter((row) => row.sessionId === result.sessionId);
  assert.equal(session.timelineSeq, 3);
  assert.deepEqual(
    entries.map((row) => row.seq),
    [1, 2, 3],
  );
  assert.match(entries[0].displayPayload.text, new RegExp(`/plaza/${f.shareId}`));
  assert.match(entries[0].displayPayload.text, /公开作品.*r7.*9/s);
  const newFile = copiedFiles.find((row) => row.path === sourceFile.path)!;
  assert.match(
    entries[1].displayPayload.text,
    new RegExp(`/sessions/${result.sessionId}/files/${newFile.fileId}`),
  );
  assert.equal(entries[2].displayPayload.text, '回答');
  for (const entry of entries) {
    assert.equal(entry.runId, null);
    assert.equal(entry.kind, 'message');
    assert.equal(entry.sdkItem.type, 'message');
    assert.equal(entry.toolCallId, null);
    assert.ok(!before.D2cTimeline.some((row) => row.messageId === entry.messageId));
  }
  assert.doesNotMatch(
    JSON.stringify({ session, entries, copiedFiles }),
    /PRIVATE_|FAKE_CREDENTIAL_MARKER|author-figma|author-model|AFTER_SNAPSHOT/,
  );
  assert.deepEqual(f.tables.D2cRun, before.D2cRun);
  assert.deepEqual(f.tables.D2cCheckpoint, before.D2cCheckpoint);
  assert.deepEqual(f.tables.D2cSession[0], before.D2cSession[0]);
  assert.deepEqual(f.tables.D2cWorkspace, before.D2cWorkspace);
  // Ordered reads must sort scalar heads, then read payloads without filesort or SDK history.
  const reads = f.queries.filter((q) => q.table === 'D2cTimeline');
  assert.ok(reads.some((q) => q.options.order));
  for (const { options } of reads) {
    assert.ok(Array.isArray(options.attributes));
    assert.ok(!options.attributes.includes('sdkItem'));
    if (options.order) assert.deepEqual(options.attributes, ['seq']);
    else assert.equal(options.limit, undefined);
  }
  const workspaceLocks = f.queries.filter(
    (query) =>
      query.table === 'D2cWorkspace' && query.operation === 'findAll' && query.options.lock,
  );
  assert.ok(workspaceLocks.length > 0);
  for (const { options } of workspaceLocks) {
    assert.deepEqual(options.attributes, ['workspaceId']);
    assert.deepEqual(options.order, [['workspaceId', 'ASC']]);
  }
});

test('a published image reused in user and assistant messages is copied once with new scoped references', async () => {
  const f = fixture();
  const { row: original, ref } = f.attachment();
  f.message(6, '复用已公开图片', {
    displayPayload: { role: 'assistant', text: ref.url, attachments: [ref] },
  });
  f.tables.D2cMessageAttachment.push({
    ...original,
    attachmentId: 'unsent-image',
    messageId: null,
    expiresAt: new Date(),
  });
  const result = await f.fork();
  const copies = f.tables.D2cMessageAttachment.filter((row) => row.sessionId === result.sessionId);
  assert.equal(copies.length, 1);
  const entries = f.tables.D2cTimeline.filter((row) => row.sessionId === result.sessionId);
  const url = `/api/d2c/sessions/${result.sessionId}/attachments/${copies[0].attachmentId}`;
  for (const entry of entries.slice(1)) {
    assert.equal(entry.displayPayload.attachments[0].attachmentId, copies[0].attachmentId);
    assert.equal(entry.displayPayload.attachments[0].url, url);
  }
  assert.equal(entries[2].displayPayload.text, url);
  assert.deepEqual(entries[1].sdkItem.content, [
    { type: 'input_text', text: '公开图片' },
    { type: 'input_image', attachmentId: copies[0].attachmentId },
  ]);
  assert.equal(copies[0].messageId, entries[1].messageId);
  assert.doesNotMatch(JSON.stringify(entries), /source-image|unsent-image|PRIVATE_SDK_HISTORY/);
});

test('draft, missing or corrupt published attachments fail the entire fork', async (t) => {
  for (const [label, patch] of [
    ['draft', { messageId: null }],
    ['not in published messages', { messageId: 'unpublished-message' }],
    ['expiring', { expiresAt: new Date() }],
    ['wrong size', { size: png.length + 1 }],
    ['wrong dimensions', { width: 2 }],
    ['no object', { objectLocator: null }],
  ] as const)
    await t.test(label, async () => {
      const f = fixture();
      f.file();
      Object.assign(f.attachment().row, patch);
      await assert.rejects(f.fork(), rejects(503, 'ATTACHMENT_CORRUPT'));
      assert.equal(f.tables.D2cSession.length, 1);
      assert.equal(f.writes.length, 0);
    });
});

test('fork checks current UTF-8 size, content hash and path hash before creating any session', async (t) => {
  for (const [label, patch] of [
    ['stale content', { content: 'different' }],
    ['wrong hash', { sha256: sha('different') }],
    ['character size', { size: '你好'.length }],
    ['negative size', { size: -1 }],
    ['wrong path hash', { pathHash: sha('wrong-path') }],
    ['invalid hash', { sha256: 'invalid' }],
  ] as const)
    await t.test(label, async () => {
      const f = fixture();
      Object.assign(f.file('src/a.ts', '你好'), patch);
      await assert.rejects(f.fork(), rejects(503, 'FILE_CORRUPT'));
      assert.equal(f.tables.D2cSession.length, 1);
      assert.equal(f.writes.length, 0);
    });
});

test('UUID retry is idempotent sequentially and concurrently; new UUID makes an independent fork', async () => {
  const f = fixture();
  f.file();
  f.message(1, '公开正文');
  const [a, b] = await Promise.all([f.fork(), f.fork()]);
  assert.deepEqual(a, b);
  assert.equal(f.tables.D2cSession.length, 2);
  const after = structuredClone(f.tables);
  f.tables.D2cSessionShare[0].enabled = false;
  f.tables.D2cCredential[0].status = 'disabled';
  assert.deepEqual(await f.fork(), a);
  assert.deepEqual(f.tables.D2cFile, after.D2cFile);
  assert.deepEqual(f.tables.D2cTimeline, after.D2cTimeline);
  assert.equal(f.tables.D2cSession.length, 2);
  f.tables.D2cSessionShare[0].enabled = true;
  f.tables.D2cCredential[0].status = 'active';
  const c = await f.fork({ clientRequestId: randomUUID() });
  assert.notEqual(c.sessionId, a.sessionId);
  assert.equal(f.tables.D2cSession.length, 3);
  await assert.rejects(f.fork({ clientRequestId: 'not-a-uuid' }), rejects(422, 'INVALID_INPUT'));
});

test('withdrawal, source revision and target ownership changes during preparation fail without orphan rows', async (t) => {
  for (const [label, mutate, status, reason] of [
    [
      'withdrawn',
      (f: ReturnType<typeof fixture>) => {
        f.tables.D2cSessionShare[0].enabled = false;
      },
      404,
      'SHARE_NOT_FOUND',
    ],
    [
      'revision',
      (f: ReturnType<typeof fixture>) => {
        f.tables.D2cSession[0].fileRevision++;
      },
      409,
      'SOURCE_CHANGED',
    ],
    [
      'deleted source',
      (f: ReturnType<typeof fixture>) => {
        f.tables.D2cSession[0].deletedAt = new Date();
      },
      404,
      'SHARE_NOT_FOUND',
    ],
    [
      'target reassigned',
      (f: ReturnType<typeof fixture>) => {
        f.tables.D2cWorkspace[1].createdUserId = 'someone';
      },
      404,
      'WORKSPACE_NOT_FOUND',
    ],
  ] as const)
    await t.test(label, async () => {
      const f = fixture();
      f.file();
      f.attachment();
      f.beforeTransaction(() => mutate(f));
      await assert.rejects(f.fork(), rejects(status, reason));
      assert.equal(f.tables.D2cSession.length, 1);
      for (const table of ['D2cFile', 'D2cTimeline', 'D2cMessageAttachment'])
        assert.ok(f.tables[table].every((row) => row.sessionId === 'source-session'));
      assert.equal(f.writes.length, 0);
    });
});

test('failures after each write roll back session, files, attachments and messages; same UUID can retry', async (t) => {
  for (const table of ['D2cSession', 'D2cFile', 'D2cMessageAttachment', 'D2cTimeline'])
    await t.test(table, async () => {
      const f = fixture();
      f.file();
      f.attachment();
      const before = structuredClone(f.tables);
      f.failWrite(table);
      await assert.rejects(f.fork(), new RegExp(`injected ${table} write failure`));
      assert.deepEqual(f.tables, before);
      assert.ok(f.writes.some((write) => write.table === table));
      f.failWrite();
      await f.fork();
      assert.equal(f.tables.D2cSession.length, 2);
    });
});

test('external text is rebound to the new scope and private file/attachment reads survive source withdrawal', async () => {
  const f = fixture();
  const memory = enableTextContent(f.mysql);
  const sourceFile: Row = f.file();
  const text = sourceFile.content;
  Object.assign(sourceFile, await prepareTextContent(f.mysql, 'session:source-session', text));
  const { row: originalAttachment } = f.attachment();
  const result = await createSharingService(f.mysql, {
    binary: () => {
      throw new Error('fork must reuse immutable image locators without remote downloads');
    },
    personalModelCredential: async (userId) => {
      assert.equal(userId, 'viewer');
      return 'own-model';
    },
  }).fork('viewer', f.shareId, f.input, 'Viewer');
  const copy = f.tables.D2cFile.find((row) => row.sessionId === result.sessionId)!;
  const attachment = f.tables.D2cMessageAttachment.find(
    (row) => row.sessionId === result.sessionId,
  )!;
  assert.equal(copy.content, null);
  assert.ok(copy.contentRef);
  assert.notDeepEqual(copy.contentRef, sourceFile.contentRef);
  assert.equal(await resolveTextContent(f.mysql, copy, `session:${result.sessionId}`), text);
  await assert.rejects(resolveTextContent(f.mysql, copy, 'session:source-session'), {
    code: 'INVALID_REFERENCE',
  });
  assert.notEqual(attachment.attachmentId, originalAttachment.attachmentId);
  assert.equal(attachment.userId, 'viewer');
  assert.equal(attachment.expiresAt, null);
  assert.deepEqual(attachment.objectLocator, originalAttachment.objectLocator);
  const message = f.tables.D2cTimeline.find((row) => row.messageId === attachment.messageId)!;
  assert.equal(
    message.displayPayload.attachments[0].url,
    `/api/d2c/sessions/${result.sessionId}/attachments/${attachment.attachmentId}`,
  );
  f.tables.D2cSessionShare[0].enabled = false;
  f.tables.D2cSession[0].deletedAt = new Date();
  f.tables.D2cWorkspace[0].deletedAt = new Date();
  f.tables.D2cFile = f.tables.D2cFile.filter((row) => row.sessionId !== 'source-session');
  f.tables.D2cMessageAttachment = f.tables.D2cMessageAttachment.filter(
    (row) => row.sessionId !== 'source-session',
  );
  // Removing the old encrypted body proves the copy does not retain a source-scope reference.
  const reference = sourceFile.contentRef as { locator: { key: string } };
  assert.equal(memory.objects.delete(reference.locator.key), true);
  const files = createFileService(f.mysql, () => undefined);
  assert.equal((await files.get('viewer', result.sessionId, copy.fileId)).content, text);
  let downloads = 0;
  const attachments = createAttachmentService(f.mysql, {
    readUploadBytes: () => 10 * 1024 * 1024,
    binary: {
      async downloadFile(locator: unknown) {
        downloads++;
        assert.deepEqual(locator, originalAttachment.objectLocator);
        return png;
      },
    } as Parameters<typeof createAttachmentService>[1]['binary'],
  });
  assert.deepEqual(
    (await attachments.read('viewer', result.sessionId, attachment.attachmentId)).data,
    png,
  );
  assert.equal(downloads, 1);
  await assert.rejects(
    files.get('stranger', result.sessionId, copy.fileId),
    rejects(404, 'WORKSPACE_NOT_FOUND'),
  );
  await assert.rejects(
    attachments.read('stranger', result.sessionId, attachment.attachmentId),
    rejects(404, 'WORKSPACE_NOT_FOUND'),
  );
  assert.equal(downloads, 1);
});

/** The source is an unpublished team session, accessed through normal workspace membership. */
function accessibleFixture() {
  const f = fixture();
  f.tables.D2cSessionShare.length = 0;
  f.tables.D2cWorkspace[0].teamId = 'team';
  f.tables.D2cCredential.push({
    credentialId: 'own-model',
    ownerUserId: 'viewer',
    kind: 'model',
    status: 'active',
  });
  return f;
}

test('广场分支可以选择本人的团队工作区', async () => {
  const f = fixture();
  f.tables.D2cWorkspace[1].teamId = 'team';
  f.file();
  assert.equal((await f.fork()).workspaceId, f.input.workspaceId);
});

test('会话分支沿用团队或公共工作区写权限，保留原会话和幂等性', async () => {
  for (const teamId of ['team', PUBLIC_TEAM_ID]) {
    const f = accessibleFixture();
    Object.assign(f.tables.D2cWorkspace[1], { teamId, createdUserId: 'stranger' });
    f.file();
    const branch = await f.direct();
    assert.equal(branch.workspaceId, f.input.workspaceId);
    assert.equal((await f.direct()).sessionId, branch.sessionId);
    assert.equal(f.tables.D2cSession[0].workspaceId, 'source-workspace');
    assert.equal(f.tables.D2cSession[1].createdUserId, 'viewer');
  }
});

test('目标团队不可访问或提交前改变归属时拒绝分支', async () => {
  const f = accessibleFixture();
  f.file();
  Object.assign(f.tables.D2cWorkspace[1], { teamId: 'other', createdUserId: 'stranger' });
  await assert.rejects(f.direct(), rejects(404, 'WORKSPACE_NOT_FOUND'));
  assert.equal(f.writes.length, 0);
  f.tables.D2cWorkspace[1].teamId = 'team';
  f.beforeTransaction(() => {
    f.tables.D2cWorkspace[1].teamId = PUBLIC_TEAM_ID;
  });
  await assert.rejects(f.direct(), rejects(409, 'WORKSPACE_NOT_READY'));
  assert.equal(f.writes.length, 0);
});

test('accessible session forks its committed files, completed messages and scoped attachments without publication', async () => {
  const f = accessibleFixture();
  const file = f.file('src/App.tsx', 'stable source');
  f.file('draft.md', 'private state', 'internal');
  f.attachment();
  f.message(2, `/api/d2c/sessions/source-session/files/${file.fileId}`);
  f.message(3, 'unfinished', { completed: false });
  f.message(4, 'tool details', { kind: 'tool' });
  const [first, retry] = await Promise.all([f.direct(), f.direct()]);
  assert.deepEqual(retry, first);
  assert.equal(f.tables.D2cSession.length, 2);
  const copy = f.tables.D2cSession[1];
  assert.equal(copy.figmaUrl, f.tables.D2cSession[0].figmaUrl);
  assert.equal(copy.credentialId, f.input.credentialId);
  assert.equal(copy.createdUserId, 'viewer');
  assert.equal(copy.activeRunId, null);
  assert.equal(copy.contextSummary, null);
  assert.deepEqual(copy.validationState, { status: 'not_checked' });
  assert.equal(copy.modelCredentialId, 'own-model');
  const files = f.tables.D2cFile.filter((row) => row.sessionId === first.sessionId);
  assert.deepEqual(
    files.map((row) => [row.path, row.content]),
    [['src/App.tsx', 'stable source']],
  );
  assert.notEqual(files[0].fileId, file.fileId);
  const messages = f.tables.D2cTimeline.filter((row) => row.sessionId === first.sessionId);
  assert.equal(messages.length, 3);
  assert.deepEqual(messages[0].sdkItem.forkSource, {
    sessionId: 'source-session',
    fileRevision: 7,
    throughSeq: 9,
  });
  assert.equal(
    messages[2].displayPayload.text,
    `/api/d2c/sessions/${first.sessionId}/files/${files[0].fileId}`,
  );
  const image = f.tables.D2cMessageAttachment.find((row) => row.sessionId === first.sessionId)!;
  assert.equal(image.userId, 'viewer');
  assert.equal(
    messages[1].displayPayload.attachments[0].url,
    `/api/d2c/sessions/${first.sessionId}/attachments/${image.attachmentId}`,
  );
  assert.doesNotMatch(
    JSON.stringify(messages),
    /PRIVATE_SDK_HISTORY|unfinished|tool details|source-run|author-figma|author-model/,
  );
  assert.ok(!f.queries.some((q) => q.table === 'D2cSessionShare'));
  assert.ok(
    f.queries.some(
      (q) =>
        q.table === 'D2cSession' &&
        q.options.where.sessionId === 'source-session' &&
        q.options.lock,
    ),
  );
  f.tables.D2cTeamMember.length = 0;
  await assert.rejects(f.direct(), rejects(404, 'WORKSPACE_NOT_FOUND'));
});

test('session fork rechecks membership, credentials and both snapshot cursors before committing', async (t) => {
  for (const axis of ['membership', 'credential', 'fileRevision', 'timelineSeq', 'model']) {
    await t.test(axis, async () => {
      const f = accessibleFixture();
      f.file();
      f.message(1, 'first');
      f.beforeTransaction(() => {
        if (axis === 'membership') f.tables.D2cTeamMember.length = 0;
        else if (axis === 'credential') f.tables.D2cCredential[0].status = 'revoked';
        else if (axis === 'model') f.tables.D2cCredential[1].status = 'revoked';
        else {
          f.tables.D2cSession[0][axis]++;
          if (axis === 'fileRevision') {
            const content = 'revised file';
            Object.assign(f.tables.D2cFile[0], {
              content,
              size: Buffer.byteLength(content),
              sha256: sha(content),
            });
          }
        }
      });
      await assert.rejects(
        f.direct(),
        axis === 'membership'
          ? rejects(404, 'WORKSPACE_NOT_FOUND')
          : axis === 'credential'
            ? rejects(422, 'CREDENTIAL_UNAVAILABLE')
            : axis === 'model'
              ? rejects(422, 'MODEL_CREDENTIAL_UNAVAILABLE')
              : rejects(409, 'SOURCE_CHANGED'),
      );
      assert.equal(f.tables.D2cSession.length, 1);
      if (axis === 'fileRevision' || axis === 'timelineSeq') {
        f.beforeTransaction(() => {});
        f.message(10, 'latest');
        f.tables.D2cSession[0].timelineSeq = 10;
        const next = await f.direct();
        if (axis === 'fileRevision') {
          const file = f.tables.D2cFile.find((row) => row.sessionId === next.sessionId);
          assert.equal(file?.content, 'revised file');
        }
        const history = f.tables.D2cTimeline.filter((row) => row.sessionId === next.sessionId);
        assert.equal(history.at(-1)?.displayPayload.text, 'latest');
        assert.equal(
          history[0].sdkItem.forkSource.fileRevision,
          f.tables.D2cSession[0].fileRevision,
        );
      }
    });
  }
});

test('sharing a private source grants no session fork permission; interrupted copy rolls back and retries', async () => {
  const f = fixture();
  await assert.rejects(f.direct(), rejects(404, 'WORKSPACE_NOT_FOUND'));
  f.tables.D2cWorkspace[0].createdUserId = 'viewer';
  f.tables.D2cCredential.push({
    credentialId: 'own-model',
    ownerUserId: 'viewer',
    kind: 'model',
    status: 'active',
  });
  f.file();
  f.attachment();
  f.failWrite('D2cTimeline');
  await assert.rejects(f.direct(), /injected/);
  assert.equal(f.tables.D2cSession.length, 1);
  assert.equal(f.tables.D2cFile.length, 1);
  assert.equal(f.tables.D2cMessageAttachment.length, 1);
  f.failWrite();
  const direct = await f.direct();
  const plaza = await f.fork();
  assert.notEqual(direct.sessionId, plaza.sessionId);
  assert.equal((await f.direct()).sessionId, direct.sessionId);
});

test('a retry after branch deletion cannot recreate it or return an unusable session', async () => {
  const f = accessibleFixture();
  const first = await f.direct();
  f.tables.D2cSession.find((row) => row.sessionId === first.sessionId)!.deletedAt = new Date();
  await assert.rejects(f.direct(), rejects(409, 'FORK_DELETED'));
  const next = await f.direct({ clientRequestId: randomUUID() });
  assert.notEqual(next.sessionId, first.sessionId);
});

/** 版本保存独立文件行；源会话随后变化不能参与历史分支的输入。 */
function pinnedVersion(
  f: ReturnType<typeof fixture>,
  boundary: 'before' | 'after',
  throughSeq: number,
  messageId?: string,
) {
  const versionId = randomUUID();
  const row = {
    versionId,
    sessionId: 'source-session',
    workspaceId: 'source-workspace',
    clientRequestId: messageId ? `auto:before:${messageId}` : `auto:run:${randomUUID()}`,
    status: 'ready',
    target: 'h5',
    sourceFileRevision: 2,
    createdAt: new Date(),
    manifestHash: sha('[]'),
    configSnapshot: {
      chatContext: {
        boundary,
        throughSeq,
        ...(messageId ? { messageId } : {}),
        figmaUrl: 'https://figma.com/design/frozen-design',
      },
    },
  };
  f.tables.D2cVersion.push(row);
  return row;
}

function frozenFile(f: ReturnType<typeof fixture>, versionId: string, content: string) {
  f.tables.D2cVersionFile.push({
    versionId,
    path: 'src/App.tsx',
    pathHash: sha('src/App.tsx'),
    kind: 'source',
    content,
    objectLocator: null,
    mimeType: 'text/plain',
    size: Buffer.byteLength(content),
    sha256: sha(content),
  });
  const version = f.tables.D2cVersion.find((row) => row.versionId === versionId)!;
  version.manifestHash = sha(
    JSON.stringify(
      f.tables.D2cVersionFile.filter((row) => row.versionId === versionId)
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
        .map((row) => [row.path, row.kind, row.size, row.sha256]),
    ),
  );
}

test('版本分支从冻结文件与固定聊天序号恢复，来源后续更新不污染产物', async () => {
  const f = accessibleFixture();
  f.file('src/App.tsx', 'latest page must not be copied');
  f.message(1, 'older requirement');
  f.message(2, 'older response');
  f.message(3, 'newer response must not be copied');
  const version = pinnedVersion(f, 'after', 2);
  frozenFile(f, version.versionId, 'frozen page');
  f.beforeTransaction(() => {
    f.tables.D2cSession[0].fileRevision = 30;
    f.tables.D2cSession[0].timelineSeq = 40;
    f.tables.D2cSession[0].figmaUrl = 'https://figma.com/design/newer';
  });
  const result = await f.direct({ versionId: version.versionId });
  const files = f.tables.D2cFile.filter((row) => row.sessionId === result.sessionId);
  assert.deepEqual(
    files.map((row) => row.content),
    ['frozen page'],
  );
  const messages = f.tables.D2cTimeline.filter((row) => row.sessionId === result.sessionId);
  assert.deepEqual(
    messages.slice(1).map((row) => row.displayPayload.text),
    ['older requirement', 'older response'],
  );
  assert.equal(messages[0].sdkItem.forkSource.versionId, version.versionId);
  const retained = f.tables.D2cVersion.find((row) => row.versionId === version.versionId)!;
  assert.equal(retained.configSnapshot.retention.permanent, true);
  assert.equal(retained.configSnapshot.retention.expiresAt, null);
  assert.equal(
    f.tables.D2cSession.find((row) => row.sessionId === result.sessionId)!.figmaUrl,
    'https://figma.com/design/frozen-design',
  );
});

test('用户消息分支恢复发送前基线，原消息只返回可编辑草稿，幂等重试不重复建会话', async () => {
  const f = accessibleFixture();
  f.file('src/App.tsx', 'newest page');
  f.message(1, 'first request');
  f.message(2, 'first reply');
  const selected = f.message(3, 'change color to blue', {
    displayPayload: { role: 'user', text: 'change color to blue' },
  });
  f.message(4, 'blue page delivered');
  const version = pinnedVersion(f, 'before', 2, selected.messageId);
  frozenFile(f, version.versionId, 'before blue page');
  f.failWrite('D2cTimeline');
  await assert.rejects(
    f.direct({ beforeMessageId: selected.messageId }),
    /injected D2cTimeline write failure/,
  );
  assert.equal(f.tables.D2cVersion[0].configSnapshot.retention, undefined);
  f.failWrite();
  const first = await f.direct({ beforeMessageId: selected.messageId });
  const retry = await f.direct({ beforeMessageId: selected.messageId });
  assert.equal(f.tables.D2cVersion[0].configSnapshot.retention.permanent, true);
  assert.equal(f.tables.D2cVersion[0].configSnapshot.retention.expiresAt, null);
  assert.deepEqual(retry, first);
  assert.equal(first.draftMessage, 'change color to blue');
  assert.equal(f.tables.D2cSession.length, 2);
  const history = f.tables.D2cTimeline.filter((row) => row.sessionId === first.sessionId);
  assert.deepEqual(
    history.slice(1).map((row) => row.displayPayload.text),
    ['first request', 'first reply'],
  );
  assert.equal(
    f.tables.D2cFile.find((row) => row.sessionId === first.sessionId)!.content,
    'before blue page',
  );
  assert.equal(f.tables.D2cRun.length, 1, '创建分支不执行模型或继承旧run');
});

test('首条消息的真实空基线可分支；历史缺少快照不能用最新代码冒充', async () => {
  const f = accessibleFixture();
  f.file('src/App.tsx', 'latest source');
  const first = f.message(1, 'first request');
  await assert.rejects(
    f.direct({ beforeMessageId: first.messageId }),
    rejects(409, 'BASELINE_UNAVAILABLE'),
  );
  pinnedVersion(f, 'before', 0, first.messageId);
  const result = await f.direct({ beforeMessageId: first.messageId });
  assert.equal(result.fileRevision, 0);
  assert.equal(result.draftMessage, 'first request');
  assert.equal(f.tables.D2cFile.filter((row) => row.sessionId === result.sessionId).length, 0);
});

test('版本来源与历史边界必须匹配，版本删除或撤权时创建整体回滚', async () => {
  for (const axis of ['wrong-session', 'no-history', 'deleted', 'permission']) {
    const f = accessibleFixture();
    f.file();
    const version = pinnedVersion(f, 'after', 0);
    frozenFile(f, version.versionId, 'frozen');
    if (axis === 'wrong-session') version.sessionId = 'another-session';
    if (axis === 'no-history') version.configSnapshot = {} as never;
    if (axis === 'deleted')
      f.beforeTransaction(() => {
        f.tables.D2cVersion.length = 0;
      });
    if (axis === 'permission')
      f.beforeTransaction(() => {
        f.tables.D2cTeamMember.length = 0;
      });
    await assert.rejects(f.direct({ versionId: version.versionId }));
    assert.equal(f.tables.D2cSession.length, 1);
    assert.equal(f.tables.D2cFile.filter((row) => row.sessionId !== 'source-session').length, 0);
  }
});

test('多条消息共享同一产物快照，各自只记录版本引用与独立聊天截止位置', async () => {
  const f = accessibleFixture();
  f.file('src/App.tsx', 'latest must not leak');
  f.message(1, 'first request');
  f.message(2, 'same page');
  const version = pinnedVersion(f, 'after', 2);
  frozenFile(f, version.versionId, 'shared frozen page');
  const beforeOne = f.message(3, 'explain this page', {
    displayPayload: { role: 'user', text: 'explain this page' },
    sdkItem: { branchBaseline: { versionId: version.versionId, throughSeq: 2 } },
  });
  f.message(4, 'explanation only');
  const beforeTwo = f.message(5, 'change this page', {
    displayPayload: { role: 'user', text: 'change this page' },
    sdkItem: { branchBaseline: { versionId: version.versionId, throughSeq: 4 } },
  });
  const one = await f.direct({ beforeMessageId: beforeOne.messageId });
  const two = await f.direct({
    beforeMessageId: beforeTwo.messageId,
    clientRequestId: randomUUID(),
  });
  assert.equal(f.tables.D2cVersion.length, 1);
  assert.equal(f.tables.D2cVersionFile.length, 1);
  assert.deepEqual(
    f.tables.D2cFile.filter((row) => row.sessionId !== 'source-session').map((row) => row.content),
    ['shared frozen page', 'shared frozen page'],
  );
  assert.deepEqual(
    f.tables.D2cTimeline.filter((row) => row.sessionId === one.sessionId)
      .slice(1)
      .map((row) => row.displayPayload.text),
    ['first request', 'same page'],
  );
  assert.deepEqual(
    f.tables.D2cTimeline.filter((row) => row.sessionId === two.sessionId)
      .slice(1)
      .map((row) => row.displayPayload.text),
    ['first request', 'same page', 'explain this page', 'explanation only'],
  );
  assert.equal(two.draftMessage, 'change this page');
});

test('到期或手删基线不能从旧消息分支，也不能借用最新产物恢复', async () => {
  for (const reason of ['VERSION_EXPIRED', 'VERSION_DELETED']) {
    const f = accessibleFixture();
    f.file('src/App.tsx', 'latest source');
    const version = pinnedVersion(f, 'after', 0);
    frozenFile(f, version.versionId, 'old source');
    const message = f.message(1, 'retry old request', {
      displayPayload: { role: 'user', text: 'retry old request' },
      sdkItem: { branchBaseline: { versionId: version.versionId, throughSeq: 0 } },
    });
    Object.assign(version, {
      ...(reason === 'VERSION_DELETED' ? { status: 'failed', error: { reason } } : {}),
      configSnapshot: {
        ...version.configSnapshot,
        retention: { permanent: false, expiresAt: Date.now() - 1 },
      },
    });
    await assert.rejects(f.direct({ beforeMessageId: message.messageId }), rejects(410, reason));
    assert.equal(f.tables.D2cSession.length, 1);
    assert.equal(f.tables.D2cFile.length, 1);
  }
});

test('纯截图需求分支保留未发送的草稿图片，不继承原消息且幂等重试不复制图片对象', async () => {
  const f = accessibleFixture();
  const { row: original, ref } = f.attachment();
  const selected = f.tables.D2cTimeline.find((row) => row.messageId === original.messageId)!;
  selected.displayPayload.text = '';
  const version = pinnedVersion(f, 'before', 0, selected.messageId);
  selected.sdkItem = { branchBaseline: { versionId: version.versionId, throughSeq: 0 } };
  const first = await f.direct({ beforeMessageId: selected.messageId });
  const again = await f.direct({ beforeMessageId: selected.messageId });
  assert.deepEqual(again, first);
  assert.equal(first.draftMessage, '');
  assert.equal(first.draftAttachments?.length, 1);
  const draft = first.draftAttachments![0];
  assert.notEqual(draft.attachmentId, ref.attachmentId);
  assert.equal(draft.url, `/api/d2c/sessions/${first.sessionId}/attachments/${draft.attachmentId}`);
  const copy = f.tables.D2cMessageAttachment.find(
    (row) => row.attachmentId === draft.attachmentId,
  )!;
  assert.equal(copy.messageId, null);
  assert.equal(copy.userId, 'viewer');
  assert.ok(copy.expiresAt > new Date());
  assert.deepEqual(copy.objectLocator, original.objectLocator);
  assert.equal(f.tables.D2cTimeline.filter((row) => row.sessionId === first.sessionId).length, 1);
  assert.equal(f.tables.D2cMessageAttachment.length, 2);
});

test('历史基线缺失原设计绑定时拒绝分支，不回退到会话最新设计稿', async () => {
  const f = accessibleFixture();
  const version = pinnedVersion(f, 'after', 0);
  delete (version.configSnapshot.chatContext as Record<string, unknown>).figmaUrl;
  await assert.rejects(
    f.direct({ versionId: version.versionId }),
    rejects(409, 'BASELINE_UNAVAILABLE'),
  );
  assert.equal(f.tables.D2cSession.length, 1);
});
