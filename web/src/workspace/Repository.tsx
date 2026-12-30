import './repository.css';
import { useEffect, useState, useRef, type FormEvent } from 'react';
import { Modal, Button, Alert, Select } from 'antd';
import { data, id, errorMessage } from './api';
import type { Session } from './types';
type Review = {
  changes: string[];
  target: string;
  plan: string;
  diff: string;
  commit?: string;
  binding: Session['repository'];
};

/** Credentials exist only in this form and the active request. */
export function remote(form: HTMLFormElement) {
  const values = new FormData(form);
  return Object.fromEntries(
    ['url', 'branch', 'newBranch', 'root', 'username', 'token'].map((k) => [
      k,
      String(values.get(k) || '').trim(),
    ]),
  );
}

/** Shared one-request access fields for imports and snapshot navigation. */
export function RepositoryAccess({
  disabled,
  onChange,
}: {
  disabled: boolean;
  onChange: () => void;
}) {
  return (
    <details className="repo-access">
      <summary>私有仓库授权（公开仓库可跳过）</summary>
      <input
        name="username"
        aria-label="Git 用户名"
        autoComplete="off"
        placeholder="Git 用户名（Gitee 私仓请填写）"
        disabled={disabled}
        onChange={onChange}
      />
      <input
        name="token"
        aria-label="个人访问令牌"
        type="password"
        autoComplete="new-password"
        placeholder="个人访问令牌，仅本次使用"
        disabled={disabled}
        onChange={onChange}
      />
    </details>
  );
}

type Sources = {
  branches: string[];
  branch: string;
  defaultBranch?: string;
  directories: string[];
};

