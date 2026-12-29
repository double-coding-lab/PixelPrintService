import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Empty, Modal, Table } from 'antd';
import {
  usageViews,
  type DesignUsageReport,
  type DesignUsageRow,
  type DesignUsageChannel,
  type DesignUsageGroup,
  type DesignUsageTask,
  type DesignUsageFilter,
  type DesignUsageView,
} from '../../../src/shared/designUsage';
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

const labels: Record<DesignUsageView, string> = {
  rows: '设计稿',
  daily: '每日趋势',
  workspaces: '工作区',
  targets: '开发目标',
  channels: '模型渠道',
  tasks: '任务明细',
};

/** 查询与导出共用已应用的日期及下钻条件。 */
function usagePath(filter: DesignUsageFilter, downloadView?: DesignUsageView) {
  const query = new URLSearchParams();
  if (downloadView) {
    query.set('format', 'csv');
    if (downloadView !== 'rows') query.set('view', downloadView);
  }
  if (filter.from) query.set('from', filter.from);
  if (filter.to) query.set('to', filter.to);
  if (filter.group) query.set('group', filter.group);
  return '/design-usage' + (query.size ? '?' + query : '');
}

/** 明细用代号关联维度，保留工作区名、渠道名供本人在页面上辨认。 */
function TaskName({ task, names }: { task: DesignUsageTask; names: Map<string, string> }) {
  return (
    <div className="design-usage-name">
      {task.reference}
      <small>最近一轮 · {task.lastStatus ?? '未知'}</small>
      <small>
        {task.firstDay ?? '未知日期'}
        {task.lastDay !== task.firstDay && ' 至 ' + task.lastDay}
      </small>
      <small>
        {names.get(task.workspace)} · {task.target}
      </small>
      <small>
        {names.get(task.design)} · {task.design}
      </small>
      <small>{task.channels.map((id) => names.get(id)).join('、') || '渠道未知'}</small>
    </div>
  );
}

/** 同一份度量列用于各级汇总和任务明细。渠道没有独立的输入、输出 Token 计数。 */
function UsageTable({
  report,
  view,
  drill,
}: {
  report: DesignUsageReport;
  view: DesignUsageView;
  drill: (row: DesignUsageGroup) => void;
}) {
  const names = new Map(
    [...report.rows, ...report.workspaces, ...report.channels].map((row) => [
      row.reference,
      row.displayName,
    ]),
  );
  const maxRuns = Math.max(1, ...report.daily.map((row) => row.runCount));
  const byChannel = view === 'channels';
  const right = 'right' as const;
  return (
    <Table<DesignUsageRow | DesignUsageChannel>
      size="small"
      key={view}
      rowKey="reference"
      dataSource={report[view]}
      scroll={{ x: byChannel ? 720 : 990 }}
      pagination={{ pageSize: 8, showSizeChanger: false, hideOnSinglePage: true }}
      locale={{ emptyText: '暂无已上报的模型渠道' }}
      columns={[
        {
          title: view === 'daily' ? '日期 / 轮次趋势' : labels[view],
          width: view === 'tasks' ? 244 : 190,
          render: (_, row) =>
            view === 'tasks' ? (
              <TaskName task={row as DesignUsageTask} names={names} />
            ) : (
              <button
                type="button"
                className="design-usage-name design-usage-link"
                onClick={() => drill(row)}
                aria-label={'查看任务明细 · ' + row.displayName}
              >
                {row.displayName}
                {view === 'daily' && 'runCount' in row ? (
                  <span
                    className="design-usage-bar"
                    style={{ width: (row.runCount / maxRuns) * 100 + '%' }}
                  />
                ) : (
                  view !== 'targets' && <small>{row.reference}</small>
                )}
              </button>
            ),
        },
        ...(byChannel
          ? []
          : [
              { title: '会话', dataIndex: 'sessionCount', align: right },
              { title: '任务', dataIndex: 'taskCount', align: right },
              { title: '轮次', dataIndex: 'runCount', align: right },
              { title: '输入', dataIndex: 'inputTokens', align: right, render: count },
              { title: '输出', dataIndex: 'outputTokens', align: right, render: count },
            ]),
        {
          title: '请求成功率',
          align: right,
          render: (_, row) => (
            <>
              {rate(row.successRate)}
              {row.completedRequests !== null && row.failedRequests !== null && (
                <small>
                  {row.completedRequests} / {row.completedRequests + row.failedRequests}
                </small>
              )}
            </>
          ),
        },
        {
          title: '平均首包',
          align: right,
          render: (_, row) => (
            <>
              {row.averageFirstChunkMs === null
                ? '未知'
                : Math.round(row.averageFirstChunkMs) + ' ms'}
              <small>{count(row.firstChunkSamples)} 个样本</small>
            </>
          ),
        },
        {
          title: '缓存命中率',
          align: right,
          render: (_, row) => (
            <>
              {rate(row.cacheHitRate)}
              <small>{count(row.cacheInputTokens)} Token</small>
            </>
          ),
        },
        ...(byChannel
          ? []
          : [
              {
                title: '用量上报',
                render: (_: unknown, row: DesignUsageRow | DesignUsageChannel) =>
                  'complete' in row && row.complete
                    ? '完整'
                    : 'inputTokens' in row &&
                        (row.inputTokens !== null || row.outputTokens !== null)
                      ? '部分'
                      : '未知',
              },
            ]),
      ]}
    />
  );
}

