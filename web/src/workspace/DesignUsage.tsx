import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Empty, Modal, Table } from 'antd';
import type { DesignUsageReport, DesignUsageRow } from '../../../src/shared/designUsage';
import Icon from '../components/Icon';
import { PandaSkeleton } from '../components/PandaLoading';
import { data, errorMessage } from './api';
import './designUsage.css';

/** 零用量与缺少上报分别展示。 */
function count(value: number | null) {
  return value === null ? '未知' : value.toLocaleString('zh-CN');
}

/** 缓存率由服务端合并各轮有效输入后计算。 */
function rate(value: number | null) {
  return value === null ? '未知' : (value * 100).toFixed(2) + '%';
}

/** 工作区的个人统计独立于当前目录筛选；关闭时取消查询与下载。 */
export default function DesignUsage({ disabled }: { disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  const [report, setReport] = useState<DesignUsageReport>();
  const [error, setError] = useState('');
  const [downloading, setDownloading] = useState(false);
  const downloadController = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    data<DesignUsageReport>('/design-usage', { signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) setReport(result);
      })
      .catch((reason) => {
        if (!controller.signal.aborted) setError(errorMessage(reason));
      });
    return () => {
      controller.abort();
      downloadController.current?.abort();
    };
  }, [open, revision]);

  /** 刷新时清空旧权限快照和错误。 */
  function refresh() {
    setError('');
    setReport(undefined);
    setDownloading(false);
    setRevision((n) => n + 1);
    setOpen(true);
  }

  /** 下载使用独立的权限快照，避免把登录页或错误包保存成表格。 */
  async function download() {
    const controller = new AbortController();
    downloadController.current = controller;
    setDownloading(true);
    setError('');
    try {
      const response = await fetch('/api/d2c/design-usage?format=csv', {
        signal: controller.signal,
        credentials: 'same-origin',
        redirect: 'error',
        cache: 'no-store',
        headers: { 'X-Requested-With': 'PixelPrint' },
      });
      if (!response.ok || !response.headers.get('content-type')?.startsWith('text/csv'))
        throw new Error();
      const blob = await response.blob();
      if (controller.signal.aborted) return;
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = 'design-usage.csv';
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    } catch {
      if (!controller.signal.aborted) setError('下载失败，请检查登录状态并重试');
    } finally {
      if (!controller.signal.aborted) setDownloading(false);
    }
  }
  const totals = report?.totals;
  return (
    <>
      <button
        type="button"
        className="workspace-space-button design-usage-entry"
        disabled={disabled}
        onClick={refresh}
      >
        <Icon name="activity" />
        <span>设计稿用量</span>
      </button>
      <Modal
        title="我的设计稿用量"
        width={900}
        open={open}
        onCancel={() => setOpen(false)}
        footer={
          <>
            <Button onClick={refresh} disabled={downloading || (!report && !error)}>
              刷新
            </Button>
            <Button
              type="primary"
              icon={<Icon name="download" />}
              disabled={!report?.rows.length}
              loading={downloading}
              onClick={() => void download()}
            >
              下载 CSV
            </Button>
          </>
        }
      >
        <div className="design-usage">
          <p>
            统计所有可访问空间中由你发起的轮次，按会话主稿的文件和节点合并。同一任务续跑只计一次，每轮用量分别累加。
          </p>
          {error && <Alert type="error" showIcon title={error} />}
          {!report && !error && <PandaSkeleton active paragraph={{ rows: 4 }} />}
          {report?.truncated && (
            <Alert
              type="warning"
              showIcon
              title={`仅统计本人最近 ${report.runLimit} 轮内的可见设计稿，下载范围相同`}
            />
          )}
          {report &&
            totals &&
            (report.rows.length ? (
              <>
                <div className="design-usage-summary">
                  <div>
                    设计稿 / 会话
                    <strong>
                      {report.rows.length} / {totals.sessionCount}
                    </strong>
                  </div>
                  <div>
                    任务 / 轮次
                    <strong>
                      {totals.taskCount} / {totals.runCount}
                    </strong>
                  </div>
                  <div>
                    已报输入 Token<strong>{count(totals.inputTokens)}</strong>
                  </div>
                  <div>
                    已报输出 Token<strong>{count(totals.outputTokens)}</strong>
                  </div>
                  <div>
                    缓存命中率<strong>{rate(totals.cacheHitRate)}</strong>
                  </div>
                </div>
                <Table<DesignUsageRow>
                  size="small"
                  rowKey="reference"
                  dataSource={report.rows}
                  scroll={{ x: 755 }}
                  pagination={{ pageSize: 8, showSizeChanger: false, hideOnSinglePage: true }}
                  columns={[
                    {
                      title: '设计稿',
                      render: (_, row) => (
                        <div className="design-usage-name">
                          {row.displayName}
                          <small>{row.reference}</small>
                        </div>
                      ),
                    },
                    { title: '会话', dataIndex: 'sessionCount', align: 'right' },
                    { title: '任务', dataIndex: 'taskCount', align: 'right' },
                    { title: '轮次', dataIndex: 'runCount', align: 'right' },
                    { title: '输入', dataIndex: 'inputTokens', align: 'right', render: count },
                    { title: '输出', dataIndex: 'outputTokens', align: 'right', render: count },
                    {
                      title: '缓存命中率',
                      dataIndex: 'cacheHitRate',
                      align: 'right',
                      render: rate,
                    },
                    {
                      title: '用量上报',
                      render: (_, row) =>
                        row.complete
                          ? '完整'
                          : row.inputTokens === null && row.outputTokens === null
                            ? '未知'
                            : '部分',
                    },
                  ]}
                />
                <p>
                  输入和输出只计已上报的 Token。缓存命中率按已上报缓存信息的输入加权（
                  {count(totals.cacheInputTokens)} Token）。CSV 使用设计稿代号，不含链接和名称。
                </p>
              </>
            ) : (
              <Empty description="暂无你发起且已绑定设计节点的轮次" />
            ))}
        </div>
      </Modal>
    </>
  );
}
