import { useState, type FormEvent } from 'react';
import { Modal, Button, Alert } from 'antd';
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

export function RepositoryFields({
  binding,
  push = false,
}: {
  binding?: Session['repository'];
  push?: boolean;
}) {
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
      <small>
        支持 GitHub、GitLab.com 和 Gitee。
        {push
          ? '推送需要仓库写权限。'
          : '使用平台模板编译 React 源码。导入的源码和资源将对工作区成员可见。'}
      </small>
      <label htmlFor="git-branch">{push ? '已有分支 / 新分支的起点' : '分支'}</label>
      <input
        id="git-branch"
        name="branch"
        readOnly={!!binding}
        defaultValue={binding?.branch}
        placeholder="留空使用默认分支"
      />
      {
        <input
          name="newBranch"
          defaultValue={binding?.newBranch}
          aria-label="新建分支"
          placeholder="新分支名（可选，确认推送时创建）"
        />
      }
      <label htmlFor="git-root">{push ? '目标目录' : '项目目录'}</label>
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
        required={push}
        placeholder={push ? '个人访问令牌，仅本次使用' : '公开仓库可留空，私有仓库填写令牌'}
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
              <RepositoryFields push binding={binding} />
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
                    {review.target} · {review.changes.length} 个变更
                  </strong>
                  {review.changes.length > 0 && (
                    <>
                      <div style={{ maxHeight: 100, overflow: 'auto' }}>
                        {review.changes.map((path) => (
                          <div key={path}>{path}</div>
                        ))}
                      </div>
                      <pre style={{ maxHeight: 260, overflow: 'auto' }}>{review.diff}</pre>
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