/** 工作区的个人统计独立于当前目录筛选；关闭时取消查询与下载。 */
export default function DesignUsage({ disabled }: { disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<DesignUsageView>('rows');
  const [filter, setFilter] = useState<DesignUsageFilter>({});
  const group = filter.group;
  const current = group ? 'tasks' : view;
  const invalid = Boolean(filter.from && filter.to && filter.from > filter.to);
  const [revision, setRevision] = useState(0);
  const [report, setReport] = useState<DesignUsageReport>();
  const [error, setError] = useState('');
  const [downloading, setDownloading] = useState(false);
  const downloadController = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!open || invalid) return;
    const controller = new AbortController();
    data<DesignUsageReport>(usagePath(filter), { signal: controller.signal })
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
  }, [open, revision, filter, invalid]);

  /** 刷新时清空旧权限快照和错误。 */
  function refresh() {
    setError('');
    setReport(undefined);
    setDownloading(false);
    setRevision((n) => n + 1);
    setOpen(true);
  }

  /** 返回汇总时保留原维度，改日期时解除下钻条件。 */
  function selectRange(from?: string, to?: string, selection?: DesignUsageGroup) {
    setFilter({ from, to, group: selection?.reference });

    refresh();
  }

  /** 下载使用独立的权限快照，避免把登录页或错误包保存成表格。 */
  async function download() {
    const controller = new AbortController();
    downloadController.current = controller;
    setDownloading(true);
    setError('');
    try {
      const response = await fetch('/api/d2c' + usagePath(filter, current), {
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
  const selected = group && report?.[view].find((row) => row.reference === group);
  return (
    <>
      <button
        type="button"
        className="workspace-space-button design-usage-entry"
        disabled={disabled}
        onClick={() => {
          setView('rows');
          selectRange();
        }}
      >
        <Icon name="activity" />
        <span>设计稿用量</span>
      </button>
      <Modal
        title="我的设计稿用量"
        width={1100}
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
              disabled={!report?.[current].length}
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
            仅统计你在当前可访问空间发起的轮次，按会话主稿的文件和节点合并。日期以轮次创建日（UTC）为准，含起止日。同一任务续跑只计一次。
          </p>
          <div className="design-usage-range">
            <label>
              开始日期
              <input
                type="date"
                value={filter.from ?? ''}
                onChange={(event) => selectRange(event.target.value, filter.to)}
              />
            </label>
            <label>
              结束日期
              <input
                type="date"
                value={filter.to ?? ''}
                onChange={(event) => selectRange(filter.from, event.target.value)}
              />
            </label>
            <Button disabled={!filter.from && !filter.to} onClick={() => selectRange()}>
              全部日期
            </Button>
          </div>
          {group && (
            <div className="design-usage-range">
              <Button onClick={() => selectRange(filter.from, filter.to)}>
                返回{labels[view]}
              </Button>
              {selected && <strong>{selected.displayName} · 任务明细</strong>}
              {view === 'channels' && <p>展示使用该渠道的整轮用量，可能包含其他模型的请求。</p>}
            </div>
          )}
          {invalid && <Alert type="warning" title="开始日期不能晚于结束日期" />}
          {error && <Alert type="error" showIcon title={error} />}
          {!report && !error && !invalid && <PandaSkeleton active paragraph={{ rows: 4 }} />}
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
                  <div>
                    请求成功率<strong>{rate(totals.successRate)}</strong>
                  </div>
                  <div>
                    平均首包（{count(totals.firstChunkSamples)} 个样本）
                    <strong>
                      {totals.averageFirstChunkMs === null
                        ? '未知'
                        : Math.round(totals.averageFirstChunkMs) + ' ms'}
                    </strong>
                  </div>
                </div>
                {!group && (
                  <div className="design-usage-views" role="group" aria-label="统计维度">
                    {usageViews.map((key) => (
                      <Button
                        key={key}
                        aria-pressed={view === key}
                        type={view === key ? 'primary' : 'default'}
                        disabled={downloading}
                        onClick={() => setView(key)}
                      >
                        {labels[key]}
                      </Button>
                    ))}
                  </div>
                )}
                <UsageTable
                  report={report}
                  view={current}
                  drill={(row) => selectRange(filter.from, filter.to, row)}
                />
                <p>
                  {current !== 'tasks' && '点击首列查看相关任务。'}
                  成功率仅统计成功与失败的请求，排除取消和进行中。首包仅计有耗时的成功请求。
                  输入和输出只计已上报的 Token。缓存命中率按已报缓存输入加权（
                  {count(totals.cacheInputTokens)} Token）。 CSV
                  导出当前维度的全部页，名称和链接用代号替代。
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
