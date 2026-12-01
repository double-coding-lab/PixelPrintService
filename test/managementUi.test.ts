import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { build } from 'esbuild';
import {
  mayRenameWorkspace,
  mayChangeWorkspaceTeam,
  mayDeleteWorkspace,
  mayRenameSession,
  mayDeleteSession,
} from '../web/src/workspace/managementPermissions';
import { formatCreatorLabel } from '../web/src/workspace/creatorLabel';
import type { Workspace, Session } from '../web/src/workspace/types';

const workspace = { isOwner: true } as Workspace;

test('服务端显式管理能力覆盖旧owner字段，缺少会话能力时关闭入口', () => {
  assert.equal(mayRenameWorkspace(workspace), true);
  assert.equal(mayDeleteWorkspace(workspace), true);
  const denied = { ...workspace, canRename: false, canChangeTeam: false, canDelete: false };
  assert.equal(mayRenameWorkspace(denied), false);
  assert.equal(mayChangeWorkspaceTeam(denied), false);
  assert.equal(mayDeleteWorkspace(denied), false);
  assert.equal(mayRenameSession({ createdUserId: 'mine' } as Session), false);
  assert.equal(mayDeleteSession({ createdUserId: 'mine' } as Session), false);
});

test('上层只删除，创建者与公共空间成员的修改入口分别按能力开放', () => {
  const upper = {
    isOwner: false,
    canRename: false,
    canChangeTeam: false,
    canDelete: true,
  } as Workspace;
  assert.equal(mayRenameWorkspace(upper), false);
  assert.equal(mayChangeWorkspaceTeam(upper), false);
  assert.equal(mayDeleteWorkspace(upper), true);
  assert.equal(mayRenameSession({ canRename: false, canDelete: true } as Session), false);
  assert.equal(mayDeleteSession({ canRename: false, canDelete: true } as Session), true);
  assert.equal(
    mayDeleteWorkspace({
      teamId: 'pixelprint-public',
      isOwner: false,
      canDelete: false,
    } as Workspace),
    false,
  );
});

test('会话菜单直接展示创建人，历史缺失不猜造身份', async () => {
  const compiled = await build({
    stdin: {
      contents: "export {default} from './web/src/workspace/SessionMenuItem';",
      resolveDir: process.cwd(),
    },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'esm',
    jsx: 'automatic',
    plugins: [
      {
        name: 'shared-react',
        setup(builder) {
          builder.onResolve(
            { filter: /^(react(?:\/.*)?|react-dom(?:\/.*)?|antd)$/ },
            ({ path }) => ({ path: import.meta.resolve(path), external: true }),
          );
        },
      },
    ],
  });
  const Component = (
    await import(
      `data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`
    )
  ).default;
  const common = { selected: false, disabled: false, onSelect: () => {} };
  const html = renderToStaticMarkup(
    createElement(Component, {
      ...common,
      session: {
        name: '首页',
        target: 'h5',
        fileRevision: 1,
        creatorName: '张三',
        createdUserId: 'alice',
      },
    }),
  );
  assert.match(html, /创建人：/);
  assert.match(html, /张三/);
  assert.match(html, /alice/);
  const legacy = renderToStaticMarkup(
    createElement(Component, {
      ...common,
      session: { name: '历史会话', target: 'h5', fileRevision: 1 },
    }),
  );
  assert.match(legacy, /未记录/);
});

test('社区创建人姓名与账号摘要兼容GitHub和访客，缺失不猜造身份', () => {
  assert.equal(formatCreatorLabel('github-123', 'Alice'), 'Alice（github-123）');
  assert.equal(formatCreatorLabel('guest-123', null), 'guest-123');
  assert.equal(formatCreatorLabel(null, '旧姓名'), '旧姓名');
  assert.equal(formatCreatorLabel(null, null), '未记录');
  assert.equal(formatCreatorLabel(' Alice ', 'alice'), 'alice');
});
