import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createImageDraft,
  imageValidation,
  maxImageBytes,
  messageInput,
  type DraftImage,
  type MessageAttachment,
} from '../web/src/workspace/attachments';
import { data } from '../web/src/workspace/api';

/** 模拟图片上传元数据，不把 base64 填入持久消息。 */
function attachment(attachmentId: string): MessageAttachment {
  return {
    attachmentId,
    url: `/api/d2c/sessions/s/attachments/${attachmentId}`,
    mimeType: 'image/png',
    width: 100,
    height: 100,
    size: 10,
  };
}
/** 等待上传 Promise 结算。 */
async function flush() {
  await Promise.resolve();
  await Promise.resolve();
}

test('图片类型和大小边界：支持三种格式，10MiB 可传，更大或空图拒绝', () => {
  for (const type of ['image/png', 'image/jpeg', 'image/webp'])
    assert.equal(imageValidation({ type, size: maxImageBytes }), '');
  for (const file of [
    { type: 'image/svg+xml', size: 10 },
    { type: 'image/png', size: 0 },
    { type: 'image/png', size: maxImageBytes + 1 },
  ])
    assert.ok(imageValidation(file));
});

test('同步预占最多四张；移除取消上传且释放 URL；旧响应不恢复图片', async () => {
  let images: DraftImage[] = [];
  const errors: string[] = [];
  const revoked: string[] = [];
  const pending: { signal: AbortSignal; resolve: (value: MessageAttachment) => void }[] = [];
  const draft = createImageDraft({
    sessionId: 's',
    onChange: (value) => {
      images = value;
    },
    onError: (error) => errors.push(error),
    createUrl: (file) => `blob:${(file as File).name}`,
    revokeUrl: (url) => revoked.push(url),
    upload: (_session, _file, signal) =>
      new Promise((resolve) => pending.push({ signal, resolve })),
  });
  draft.add([0, 1, 2].map((i) => new File(['png'], `${i}.png`, { type: 'image/png' })));
  draft.add([3, 4].map((i) => new File(['png'], `${i}.png`, { type: 'image/png' })));
  assert.equal(images.length, 4);
  assert.equal(pending.length, 4);
  assert.match(errors.at(-1)!, /最多 4/);
  assert.equal(messageInput('反馈', images, null), null, '上传中禁发');
  draft.remove(images[0].key);
  assert.equal(pending[0].signal.aborted, true);
  pending[0].resolve(attachment('removed'));
  await flush();
  assert.equal(images.length, 3);
  assert.deepEqual(revoked, ['blob:0.png']);
  pending[1].resolve(attachment('a'));
  pending[2].resolve(attachment('b'));
  pending[3].resolve(attachment('c'));
  await flush();
  const input = messageInput('', images, null)!;
  assert.deepEqual(input.attachmentIds, ['a', 'b', 'c']);
  assert.equal(input.content, '');
  assert.equal(messageInput('', images, input), input);
  assert.notEqual(messageInput('新描述', images, input)?.clientRequestId, input.clientRequestId);
  draft.remove(images[0].key);
  assert.notEqual(messageInput('', images, input)?.clientRequestId, input.clientRequestId);
  draft.dispose();
  assert.equal(revoked.length, 4);
});

test('上传失败保留草稿并禁发，重试成功可仅图发送，卸载隔离晚到上传', async () => {
  let images: DraftImage[] = [];
  let calls = 0;
  let resolveLate!: (value: MessageAttachment) => void;
  const draft = createImageDraft({
    sessionId: 's',
    onChange: (value) => {
      images = value;
    },
    onError: () => {},
    createUrl: () => 'blob:image',
    revokeUrl: () => {},
    upload: async () => {
      if (++calls === 1) throw new Error('通道上限');
      if (calls === 2) return attachment('ok');
      return new Promise((resolve) => {
        resolveLate = resolve;
      });
    },
  });
  draft.add([new File(['png'], 'a.png', { type: 'image/png' })]);
  await flush();
  assert.equal(images[0].status, 'failed');
  assert.match(images[0].error!, /通道上限/);
  assert.equal(messageInput('内容', images, null), null);
  await draft.retry(images[0].key);
  assert.deepEqual(messageInput('', images, null)?.attachmentIds, ['ok']);
  draft.add([new File(['png'], 'b.png', { type: 'image/png' })]);
  const before = images;
  draft.dispose();
  resolveLate(attachment('late'));
  await flush();
  assert.equal(images, before);
});

test('消息请求使用已有 envelope 和同源会话鉴权，仅提交有序附件 ID', async () => {
  const original = globalThis.fetch;
  let body: unknown;
  globalThis.fetch = (async (url, init) => {
    assert.equal(url, '/api/d2c/sessions/s/messages');
    assert.equal(init?.credentials, 'same-origin');
    assert.equal(new Headers(init?.headers).get('X-Requested-With'), 'PixelPrint');
    body = JSON.parse(String(init?.body));
    return new Response(
      JSON.stringify({ success: true, resultCode: '0', resultMessage: '', data: { runId: 'r' } }),
    );
  }) as typeof fetch;
  try {
    const image = {
      key: 'k',
      file: new File(['png'], 'a.png'),
      url: 'blob:local',
      status: 'ready' as const,
      attachment: attachment('a'),
    };
    const input = messageInput('', [image], null)!;
    await data('/sessions/s/messages', { method: 'POST', body: JSON.stringify(input) });
    assert.deepEqual(body, {
      content: '',
      attachmentIds: ['a'],
      clientRequestId: input.clientRequestId,
    });
  } finally {
    globalThis.fetch = original;
  }
});

