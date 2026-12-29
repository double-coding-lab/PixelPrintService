import { useContext, useLayoutEffect, useRef, useState } from 'react';
import { Alert, Button, Modal, Select } from 'antd';
import { SessionBranchContext } from './SessionBranchContext';
import { data, errorMessage, id } from './api';
import { RepositoryAccess } from './Repository';
import type { Session } from './types';

type Head = { branch: string; sha: string };
type Heads = { heads: Head[]; defaultBranch?: string };
type Snapshot = Pick<Session, 'workspaceId' | 'sessionId' | 'repository'> & { reused: boolean };
type Props = {
  sessionId: string;
  source: NonNullable<Session['repository']>;
  fileRevision?: number;
  busy: boolean;
};

/** Keep the existing workbench navigation guard and per-user session draft store. */
export default function RepositorySnapshot({ sessionId, source, fileRevision, busy }: Props) {
  const navigation = useContext(SessionBranchContext);
  const workspaceId = navigation?.preferredWorkspaceId;
  const [mode, setMode] = useState<'switch' | 'refresh'>();
  const [heads, setHeads] = useState<Heads>();
  const [target, setTarget] = useState<Head>();
  const [pending, setPending] = useState<'list' | 'open'>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const active = useRef<AbortController | null>(null);
  const form = useRef<HTMLFormElement>(null);
  const disabled = busy || !fileRevision;
  useLayoutEffect(() => () => active.current?.abort(), []);
  if (!navigation || !workspaceId) return null;

  function reset() {
    active.current?.abort();
    active.current = null;
    setHeads(undefined);
    setTarget(undefined);
    setPending(undefined);
    setError('');
    setNotice('');
  }
  function close() {
    form.current?.reset();
    reset();
    setMode(undefined);
  }

  /** Invalidate both list and import responses when the dialog, session or credentials change. */
  async function load(action: 'list' | 'open') {
    if (disabled || active.current || !form.current || !navigation || !workspaceId) return;
    const selected = mode === 'refresh' ? { branch: source.branch } : target;
    if (action === 'open' && !selected) return;
    const values = new FormData(form.current);
    const controller = new AbortController();
    active.current = controller;
    setPending(action);
    setError('');
    setNotice('');
    if (action === 'list') {
      setHeads(undefined);
      setTarget(undefined);
    }
    try {
      const path = '/sessions/' + id(sessionId) + '/repository-snapshot';
      const options = {
        method: 'POST',
        signal: controller.signal,
        body: JSON.stringify({
          workspaceId,
          source,
          fileRevision,
          username: String(values.get('username') || '').trim(),
          token: String(values.get('token') || '').trim(),
          target: action === 'open' ? selected : undefined,
        }),
      };
      if (action === 'list') {
        const list = await data<Heads>(path, options);
        if (!controller.signal.aborted) setHeads(list);
        return;
      }
      const next = await data<Snapshot>(path, options);
      if (controller.signal.aborted) return;
      if (
        !next.sessionId ||
        next.workspaceId !== workspaceId ||
        next.repository?.url !== source.url ||
        next.repository.root !== source.root ||
        next.repository.branch !== selected?.branch ||
        (target && next.repository.sha !== target.sha)
      )
        throw new Error('仓库版本不匹配，请重试');
      if (next.sessionId === sessionId) {
        setNotice('远端没有新提交。当前文件和草稿已保留。');
        return;
      }
      close();
      navigation.onOpenSession(workspaceId, next.sessionId);
    } catch (reason) {
      if (!controller.signal.aborted) setError(errorMessage(reason));
    } finally {
      if (active.current === controller) {
        active.current = null;
        setPending(undefined);
      }
    }
  }
  const switching = mode === 'switch';
  return (
    <>
      <div className="repo-snapshot-actions">
        <Button size="small" disabled={disabled} onClick={() => setMode('switch')}>
          切换分支
        </Button>
        <Button size="small" disabled={disabled} onClick={() => setMode('refresh')}>
          刷新远端
        </Button>
      </div>
      <Modal
        title={switching ? '切换分支' : '刷新远端'}
        open={!!mode}
        footer={null}
        destroyOnHidden
        maskClosable={false}
        onCancel={close}
      >
        <form
          ref={form}
          className="compact-form repo-snapshot-form"
          onSubmit={(event) => {
            event.preventDefault();
            void load(switching && !heads ? 'list' : 'open');
          }}
        >
          <div className="repo-import-info">
            <strong>
              {source.branch} · {source.sha.slice(0, 8)}
            </strong>
            　/{source.root}
            <div>
              保留当前会话及其修改。相同分支、目录和提交会打开你已有的会话（含已保存的修改），新版本将单独导入。推送前需重新审阅。
            </div>
          </div>
          {navigation.disabled && (
            <Alert
              type="warning"
              showIcon
              title="请先核对未保存的内容"
              description="文字草稿按会话保存在当前浏览器。附件、未保存的编辑及浏览器无法保存的文字不会随会话切换，请先保存。"
            />
          )}
          {source.newBranch && (
            <Alert
              type="info"
              showIcon
              title={
                '待创建的分支 ' + source.newBranch + ' 尚未推送，当前远端分支为 ' + source.branch
              }
            />
          )}
          <RepositoryAccess disabled={!!pending} onChange={reset} />
          {switching && (
            <>
              <div className="repo-address">
                <Select
                  aria-label="远端分支"
                  showSearch
                  placeholder="选择远端分支"
                  disabled={!heads || !!pending}
                  value={target?.branch}
                  options={heads?.heads.map(({ branch, sha }) => ({
                    value: branch,
                    label:
                      branch +
                      ' · ' +
                      sha.slice(0, 8) +
                      (branch === source.branch
                        ? '（当前）'
                        : branch === heads.defaultBranch
                          ? '（默认）'
                          : ''),
                    disabled: branch === source.branch,
                  }))}
                  onChange={(name) => {
                    setTarget(heads?.heads.find((item) => item.branch === name));
                    setError('');
                  }}
                />
                <Button
                  htmlType="button"
                  type={heads ? 'default' : 'primary'}
                  loading={pending === 'list'}
                  disabled={!!pending || disabled}
                  onClick={() => void load('list')}
                >
                  {heads ? '重新加载分支' : '加载分支'}
                </Button>
              </div>
              {heads && !heads.heads.some((item) => item.branch !== source.branch) && (
                <small>没有其他可切换的分支。</small>
              )}
            </>
          )}
          {error && <Alert type="error" showIcon title={error} />}
          {notice && <Alert type="success" showIcon title={notice} />}
          <div className="dialog-actions">
            <Button onClick={close}>{notice ? '关闭' : '取消'}</Button>
            {(!switching || heads) && (
              <Button
                type="primary"
                htmlType="submit"
                loading={pending === 'open'}
                disabled={disabled || !!pending || (switching && !target)}
              >
                {switching ? '打开所选分支' : '检查并打开最新版本'}
              </Button>
            )}
          </div>
        </form>
      </Modal>
    </>
  );
}
