import assert from 'node:assert/strict';
import test from 'node:test';
import { PassThrough } from 'node:stream';
import { readSecret } from '../lib/secrets.mjs';

function terminal() {
  const input = new PassThrough();
  input.isTTY = true;
  input.isRaw = false;
  input.setRawMode = (value) => {
    input.isRaw = value;
  };
  const logs = [];
  return { input, logs, output: { write: (value) => logs.push(value) } };
}

test('隐藏输入不输出密钥，支持删除且结束后恢复终端模式', async () => {
  const f = terminal();
  const result = readSecret(f);
  assert.equal(f.input.isRaw, true);
  f.input.write('secrex\x7ft\r');
  assert.equal(await result, 'secret');
  assert.equal(f.input.isRaw, false);
  assert.equal(f.logs.join('').includes('secret'), false);
});

test('取消隐藏输入恢复终端，非交互输入要求显式选择标准输入', async () => {
  const f = terminal();
  const controller = new AbortController();
  const result = readSecret({ ...f, signal: controller.signal });
  controller.abort();
  await assert.rejects(result, /取消/);
  assert.equal(f.input.isRaw, false);
  await assert.rejects(readSecret({ input: new PassThrough() }), /token-stdin/);
});

test('标准输入限制长度和取消，正常去除末尾换行', async () => {
  const input = new PassThrough();
  input.end('my-token\n');
  assert.equal(await readSecret({ stdin: true, input }), 'my-token');
  const large = new PassThrough();
  large.end('x'.repeat(8195));
  await assert.rejects(readSecret({ stdin: true, input: large }), /超过/);
  const abortInput = new PassThrough();
  const controller = new AbortController();
  const pending = readSecret({ stdin: true, input: abortInput, signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, /取消/);
});