test('截图上传为 JSON 原始 base64，沿用会话接口；读取前取消不会上传', async () => {
  const { uploadImage } = await import('../web/src/workspace/attachments');
  const originalFetch = globalThis.fetch;
  const originalReader = Object.getOwnPropertyDescriptor(globalThis, 'FileReader');
  let calls = 0;
  class Reader {
    result: string | null = null;
    onload: (() => void) | null = null;
    /** 模拟浏览器读取，不依赖 Node 的 FileReader 实现。 */
    readAsDataURL() {
      this.result = 'data:image/png;base64,cG5n';
      queueMicrotask(() => this.onload?.());
    }
    /** 取消时不再触发加载完成。 */
    abort() {
      this.onload = null;
    }
  }
  Object.defineProperty(globalThis, 'FileReader', { value: Reader, configurable: true });
  globalThis.fetch = (async (url, init) => {
    calls++;
    assert.equal(url, '/api/d2c/sessions/s%2F1/attachments');
    assert.equal(init?.method, 'POST');
    assert.deepEqual(JSON.parse(String(init?.body)), {
      fileName: '截图.png',
      mimeType: 'image/png',
      base64: 'cG5n',
    });
    return new Response(
      JSON.stringify({ success: true, resultMessage: '', data: attachment('saved') }),
    );
  }) as typeof fetch;
  try {
    const file = new File(['png'], '截图.png', { type: 'image/png' });
    assert.equal(
      (await uploadImage('s/1', file, new AbortController().signal)).attachmentId,
      'saved',
    );
    const cancelled = new AbortController();
    cancelled.abort();
    await assert.rejects(uploadImage('s/1', file, cancelled.signal), { name: 'AbortError' });
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalReader) Object.defineProperty(globalThis, 'FileReader', originalReader);
    else Reflect.deleteProperty(globalThis, 'FileReader');
  }
});

test('服务端分支截图恢复为ready，无File、base64、上传或远端URL释放，纯图发送原附件ID', async () => {
  let images: DraftImage[] = [];
  const draft = createImageDraft({
    sessionId: 's',
    onChange: (value) => (images = value),
    onError: () => assert.fail(),
    upload: async () => {
      assert.fail('分支图不上传');
    },
    createUrl: () => {
      assert.fail('不能伪造本地File');
      return '';
    },
    revokeUrl: () => assert.fail('不能回收远端URL'),
  });
  draft.restore([attachment('copied')]);
  assert.equal(images[0].status, 'ready');
  assert.equal(images[0].file, undefined);
  draft.restore([attachment('copied')]);
  assert.equal(images.length, 1);
  await draft.retry(images[0].key);
  assert.deepEqual(messageInput('', images, null)?.attachmentIds, ['copied']);
  const input = messageInput('', images, null)!;
  assert.equal(messageInput('', images, input), input, '失败重试保持ID和图片顺序');
  draft.remove(images[0].key);
  assert.equal(images.length, 0);
  draft.restore([attachment('copied')]);
  draft.clear();
  draft.dispose();
  draft.restore([attachment('late')]);
  assert.equal(images.length, 0);
});

test('恢复合并已有上传，拒绝跨会话/远端地址/伪造DTO并保持四图上限', async () => {
  let images: DraftImage[] = [];
  const errors: string[] = [];
  let uploads = 0;
  const revoked: string[] = [];
  const draft = createImageDraft({
    sessionId: 's',
    onChange: (value) => (images = value),
    onError: (value) => errors.push(value),
    upload: async () => {
      uploads++;
      return attachment('local');
    },
    createUrl: () => 'blob:own',
    revokeUrl: (value) => revoked.push(value),
  });
  draft.add([new File(['png'], 'local.png', { type: 'image/png' })]);
  await flush();
  const local = images[0];
  draft.restore([
    { ...attachment('wrong'), url: '/api/d2c/sessions/other/attachments/wrong' },
    { ...attachment('external'), url: 'https://example.com/image.png' },
    { ...attachment('query'), url: '/api/d2c/sessions/s/attachments/query?token=unsafe' },
    { ...attachment('svg'), mimeType: 'image/svg+xml' },
    { ...attachment('bad'), size: 0 },
    attachment('copied'),
    attachment('copied2'),
    attachment('copied3'),
    attachment('over'),
  ]);
  assert.equal(uploads, 1);
  assert.equal(images[0], local, '不覆盖本地上传或其状态');
  assert.deepEqual(messageInput('图文', images, null)?.attachmentIds, [
    'local',
    'copied',
    'copied2',
    'copied3',
  ]);
  assert.match(errors.at(-1)!, /最多 4/);
  draft.dispose();
  assert.deepEqual(revoked, ['blob:own']);
});
