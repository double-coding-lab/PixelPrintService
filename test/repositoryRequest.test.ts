import assert from 'node:assert/strict';
import test from 'node:test';
import { repositoryRequest, hasDesignLink } from '../web/src/workspace/repositoryRequest';
import { messageInput } from '../web/src/workspace/attachments';

test('常规仓库消息原样发送，图片还原保留附件和选择范围，重试不重复排队', () => {
  const text = '  只改卡片\n';
  assert.equal(repositoryRequest('modify', text, true).content, text);
  const style = repositoryRequest('style', text, true).content!;
  const layout = repositoryRequest('layout', text, true).content!;
  assert.ok(style.endsWith(text));
  assert.match(style, /只还原样式/);
  assert.match(layout, /还原布局和样式/);
  const images = [{ status: 'ready', attachment: { attachmentId: 'shot' } }] as Parameters<
    typeof messageInput
  >[1];
  const first = messageInput(style, images, null)!;
  assert.deepEqual(first.attachmentIds, ['shot']);
  assert.equal(messageInput(style, images, first), first);
  assert.notEqual(messageInput(layout, images, first)?.clientRequestId, first.clientRequestId);
});
test('需要实际设计参考，排除冒充地址、无节点链接和内嵌凭据，限制组合消息大小', () => {
  for (const url of [
    'https://figma.com.example.org/design/file?node-id=1-2',
    'https://figma.com/design/no-node',
    'https://figma.com/file/id?token=test&node-id=1-2',
    '普通消息',
  ]) {
    assert.equal(hasDesignLink(url), false);
    assert.ok(repositoryRequest('style', url, false).error);
  }
  const text = '参考 https://www.figma.com/design/example/card?node-id=2%3A3';
  assert.ok(repositoryRequest('layout', text, false).content?.includes(text));
  assert.ok(repositoryRequest('style', '图'.repeat(22000), true).error);
});
