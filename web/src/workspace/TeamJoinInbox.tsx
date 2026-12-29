import React, { useEffect, useState } from 'react';
import { Alert, Badge, Button, Empty, Modal, Space } from 'antd';
import Icon from '../components/Icon';
import { type ApiError, data, errorMessage, id } from './api';

type JoinMail = { requestId: string; teamName: string; applicantId: string };

/** 不可访问的会话允许发送申请，不返回团队名称或资源存在性。 */
export function RequestTeamAccess({
  workspaceId,
  sessionId,
  status,
}: {
  workspaceId: string;
  sessionId: string;
  status?: number;
}) {
  const [state, setState] = useState<'ready' | 'sending' | 'sent'>('ready');
  const [error, setError] = useState('');
  if (!sessionId || (status !== 403 && status !== 404)) return null;
  async function apply() {
    setState('sending');
    setError('');
    try {
      await data(
        '/workspaces/' + id(workspaceId) + '/sessions/' + id(sessionId) + '/join-requests',
        { method: 'POST' },
      );
      setState('sent');
    } catch (e) {
      setError(errorMessage(e));
      setState('ready');
    }
  }
  return (
    <Space direction="vertical">
      {state === 'sent' ? (
        <span role="status">申请已提交。如该会话属于团队，团队创建人可在站内信审批。</span>
      ) : (
        <Button loading={state === 'sending'} onClick={() => void apply()}>
          申请加入团队
        </Button>
      )}
      {error && <span role="alert">{error}</span>}
    </Space>
  );
}

/** 站内信只列出当前账号有权审批的申请。飞书链接打开此窗口，不自动同意。 */
export function TeamJoinInbox() {
  const [open, setOpen] = useState(
    () => new URLSearchParams(window.location.search).get('teamInbox') === '1',
  );
  const [rows, setRows] = useState<JoinMail[]>([]);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.has('teamInbox')) {
      url.searchParams.delete('teamInbox');
      window.history.replaceState(window.history.state, '', url);
    }
    const controller = new AbortController();
    let reading = false;
    let refreshQueued = false;
    async function refresh() {
      if (document.hidden || controller.signal.aborted) return;
      if (reading) {
        refreshQueued = true;
        return;
      }
      reading = true;
      try {
        const result = await data<JoinMail[]>('/team-join-inbox', { signal: controller.signal });
        if (!controller.signal.aborted) setRows(result);
      } catch (e) {
        if (open && !controller.signal.aborted) setError(errorMessage(e));
      } finally {
        reading = false;
        if (!controller.signal.aborted) setLoading(false);
        if (refreshQueued) {
          refreshQueued = false;
          void refresh();
        }
      }
    }
    setLoading(open);
    setError('');
    void refresh();
    const timer = window.setInterval(refresh, 30000);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [open, revision]);
  async function decide(requestId: string, approve: boolean) {
    setBusy(requestId);
    setError('');
    try {
      await data('/team-join-inbox/' + id(requestId) + '/decision', {
        method: 'POST',
        body: JSON.stringify({ approve }),
      });
      setRows((current) => current.filter((row) => row.requestId !== requestId));
      setRevision((v) => v + 1);
    } catch (e) {
      if ((e as ApiError).status === 404) setRevision((v) => v + 1);
      setError(errorMessage(e));
    } finally {
      setBusy('');
    }
  }
  return (
    <>
      <Button
        type="text"
        className="team-inbox-trigger"
        title="站内信"
        aria-label={rows.length ? '站内信，有待审批申请' : '站内信'}
        onClick={() => setOpen(true)}
        icon={
          <Badge dot={rows.length > 0}>
            <Icon name="mail" />
          </Badge>
        }
      />
      <Modal
        title="站内信 · 加入团队申请"
        open={open}
        onCancel={() => setOpen(false)}
        footer={
          <Button onClick={() => setRevision((n) => n + 1)} loading={loading}>
            刷新
          </Button>
        }
      >
        {error && <Alert type="error" message={error} />}
        {loading ? (
          <p role="status">正在读取申请…</p>
        ) : !rows.length ? (
          !error && <Empty description="暂无待审批申请" />
        ) : (
          <ul>
            {rows.map((row) => (
              <li key={row.requestId}>
                <p>
                  <strong>{row.applicantId}</strong> 申请加入「{row.teamName}」
                </p>
                <Space>
                  <Button
                    type="primary"
                    disabled={!!busy}
                    onClick={() => void decide(row.requestId, true)}
                  >
                    同意申请
                  </Button>
                  <Button disabled={!!busy} onClick={() => void decide(row.requestId, false)}>
                    拒绝
                  </Button>
                </Space>
              </li>
            ))}
          </ul>
        )}
      </Modal>
    </>
  );
}
