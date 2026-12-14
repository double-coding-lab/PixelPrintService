import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FakeToolCallingModel } from 'langchain';
import { messageFixture } from './helpers/messages';
import { createFileService } from '../src/functions/d2c/files/service';
import { createRunLeases } from '../src/functions/d2c/run/leases';
import { executeGenerationRun } from '../src/functions/d2c/run/execute';
import {
  readTemplateResources,
  validateResourceBundle,
} from '../src/functions/d2c/workspace/resources';
import { regenerateDesignReferenceCommand } from '../src/shared/designReferenceCommand';
import { StorageError } from '../src/hooks/tools/storage';

test('按钮命令经过真实执行器与持久化保存基准、结算任务，不调用模型且保留源码', async (t) => {
  const f = await messageFixture();
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'reference-execution-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  f.runtime.d2c.execution.workRoot = directory;
  const initial = await readTemplateResources(path.resolve('pixelprint'));
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6ncAAAAASUVORK5CYII=';
  const script = `import fs from 'node:fs';import path from 'node:path';
    const [command,key,node]=process.argv.slice(2);
    if(command==='fetch-node'){
      const data={node:{id:'0:1',type:'CANVAS',children:[{id:'121:706',type:'FRAME'}]}};
      const cache='.d2c-cache/'+key+'/nodes/0_1.json';fs.mkdirSync(path.dirname(cache),{recursive:true});
      fs.writeFileSync(cache,JSON.stringify(data));console.log(JSON.stringify({ok:true,data}));
    }else if(command==='screenshot'){
      if(node!=='121:706'||!process.argv.includes('--tag=whole'))throw new Error('wrong target');
      const file=path.resolve('.d2c-tmp/screenshots/whole-121_706.png');
      fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,Buffer.from('${png}','base64'));
      console.log(JSON.stringify({ok:true,data:{path:file}}));
    }else throw new Error('unexpected command');`;
  const bundle = validateResourceBundle({
    format: 1,
    files: initial.files.map((file) =>
      file.path === 'templates/skills/pp-d2c/bin/figma.mjs'
        ? { ...file, content: Buffer.from(script).toString('base64') }
        : file,
    ),
  });
  f.tables.D2cWorkspaceRevision[0].bundleHash = bundle.hash;
  f.tables.D2cSession[0].figmaUrl = 'https://www.figma.com/design/fixedKey/Test?node-id=0-1';
  f.tables.D2cCredential.push({
    credentialId: 'offline-credential',
    ownerUserId: 'employee-a',
    kind: 'figma',
    status: 'active',
    revision: 1,
  });
  const source = 'export default () => <div>original</div>;';
  await createFileService(f.mysql, () => f.runtime.d2c.limits).create('employee-a', f.id, {
    path: 'pages/home/index.tsx',
    content: source,
    baseFileRevision: 0,
  });
  // 真实执行器必须能在模型/命令开始前越过历史切图404，而不是整轮失败。
  f.tables.D2cFile.push({
    fileId: 'missing-image',
    sessionId: f.id,
    path: 'static/gone.png',
    pathHash: createHash('sha256').update('static/gone.png').digest('hex'),
    kind: 'asset',
    content: null,
    objectLocator: { fileName: 'gone.png', mimeType: 'image/png' },
    size: 1,
    sha256: 'a'.repeat(64),
    revision: 1,
  });
  const run = await f.messages.enqueue('employee-a', f.id, {
    clientRequestId: 'regenerate-reference',
    content: regenerateDesignReferenceCommand,
  });
  const leases = createRunLeases(f.mysql, { leaseMs: 60000, now: async () => 1700000000000 });
  const lease = (await leases.claim(run.runId, 'reference-worker'))!;
  let uploaded = Buffer.alloc(0);
  let modelCalls = 0;
  const testModel = new FakeToolCallingModel();
  testModel.bindTools = () => testModel;
  testModel._generate = async () => {
    modelCalls++;
    throw new Error('Screenshot command must not call a model');
  };
  await executeGenerationRun({
    mysql: f.mysql,
    leases,
    lease,
    config: f.runtime,
    store: { load: async () => bundle },
    binary: {
      uploadFile: async ({ content, fileName }) => {
        uploaded = Buffer.from(content);
        return {
          provider: 'nephele',
          environment: 'pro',
          channel: 'test',
          fileName,
          url: 'https://images.example/reference.png',
          sha256: createHash('sha256').update(content).digest('hex'),
          size: content.length,
          mimeType: 'image/png',
        };
      },
      downloadFile: async (locator) => {
        if ((locator as { fileName?: string }).fileName === 'gone.png')
          throw new StorageError('download', 'NOT_FOUND', 404);
        return uploaded;
      },
    },
    proxyUrl: 'http://unused.internal:8080',
    signal: new AbortController().signal,
    notify: () => {},
    testToken: async () => 'offline-token',
    testModel,
  });
  assert.equal(f.tables.D2cRun[0].status, 'succeeded');
  assert.ok(
    f.tables.D2cTimeline.some((row) =>
      String(row.displayPayload?.text).includes('产物图片已不存在'),
    ),
  );
  assert.equal(
    f.tables.D2cFile.find((file) => file.path === 'pages/home/index.tsx')?.content,
    source,
  );
  assert.ok(f.tables.D2cFile.some((file) => file.path === 'design-reference/root-121_706.png'));
  assert.equal(f.tables.D2cFile.filter((file) => file.kind === 'source').length, 1);
  assert.equal(f.tables.D2cSession[0].activeRunId, null);
  assert.equal(modelCalls, 0);
});