/** Read only the remote tree. Credentials stay in the current form until it closes. */
export function RepositoryPicker({
  workspace,
  disabled,
  onReady,
  onSuggestedName,
}: {
  workspace: string;
  disabled: boolean;
  onSuggestedName: (name: string) => void;
  onReady: (ready: boolean) => void;
}) {
  const active = useRef<AbortController | null>(null);
  const address = useRef<HTMLInputElement>(null);
  const [level, setLevel] = useState<Sources>();
  const [root, setRoot] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(
    () => () => {
      active.current?.abort();
      onReady(false);
    },
    [onReady],
  );
  function reset() {
    active.current?.abort();
    setBusy(false);
    setLevel(undefined);
    setError('');
    setRoot('');
    onReady(false);
  }
  async function load(branch = '') {
    const form = address.current?.form;
    if (!form || disabled || !address.current?.reportValidity()) return;
    const { url, username, token } = remote(form);
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setError('');
    setBusy(true);
    onReady(false);
    try {
      const next = await data<Sources>(workspace + '/repository-sources', {
        method: 'POST',
        signal: controller.signal,
        body: JSON.stringify({ url, username, token, branch }),
      });
      if (controller.signal.aborted) return;
      setLevel(next);
      setRoot('');
      onReady(next.directories.includes(''));
    } catch (e) {
      if (!controller.signal.aborted) setError(errorMessage(e));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return (
    <>
      <label htmlFor="git-url">仓库 HTTPS 地址</label>
      <div className="repo-address">
        <input
          ref={address}
          id="git-url"
          name="url"
          type="url"
          required
          disabled={disabled}
          placeholder="https://github.com/owner/project"
          onChange={(event) => {
            reset();
            let name = '';
            try {
              const parts = new URL(event.target.value).pathname.split('/').filter(Boolean);
              if (parts.length >= 2) name = parts.at(-1)!.replace(/\.git$/i, '');
            } catch {
              /* 地址尚未输入完整 */
            }
            onSuggestedName(name.slice(0, 128));
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              if (!busy) void load();
            }
          }}
        />
        <Button
          type={level ? 'default' : 'primary'}
          loading={busy}
          disabled={disabled}
          onClick={() => void load()}
        >
          {level ? '重新加载' : '加载仓库'}
        </Button>
      </div>
      <RepositoryAccess disabled={disabled} onChange={reset} />
      {!level && (
        <small>
          支持 GitHub、GitLab.com 和
          Gitee。有会话权限的成员可共同编辑和预览。访问私有远端时需使用本人的 Git 凭据。
        </small>
      )}
      {error && <Alert showIcon type="error" title={error} />}
      {level && (
        <>
          <label htmlFor="git-branch">已有分支</label>
          <Select
            id="git-branch"
            showSearch
            value={level.branch}
            disabled={busy || disabled}
            options={level.branches.map((name) => ({
              value: name,
              label: name + (name === level.defaultBranch ? '（默认）' : ''),
            }))}
            onChange={(value) => void load(value)}
            notFoundContent="未找到分支"
          />
          <input type="hidden" name="branch" value={level.branch} />
          <label htmlFor="git-root">项目目录</label>
          <Select
            id="git-root"
            showSearch={{ optionFilterProp: 'label' }}
            disabled={busy || disabled || !!error || !level.directories.length}
            placeholder="选择包含 React 页面的目录"
            value={level.directories.length ? root : undefined}
            options={level.directories.map((dir) => ({
              value: dir,
              label: dir ? '/' + dir : '/ 仓库根目录',
            }))}
            onChange={setRoot}
          />
          <input type="hidden" name="root" value={root} />
          {level.directories.length > 0 ? (
            <div className="repo-import-info">
              会话根目录对应仓库的 /{root}。使用平台模板预览，导入内容对工作区成员可见。
            </div>
          ) : (
            <Alert type="warning" showIcon title="未找到 JSX 或 TSX 页面，请切换分支。" />
          )}
          <input
            name="newBranch"
            disabled={disabled || busy}
            aria-label="新建分支"
            placeholder="新分支名（可选，确认推送时创建）"
          />
        </>
      )}
    </>
  );
}

function RepositoryFields({ binding }: { binding?: Session['repository'] }) {
  return (
    <>
      <label htmlFor="git-url">仓库 HTTPS 地址</label>
      <input
        id="git-url"
        name="url"
        type="url"
        required
        readOnly={!!binding}
        defaultValue={binding?.url}
        placeholder="https://github.com/owner/project"
      />
      <small>支持 GitHub、GitLab.com 和 Gitee。推送需要仓库写权限。</small>
      <label htmlFor="git-branch">已有分支 / 新分支的起点</label>
      <input
        id="git-branch"
        name="branch"
        readOnly={!!binding}
        defaultValue={binding?.branch}
        placeholder="留空使用默认分支"
      />
      <input
        name="newBranch"
        defaultValue={binding?.newBranch}
        aria-label="新建分支"
        placeholder="新分支名（可选，确认推送时创建）"
      />
      <label htmlFor="git-root">目标目录</label>
      <input
        id="git-root"
        name="root"
        readOnly={!!binding}
        defaultValue={binding?.root}
        placeholder="留空使用仓库根目录"
      />
      <label htmlFor="git-user">个人访问令牌登录</label>
      <input
        id="git-user"
        name="username"
        autoComplete="off"
        placeholder="Git 用户名（Gitee 请填写）"
      />
      <input
        name="token"
        aria-label="个人访问令牌"
        type="password"
        autoComplete="new-password"
        required
        placeholder="个人访问令牌，仅本次使用"
      />
    </>
  );
}

export function RepositoryDelivery({
  session,
  busy,
  onPushed,
}: {
  session: Session;
  busy: boolean;
  onPushed: (binding: Session['repository']) => void;
}) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [review, setReview] = useState<Review>();
  const [error, setError] = useState('');
  const binding = session.repository;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || busy) return;
    const form = event.currentTarget;
    const confirmed =
      (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'confirm';
    if (confirmed && !review?.changes.length) return;
    if (remote(form).url.startsWith('https://gitee.com/') && !remote(form).username) {
      setError('请填写 Gitee 用户名');
      return;
    }
    setPending(true);
    setError('');
    try {
      const result = await data<Review>(
        '/sessions/' + id(session.sessionId) + '/repository-delivery',
        {
          method: 'POST',
          body: JSON.stringify({
            remote: remote(form),
            message: new FormData(form).get('message'),
            plan: confirmed ? review?.plan : undefined,
          }),
        },
      );
      if (result.commit && binding) onPushed(result.binding);
      setReview(result);
    } catch (e) {
      setReview(undefined);
      setError(errorMessage(e));
    } finally {
      setPending(false);
    }
  }
  return (
    <>
      <Button size="small" disabled={busy} onClick={() => setOpen(true)}>
        推送代码
      </Button>
      <Modal
        title="推送到代码仓库"
        open={open}
        width={680}
        destroyOnHidden
        footer={null}
        maskClosable={false}
        closable={!pending}
        onCancel={() => {
          if (!pending) {
            setOpen(false);
            setReview(undefined);
            setError('');
          }
        }}
      >
        {review?.commit ? (
          <Alert
            type="success"
            showIcon
            title={'已推送至 ' + review.binding?.branch}
            description={review.commit}
          />
        ) : (
          <form className="compact-form" onSubmit={submit} onChange={() => setReview(undefined)}>
            <fieldset
              disabled={pending}
              style={{ display: 'grid', gap: 8, minWidth: 0, padding: 0, border: 0 }}
            >
              <RepositoryFields binding={binding} />
              <small>
                仅推送会话中已保存的源码和资源，不会删除远端文件。在线编辑的修改请先应用到工作区。
              </small>
              <input
                name="message"
                required
                maxLength={300}
                aria-label="提交说明"
                defaultValue={'更新 ' + session.name}
              />
              {error && <Alert type="error" title={error} />}
              {review && (
                <>
                  <strong>
                    推送到 {review.target} ·{' '}
                    {review.changes.length
                      ? review.changes.length + ' 个变更'
                      : '没有需要推送的变更'}
                  </strong>
                  {review.changes.length > 0 && (
                    <>
                      <div className="repo-changes">
                        {review.changes.map((path) => (
                          <div key={path}>{path}</div>
                        ))}
                      </div>
                      <pre className="repo-diff">{review.diff}</pre>
                    </>
                  )}
                </>
              )}
              <div className="dialog-actions">
                <Button htmlType="submit" loading={pending} disabled={busy}>
                  审阅变更
                </Button>
                {review && review.changes.length > 0 && (
                  <Button
                    type="primary"
                    htmlType="submit"
                    value="confirm"
                    disabled={busy || pending}
                  >
                    确认推送
                  </Button>
                )}
              </div>
            </fieldset>
          </form>
        )}
      </Modal>
    </>
  );
}
