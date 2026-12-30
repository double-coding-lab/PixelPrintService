import assert from 'node:assert/strict';
import test from 'node:test';
import { nativeImageLoader } from '../src/functions/d2c/lottie/nativeLoader';
import { zipSync } from 'fflate';
import { convertLottie, LottieInputError } from '../src/functions/d2c/lottie/convert';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=',
  'base64',
);
const keyframes = [
  { t: 0, s: [1, -1] },
  { t: 15, s: [2, 1] },
];
const animation = {
  v: '5.9.6',
  fr: 24,
  ip: 0,
  op: 48,
  w: 760,
  h: 950,
  layers: [{ ty: 2, refId: 'img', ks: { p: { a: 1, k: keyframes } } }],
};
const input = (data: unknown) => ({
  name: 'animation.json',
  bytes: Buffer.from(JSON.stringify(data)),
});
function storage() {
  const reads: string[] = [];
  const uploads: string[] = [];
  return {
    reads,
    uploads,
    io: {
      async fetchImage(url: string) {
        reads.push(url);
        return png;
      },
      async uploadImage({
        mimeType,
        bytes,
        name,
      }: {
        mimeType: string;
        bytes: Buffer;
        name: string;
      }) {
        assert.deepEqual(bytes, png);
        assert.equal(mimeType, 'image/png');
        uploads.push(name);
        return 'https://images.example.org/' + name;
      },
    },
  };
}

test('相对 URL、两处相同引用与 Base64 共用同一张上传的图片，保留关键帧与预合成', async () => {
  const s = storage();
  const precomp = { id: 'pre', layers: [{ ty: 4, shapes: [] }] };
  const result = await convertLottie(
    {
      ...input({
        ...animation,
        assets: [
          { id: 'img', u: 'images/', p: 'x.png' },
          { id: 'img2', p: 'images/x.png' },
          { id: 'img3', p: 'data:image/png;base64,' + png.toString('base64') },
          precomp,
        ],
      }),
      sourceUrl: 'https://remote.example.org/scene/data.json',
    },
    s.io,
  );
  assert.equal(result.imageCount, 1);
  assert.deepEqual(s.reads, ['https://remote.example.org/scene/images/x.png']);
  assert.equal(s.uploads.length, 1);
  const doc = JSON.parse(result.jsonSource);
  assert.ok(result.moduleSource.startsWith('export default ' + result.jsonSource + ';\n'));
  assert.equal(result.moduleSource, 'export default ' + result.jsonSource + ';\n');
  const roundTrip = await convertLottie(
    {
      name: 'export.js',
      bytes: Buffer.from('// Lottie JSON: https://example.org/a.json\n' + result.moduleSource),
    },
    storage().io,
  );
  assert.equal(roundTrip.jsonSource, result.jsonSource);
  const legacy = await convertLottie(
    { name: 'legacy.js', bytes: Buffer.from(result.moduleSource + nativeImageLoader) },
    storage().io,
  );
  assert.equal(legacy.moduleSource, result.moduleSource);
  assert.deepEqual(doc.layers, animation.layers);
  assert.deepEqual(doc.assets[3], precomp);
  for (const asset of doc.assets.slice(0, 3))
    assert.deepEqual(
      [asset.u, asset.e, asset.p],
      ['', 1, 'https://images.example.org/' + s.uploads[0]],
    );
});

test('无图片的纯矢量动画保留全部字段', async () => {
  const doc = { ...animation, layers: [{ ty: 4, shapes: [] }] };
  const s = storage();
  const result = await convertLottie(input(doc), s.io);
  assert.equal(result.imageCount, 0);
  assert.equal(result.moduleSource, 'export default ' + result.jsonSource + ';\n');
  assert.deepEqual(JSON.parse(result.jsonSource), doc);
  assert.deepEqual(s.uploads, []);
});

test('从 ZIP 内嵌套动画目录解析相对图片，缺少文件一次列出', async () => {
  const doc = { ...animation, assets: [{ id: 'img', u: '../images/', p: 'a.png' }] };
  const s = storage();
  const archive = Buffer.from(
    zipSync({ 'pkg/animations/ch.json': input(doc).bytes, 'pkg/images/a.png': png }),
  );
  assert.equal((await convertLottie({ name: 'ch.zip', bytes: archive }, s.io)).imageCount, 1);
  assert.equal(s.reads.length, 0);
  const incomplete = {
    ...animation,
    assets: [
      { id: 'img', p: 'images/x.png' },
      { id: 'b', p: 'images/b.png' },
    ],
  };
  await assert.rejects(convertLottie(input(incomplete), s.io), /images\/x.png.*images\/b.png/);
  assert.deepEqual(s.uploads.length, 1);
});

test('静态 JS 解析支持示例中的 WebP 判断，仅下载原图，拒绝函数和运行时代码', async () => {
  const sample =
    'export default {fr:24,ip:0,op:48,w:760,h:950,layers:[],assets:[{id:"img",p:`https://images.example.org/ch.png${typeof window === "object" && window?.__WEBP_SUPPORT__ ? "_.webp" : ""}`, e:1,},],};';
  const s = storage();
  const result = await convertLottie({ name: 'ch.js', bytes: Buffer.from(sample) }, s.io);
  assert.equal(result.imageCount, 1);
  assert.deepEqual(s.reads, ['https://images.example.org/ch.png']);
  for (const source of [
    'export default getAnimation();',
    'const x=1; export default {};',
    'export default {x:`hello${alert(1)}`};',
    'export default {get x(){return 1}}',
  ]) {
    await assert.rejects(
      convertLottie({ name: 'unsafe.js', bytes: Buffer.from(source) }, s.io),
      LottieInputError,
    );
  }
});

test('格式错误、可执行表达式、外部字体与图片协议会在保存或上传前报错', async () => {
  const s = storage();
  for (const doc of [
    {},
    { ...animation, layers: [{ ks: { p: { x: 'time * 100' } } }] },
    { ...animation, fonts: { list: [{ fPath: 'https://example.org/font.css' }] } },
    { ...animation, assets: [{ p: 'file:///local.png' }] },
    { ...animation, assets: [{ t: 3, p: 'footage.json' }] },
  ]) {
    await assert.rejects(convertLottie(input(doc), s.io), LottieInputError);
  }
  const doc = {
    ...animation,
    assets: [
      { id: 'img', p: 'https://example.org/x.png' },
      { id: 'invalid', p: 'data:image/png;base64,AAAA' },
    ],
  };
  await assert.rejects(convertLottie(input(doc), s.io), LottieInputError);
  assert.equal(s.uploads.length, 0);
});

test('归档中歧义的动画入口和越界图片路径直接报错', async () => {
  const s = storage();
  const bytes = input({ ...animation, assets: [{ id: 'img', p: '../../outside.png' }] }).bytes;
  await assert.rejects(
    convertLottie(
      { name: 'a.zip', bytes: Buffer.from(zipSync({ 'x.json': bytes, 'y.js': bytes })) },
      s.io,
    ),
    /一个动画/,
  );
  await assert.rejects(
    convertLottie({ name: 'a.zip', bytes: Buffer.from(zipSync({ 'x.json': bytes })) }, s.io),
    /超出/,
  );
});
