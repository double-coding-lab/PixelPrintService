import assert from 'node:assert/strict';
import test from 'node:test';
import { lottieArchiveLink } from '../src/shared/lottieModule';

test('只有动画数据模块首行的文件服务器 JSON 地址可以在重开会话后作为链接', () => {
  const module = (url: string) => '// Lottie JSON: ' + url + '\nexport default {};';
  const file = 'lottie/动效-1.js';
  const absolute = 'https://assets.example.org/files/team/lottie-permanent/123.json';
  const relative = '/api/files/team/lottie-permanent/123.json';
  assert.equal(lottieArchiveLink(file, module(absolute)), absolute);
  assert.equal(lottieArchiveLink(file, module(relative)), relative);
  assert.equal(lottieArchiveLink('pages/home.js', module(absolute)), undefined);
  assert.equal(lottieArchiveLink(file, '// other\n' + module(absolute)), undefined);
  for (const url of [
    'javascript:alert(1)',
    '//example.org/files/lottie-permanent/123.json',
    '/api/other.json',
    '/api/../other/lottie-permanent/a.json',
    '/other/lottie-permanent/123.json',
    'https://name@assets.example.org/lottie-permanent/123.json',
    '/files/lottie-permanent/a.html',
    'https://assets.example.org/lottie-permanent/a.json?token=private',
  ]) {
    assert.equal(lottieArchiveLink(file, module(url)), undefined);
  }
});
