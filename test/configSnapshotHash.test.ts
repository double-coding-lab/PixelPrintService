import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createConfigSnapshot,
  parseWorkspaceConfigs,
  restoreConfigSnapshot,
  type WorkspaceConfigs,
} from '../src/functions/d2c/utils/config';
import { restoreExecutionWorkspace } from '../src/functions/d2c/run/workspace';
import { readTemplateResources } from '../src/functions/d2c/workspace/resources';

/** 模拟 JSON 存储重新排列所有对象字段；数组顺序和字段值保持原样。 */
function reorder(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reorder);
  if (!value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .reverse()
      .map((key) => [key, reorder(record[key])]),
  );
}

const bundlePromise = readTemplateResources(path.resolve('pixelprint'));

/** 复现旧版对校验后配置直接 JSON.stringify 的摘要算法。 */
function legacyHash(config: unknown) {
  return createHash('sha256').update(JSON.stringify(config)).digest('hex');
}

test('所有生成目标的配置摘要在 JSON 字段重排后保持一致', async () => {
  const { defaultConfigs } = await bundlePromise;
  for (const target of Object.keys(defaultConfigs) as (keyof WorkspaceConfigs)[]) {
    const original = createConfigSnapshot(defaultConfigs, target, 1, 'fixed-resource');
    const shuffled = reorder(original) as typeof original;
    const recreated = createConfigSnapshot(
      { ...defaultConfigs, [target]: shuffled.config },
      target,
      1,
      'fixed-resource',
    );
    assert.equal(recreated.hash, original.hash, target);
    assert.deepEqual(restoreConfigSnapshot(shuffled, defaultConfigs).config, recreated.config);
  }
});

test('摘要保留数组顺序、空值、Unicode 与扩展字段的内容差异', async () => {
  const { defaultConfigs } = await bundlePromise;
  const configs = structuredClone(defaultConfigs);
  configs.h5.custom = { labels: ['中文', '🍀'], optional: null, enabled: true };
  const original = createConfigSnapshot(configs, 'h5', 1, 'fixed');
  const shuffled = parseWorkspaceConfigs(reorder(configs));
  assert.equal(createConfigSnapshot(shuffled, 'h5', 1, 'fixed').hash, original.hash);
  for (const custom of [
    { labels: ['🍀', '中文'], optional: null, enabled: true },
    { labels: ['中文', '🍀'], optional: '', enabled: true },
    { labels: ['中文', '🍀'], optional: null, enabled: false },
  ]) {
    configs.h5.custom = custom;
    assert.notEqual(createConfigSnapshot(configs, 'h5', 1, 'fixed').hash, original.hash);
  }
});

test('旧摘要经数据库字段重排后可恢复，保留自定义值和原摘要身份', async () => {
  const { defaultConfigs } = await bundlePromise;
  for (const target of Object.keys(defaultConfigs) as (keyof WorkspaceConfigs)[]) {
    const configs = structuredClone(defaultConfigs);
    const config = configs[target]!;
    config.project.name = '历史自定义项目';
    config.unit.outputBase += 1;
    const legacy = createConfigSnapshot(configs, target, 2, 'fixed-resource');
    legacy.hash = legacyHash(legacy.config);
    const shuffled = reorder(legacy) as typeof legacy;
    const restored = restoreConfigSnapshot(shuffled, defaultConfigs);
    assert.equal(restored.config.project.name, '历史自定义项目');
    assert.equal(restored.config.unit.outputBase, config.unit.outputBase);
    assert.equal(restored.hash, legacy.hash);
    const changed = structuredClone(shuffled);
    changed.config.project.name = '内容被改动';
    assert.throws(() => restoreConfigSnapshot(changed, defaultConfigs), /配置摘要/);
  }
});

test('损坏摘要、字段增删与未知旧字段顺序不通过完整性校验', async () => {
  const { defaultConfigs } = await bundlePromise;
  const snapshot = createConfigSnapshot(defaultConfigs, 'h5', 1, 'fixed');
  for (const hash of ['0'.repeat(64), '', 'not-a-hash']) {
    assert.throws(() => restoreConfigSnapshot({ ...snapshot, hash }, defaultConfigs), /配置摘要/);
  }
  const changed = structuredClone(snapshot);
  changed.config.extra = true;
  assert.throws(() => restoreConfigSnapshot(changed, defaultConfigs), /配置摘要/);
  const legacy = structuredClone(snapshot);
  legacy.config.extra = { zebra: 1, alpha: 2, middle: 3 };
  legacy.hash = legacyHash(legacy.config);
  assert.throws(
    () => restoreConfigSnapshot(reorder(legacy) as typeof legacy, defaultConfigs),
    /配置摘要/,
  );
  const removed = createConfigSnapshot(
    { ...defaultConfigs, h5: { ...defaultConfigs.h5, removable: true } },
    'h5',
    1,
    'fixed',
  );
  delete removed.config.removable;
  assert.throws(() => restoreConfigSnapshot(removed, defaultConfigs), /配置摘要/);
});

test('旧快照真实恢复固定 Skill 与配置；损坏快照在创建目录前拒绝', async (t) => {
  const bundle = await bundlePromise;
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'config-hash-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const target of Object.keys(bundle.defaultConfigs) as (keyof WorkspaceConfigs)[]) {
    const snapshot = createConfigSnapshot(bundle.defaultConfigs, target, 1, 'resource-fixed');
    snapshot.hash = legacyHash(snapshot.config);
    const configSnapshot = reorder(snapshot) as typeof snapshot;
    const input = {
      workRoot: path.join(root, target),
      resourceRevisionId: 'resource-fixed',
      bundleHash: bundle.hash,
      bundleObject: {},
      configSnapshot,
      files: [],
      limits: { filesPerSession: 500, textFileBytes: 2097152, uploadBytes: 30000000 },
      store: {
        async load() {
          return bundle;
        },
      },
      assertLease: async () => {},
    };
    await assert.rejects(
      restoreExecutionWorkspace({
        ...input,
        configSnapshot: { ...configSnapshot, hash: '0'.repeat(64) },
      }),
      /配置摘要/,
    );
    await assert.rejects(fs.stat(input.workRoot), { code: 'ENOENT' });
    const restored = await restoreExecutionWorkspace(input);
    try {
      assert.ok((await fs.readFile(restored.skillFile, 'utf8')).length > 0);
      assert.deepEqual(
        JSON.parse(await fs.readFile(path.join(restored.workspace, 'pp-d2c.config.json'), 'utf8')),
        snapshot.config,
      );
      assert.equal(restored.configHash, snapshot.hash);
    } finally {
      await restored.dispose();
    }
  }
});
