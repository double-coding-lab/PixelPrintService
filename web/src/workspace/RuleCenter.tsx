import { PUBLIC_TEAM_ID } from '../../../src/shared/publicTeam';
import React, { useState, useEffect } from 'react';
import {
  message,
  Modal,
  Alert,
  Button,
  Drawer,
  Empty,
  Input,
  Pagination,
  Select,
  Spin,
} from 'antd';
import type {
  RuleRejections,
  RuleDirectory,
  RuleEntry,
  RuleRun,
  RuleStatus,
} from '../../../src/shared/ruleCenter';
import { data, id } from './api';
import {
  ruleStages,
  ruleCategories,
  type RuleStage,
  type RuleCategory,
} from '../../../src/shared/ruleCenter';
import { executionName } from '../../../src/shared/executionRules';
import { ruleGuide } from './ruleGuide';
import Icon from '../components/Icon';

const states = { enabled: '已启用', observe: '观察中', pending: '待审核', disabled: '已停用' };
const sources = { builtin: '平台内置', learned: '系统生成' };
const categoryIcons = {
  visual: 'layers',
  structure: 'code',
  assets: 'image',
  delivery: 'upload',
  reliability: 'activity',
} as const;
const kinds = { hard: '硬规则', soft: '软规则', automatic: '自动处理' };
const targets = { h5: 'H5', rn: 'RN' };
const results = {
  matched: '已应用',
  passed: '通过',
  failed: '违规',
  warning: '警告',
  skipped: '已跳过',
  hit: '命中',
  reviewed: '不适用',
  applied: '已作为视觉检查建议',
  unmeasured: '未测到',
};
const date = (v?: string) => (v ? new Date(v).toLocaleDateString() : '—');
const keyOf = (r: RuleEntry) => [r.scope, r.id].join('/');
function Badge({ status }: { status: RuleStatus }) {
  return <span className={'rc-state rc-' + status}>{states[status]}</span>;
}
function Detail({ rule: r, refresh }: { rule: RuleEntry; refresh: () => void }) {
  const guide = ruleGuide(r.id);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function review(status: RuleStatus) {
    setBusy(true);
    setError('');
    try {
      await data('/rules/review', {
        method: 'POST',
        body: JSON.stringify({
          scope: r.scope,
          rule: r.id,
          revision: Number(r.revision),
          status,
          reason,
        }),
      });
      setReason('');
      refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="rc-detail">
      <div className="rc-meta">
        <code>{r.id}</code>
        <Badge status={r.status} />
        <span>{sources[r.source]}</span>
        <span>{ruleCategories[r.category]}</span>
        <span>{kinds[r.kind]}</span>
        <span>{r.scopeName || '平台'}</span>
      </div>
      {guide && (
        <>
          <h3>检查什么</h3>
          <p className="rc-summary">{guide[0]}</p>
          <dl className="rc-guide">
            <dt>问题示例</dt>
            <dd>{guide[1]}</dd>
            <dt>怎么改</dt>
            <dd>{guide[2]}</dd>
          </dl>
        </>
      )}
      <h3>{r.source === 'learned' ? '何时生效' : '平台如何处理'}</h3>
      {r.source === 'learned' && <p>{Object.values(r.descriptions)[0]}</p>}
      <p>{r.action}</p>
      {r.source === 'builtin' && (
        <details className="rc-conditions" open={!guide}>
          <summary>
            查看判定条件 ·{' '}
            {Object.keys(r.descriptions)
              .map((t) => targets[t as keyof typeof targets])
              .join(' / ')}
          </summary>
          {Array.from(new Set(Object.values(r.descriptions))).map((description) => (
            <p key={description}>
              <strong>
                {Object.entries(r.descriptions)
                  .filter(([, d]) => d === description)
                  .map(([t]) => targets[t as keyof typeof targets])
                  .join(' / ')}
              </strong>
              <br />
              {description}
            </p>
          ))}
        </details>
      )}
      <h3>近 30 天</h3>
      {r.stats ? (
        <p>
          {r.kind === 'automatic' ? (
            <>已应用 {r.stats.hits} 次</>
          ) : (
            <>
              检查 {r.stats.checks} 次 · 命中 {r.stats.hits} 次 · 误报记录 {r.stats.reports} 轮
            </>
          )}
          <br />
          {Object.entries(r.byTarget ?? {}).map(([target, stats]) => (
            <React.Fragment key={target}>
              {targets[target as keyof typeof targets]} ·{' '}
              {r.kind === 'automatic'
                ? '已应用 ' + stats.hits + ' 次'
                : '检查 ' + stats.checks + ' 次 · 命中 ' + stats.hits + ' 次'}
              <br />
            </React.Fragment>
          ))}
          最近记录于 {date(r.stats.latest)}
        </p>
      ) : (
        <p>暂无执行记录</p>
      )}
      {r.source === 'learned' && <p>已收集 {r.samples ?? 0} 个修订样例</p>}
      {r.source === 'learned' && (
        <>
          <h3>审核方式</h3>
          <p>
            {r.id.startsWith('ai-') || r.scope === 't:' + PUBLIC_TEAM_ID
              ? {
                  pending: 'AI 审核六项通过且综合分达到 90 分后进入观察。可人工复核。',
                  observe:
                    '至少 3 轮通过审核的纠错、覆盖 2 份设计稿且无争议或误报后可自动启用。' +
                    (r.id.startsWith('ai-')
                      ? ''
                      : '预设规则还须检查 20 次、命中 5 次并涉及 2 份设计稿。') +
                    '两轮误报后停用。',
                  enabled: '两轮误报后退回观察。',
                  disabled: '已停止自动审核，需手动恢复至观察中。',
                }[r.status]
              : {
                  pending: '累计 3 轮纠错样例后进入观察。',
                  observe:
                    '本轮观察期检查满 20 次，命中至少 5 次、涉及至少 2 份设计文件且无误报记录时启用。收到 2 轮误报记录后停用。',
                  enabled: '本版本收到 2 轮误报记录后退回观察。',
                  disabled: '已停止自动流转，需手动恢复至观察中。',
                }[r.status]}
          </p>
        </>
      )}
      <h3>版本 {r.revision}</h3>
      {r.source === 'builtin' ? (
        <p>平台内置，只读。不同工作区使用的模板版本可能不同。</p>
      ) : r.history?.length ? (
        r.history
          .slice()
          .reverse()
          .map((h, i) => (
            <p key={i}>
              {date(h.at)} · {h.automatic ? '自动' : '人工'} · {states[h.status]}　{h.reason}
            </p>
          ))
      ) : (
        <p>暂无状态变更</p>
      )}
      {r.canManage && (
        <>
          <h3>审核规则</h3>
          <Input
            maxLength={120}
            value={reason}
            placeholder="填写变更原因，团队成员可见"
            onChange={(e) => setReason(e.target.value)}
          />
          <div className="rc-controls">
            {(['observe', 'enabled', 'disabled'] as const).map((s) =>
              s === r.status ||
              (s === 'enabled' && r.status !== 'observe') ||
              (s === 'disabled' && r.status === 'disabled') ? null : (
                <Button
                  key={s}
                  disabled={!reason.trim() || busy}
                  type={s === 'enabled' ? 'primary' : 'default'}
                  onClick={() => void review(s)}
                >
                  {{ observe: '进入观察', enabled: '确认启用', disabled: '停用' }[s]}
                </Button>
              ),
            )}
          </div>
          {error && <Alert type="error" title={error} />}
        </>
      )}
    </div>
  );
}

/** 只操作被否决的那个版本，确认时再次展示影响范围与规则内容。 */
function RejectionActions({
  rule,
  item,
  refresh,
}: {
  rule: RuleEntry;
  item: RuleRejections['items'][number];
  refresh: () => void;
}) {
  const [target, setTarget] = useState<'enabled' | 'observe'>();
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, context] = message.useMessage();
  const enable = target === 'enabled';
  const close = () => {
    setTarget(undefined);
    setError('');
    setReason('');
  };
  async function submit() {
    if (!target || busy || !reason.trim()) return;
    setBusy(true);
    try {
      await data('/rules/review', {
        method: 'POST',
        body: JSON.stringify({
          scope: rule.scope,
          rule: rule.id,
          revision: Number(item.revision),
          rejectedRunId: item.runId,
          status: target,
          reason: reason.trim(),
        }),
      });
      close();
      void notice.success(enable ? '已手动通过并启用规则' : '规则已进入观察');
      refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const current = rule.revision === item.revision && ['pending', 'observe'].includes(rule.status);
  return (
    <div className="rc-meta" style={{ marginTop: 12 }}>
      {context}
      <Badge status={rule.status} />
      {current && rule.status === 'pending' && (
        <Button size="small" onClick={() => setTarget('observe')}>
          进入观察
        </Button>
      )}
      {current && (
        <Button size="small" type="primary" onClick={() => setTarget('enabled')}>
          手动通过
        </Button>
      )}
      {!current && <span>历史记录</span>}
      <Modal
        title={enable ? '手动通过并启用规则' : '进入观察'}
        open={!!target}
        okText={enable ? '确认启用' : '确认进入观察'}
        cancelText="取消"
        confirmLoading={busy}
        okButtonProps={{ disabled: !reason.trim() }}
        onOk={() => void submit()}
        onCancel={() => {
          if (!busy) close();
        }}
      >
        <strong>
          {rule.scopeName} · {rule.name}
        </strong>
        <p>{Object.values(rule.descriptions)[0]}</p>
        <Alert
          type={enable ? 'warning' : 'info'}
          title={
            enable
              ? '确认后立即在该空间启用，无需继续观察。'
              : '继续收集样例，达到审核条件后再启用。'
          }
        />
        <p>AI 否决原因 · {item.reason}</p>
        <Input.TextArea
          aria-label="人工审核原因"
          placeholder="填写审核原因，空间成员可见"
          rows={3}
          maxLength={120}
          showCount
          value={reason}
          disabled={busy}
          onChange={(e) => setReason(e.target.value)}
        />
        {error && <Alert style={{ marginTop: 24 }} type="error" title={error} />}
      </Modal>
    </div>
  );
}
/** 不通过是单次审核结论，独立于规则当前状态。 */
function RejectionList({
  refreshDirectory,
  rules,
  openRule,
}: {
  refreshDirectory: () => void;
  rules: RuleEntry[];
  openRule: (r: RuleEntry) => void;
}) {
  const scopes = new Map(rules.map((r) => [r.scope!, r.scopeName!]));
  const [scope, setScope] = useState(
    scopes.has('t:' + PUBLIC_TEAM_ID) ? 't:' + PUBLIC_TEAM_ID : rules[0].scope!,
  );
  const [cursors, setCursors] = useState<string[]>([]);
  const [page, setPage] = useState<RuleRejections>();
  const [error, setError] = useState('');
  const [refresh, reload] = useState(0);
  const before = cursors.at(-1);
  useEffect(() => {
    const ctl = new AbortController();
    setPage(undefined);
    setError('');
    const query = new URLSearchParams({ scope });
    if (before) query.set('before', before);
    data<RuleRejections>('/rules/rejections?' + query, { signal: ctl.signal })
      .then((res) => {
        if (!ctl.signal.aborted) setPage(res);
      })
      .catch((e) => {
        if (!ctl.signal.aborted) setError(e.message);
      });
    return () => ctl.abort();
  }, [scope, before, refresh]);
  return (
    <div className="rc-detail">
      <div className="rc-heading">
        <Select
          aria-label="审核空间"
          style={{ minWidth: 160, maxWidth: '72%' }}
          options={[...scopes].map(([value, label]) => ({ value, label }))}
          value={scope}
          onChange={(v) => {
            setScope(v);
            setCursors([]);
          }}
        />
        <Button
          onClick={() => {
            refreshDirectory();
            reload((n) => n + 1);
          }}
        >
          刷新
        </Button>
      </div>
      <p className="rc-meta">只记录 AI 明确否决的轮次。规则当前状态以详情为准。</p>
      {error ? (
        <Alert type="error" title={error} />
      ) : !page ? (
        <Spin />
      ) : !page.items.length ? (
        <Empty description="暂无审核不通过记录" />
      ) : (
        page.items.map((item) => {
          const rule = rules.find((r) => r.scope === scope && r.id === item.ruleId);
          return (
            <article className="rc-guide" key={item.runId + '/' + item.ruleId}>
              <div className="rc-heading">
                <strong>{rule?.name ?? item.ruleId}</strong>
                {rule && (
                  <Button size="small" type="link" onClick={() => openRule(rule)}>
                    规则详情
                  </Button>
                )}
              </div>
              <div className="rc-meta">
                {new Date(item.createdAt).toLocaleString()}
                {item.revision && ' · 审核版本 v' + item.revision}
              </div>
              <p style={{ color: '#a33326' }}>{item.reason}</p>
              {item.changes.length > 0 && <p>变更特征 · {item.changes.join('、')}</p>}
              <div className="rc-meta">
                <span>轮次 {item.runId}</span>
                {item.workspaceId && item.sessionId && (
                  <a
                    target="_blank"
                    rel="noopener noreferrer"
                    href={
                      '/workbench/' +
                      encodeURIComponent(item.workspaceId) +
                      '/sessions/' +
                      encodeURIComponent(item.sessionId)
                    }
                  >
                    来源会话 ↗
                  </a>
                )}
              </div>
              {rule?.canManage && (
                <RejectionActions rule={rule} item={item} refresh={refreshDirectory} />
              )}
            </article>
          );
        })
      )}
      {(before || page?.next) && (
        <div className="rc-footer">
          <Button disabled={!before} onClick={() => setCursors((c) => c.slice(0, -1))}>
            上一页
          </Button>
          第 {cursors.length + 1} 页
          <Button
            disabled={!page?.next}
            onClick={() => {
              if (page?.next) setCursors([...cursors, page.next]);
            }}
          >
            下一页
          </Button>
        </div>
      )}
    </div>
  );
}
export default function RuleCenter({
  query,
  navigate,
}: {
  query: string;
  navigate: (value: string, replace?: boolean) => void;
}) {
  const [directory, setDirectory] = useState<RuleDirectory>();
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(true);
  useEffect(() => {
    const ctl = new AbortController();
    setBusy(true);
    setError('');
    data<RuleDirectory>('/rules', { signal: ctl.signal })
      .then((value) => {
        if (!ctl.signal.aborted) setDirectory(value);
      })
      .catch((e) => {
        if (!ctl.signal.aborted) setError(e.message);
      })
      .finally(() => {
        if (!ctl.signal.aborted) setBusy(false);
      });
    return () => ctl.abort();
  }, [refresh]);
  const params = new URLSearchParams(query);
  const get = (k: string) => params.get(k) || '';
  function set(k: string, value: string, replace = false) {
    const next = new URLSearchParams(query);
    if (value) next.set(k, value);
    else next.delete(k);
    if (k !== 'page' && k !== 'rule') next.delete('page');
    navigate(next.toString(), replace);
  }
  const all = directory?.rules ?? [];
  const manageable = all.filter((r) => r.canManage && r.scope);
  const [rejected, setRejected] = useState(false);
  const active = all.find((r) => keyOf(r) === get('rule'));
  const scopes = Object.fromEntries(all.map((r) => [r.scope || 'platform', r.scopeName || '平台']));
  function matches(r: RuleEntry, omit = '') {
    return (
      (omit === 'status' || !get('status') || r.status === get('status')) &&
      (omit === 'source' || !get('source') || r.source === get('source')) &&
      (omit === 'category' || !get('category') || r.category === get('category')) &&
      (omit === 'kind' || !get('kind') || r.kind === get('kind')) &&
      (omit === 'scope' || !get('scope') || (r.scope || 'platform') === get('scope')) &&
      (omit === 'target' || !get('target') || Object.hasOwn(r.descriptions, get('target'))) &&
      [r.id, r.name, ruleCategories[r.category], ...Object.values(r.descriptions)]
        .join(' ')
        .toLowerCase()
        .includes(get('q').trim().toLowerCase())
    );
  }
  function activity(r: RuleEntry) {
    const target = get('target') as keyof typeof targets;
    const stats = target ? r.byTarget?.[target] : r.stats;
    if (!stats) return '未记录';
    return r.kind === 'automatic'
      ? '已应用 ' + stats.hits + ' 次'
      : stats.checks + ' / ' + stats.hits;
  }
  const categoryBase = all.filter((r) => matches(r, 'category'));
  const rows = all
    .filter((r) => matches(r))
    .sort((a, b) => Object.keys(states).indexOf(a.status) - Object.keys(states).indexOf(b.status));
  const page = Math.max(
    1,
    Math.min(Math.ceil(rows.length / 15), Math.floor(Number(get('page'))) || 1),
  );
  function filter(key: string, label: string, options: Record<string, string>) {
    const base = all.filter((r) => matches(r, key));
    return (
      <Select
        aria-label={label}
        value={get(key)}
        onChange={(v) => set(key, v)}
        popupMatchSelectWidth={false}
        options={Object.entries({ '': label, ...options }).map(([value, title]) => ({
          value,
          label:
            title +
            ' · ' +
            base.filter(
              (r) =>
                !value ||
                (key === 'target'
                  ? Object.hasOwn(r.descriptions, value)
                  : key === 'scope'
                    ? (r.scope || 'platform') === value
                    : key === 'status'
                      ? r.status === value
                      : r.kind === value),
            ).length,
        }))}
      />
    );
  }
  return (
    <main className="rule-center">
      <div className="rc-heading">
        <h1>规则中心</h1>
        <div className="rc-heading">
          {manageable.length > 0 && <Button onClick={() => setRejected(true)}>审核不通过</Button>}
          <Button onClick={() => setRefresh((n) => n + 1)} loading={busy}>
            刷新
          </Button>
        </div>
        <Drawer
          title="审核不通过"
          size="min(560px, 100vw)"
          open={rejected && manageable.length > 0}
          onClose={() => setRejected(false)}
        >
          {rejected && manageable.length > 0 && (
            <RejectionList
              refreshDirectory={() => setRefresh((n) => n + 1)}
              rules={manageable}
              openRule={(rule) => {
                setRejected(false);
                set('rule', keyOf(rule));
              }}
            />
          )}
        </Drawer>
      </div>
      {error && <Alert type="error" showIcon title={error} />}
      {directory?.unavailable && (
        <Alert
          type="warning"
          showIcon
          title="当前仅展示内置规则，系统生成的规则和执行统计暂不可用。"
        />
      )}
      {!directory && busy ? (
        <Spin />
      ) : (
        directory && (
          <>
            <section aria-label="一级分类">
              <div className="rc-category-head">
                <h2>一级分类</h2>
                <button aria-pressed={!get('category')} onClick={() => set('category', '')}>
                  全部分类 · {categoryBase.length}
                </button>
              </div>
              <div className="rc-counts">
                {(Object.keys(ruleCategories) as RuleCategory[]).map((key) => (
                  <button
                    key={key}
                    aria-pressed={get('category') === key}
                    onClick={() => set('category', get('category') === key ? '' : key)}
                  >
                    <span>
                      <Icon name={categoryIcons[key]} />
                      {ruleCategories[key]}
                    </span>
                    <b>{categoryBase.filter((r) => r.category === key).length}</b>
                  </button>
                ))}
              </div>
            </section>
            <div className="rc-surface">
              <div className="rc-tabs">
                {Object.entries({ '': '全部', ...sources }).map(([v, title]) => (
                  <button
                    key={v}
                    aria-pressed={get('source') === v}
                    onClick={() => set('source', v)}
                  >
                    {title}{' '}
                    <small>
                      {all.filter((r) => matches(r, 'source') && (!v || r.source === v)).length}
                    </small>
                  </button>
                ))}
              </div>
              <div className="rc-controls">
                <Input
                  allowClear
                  prefix={<Icon name="search" />}
                  aria-label="搜索规则"
                  placeholder="搜索规则名称、编号或关键词"
                  value={get('q')}
                  onChange={(e) => set('q', e.target.value, true)}
                />
                {filter('status', '全部状态', states)}
                {filter('kind', '全部执行类型', kinds)}
                {filter('target', '全部端', targets)}
                {filter('scope', '全部范围', scopes)}
                {query && (
                  <Button type="text" onClick={() => navigate('')}>
                    重置
                  </Button>
                )}
              </div>
              <div className="rc-scroll">
                <table>
                  <thead>
                    <tr>
                      {[
                        '规则名称',
                        '来源',
                        '业务分类',
                        '执行类型',
                        '适用端',
                        '状态',
                        '检查 / 命中 · 30 天',
                        '更新日期',
                      ].map((h) => (
                        <th key={h}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.slice((page - 1) * 15, page * 15).map((r) => (
                      <tr key={keyOf(r)} onClick={() => set('rule', keyOf(r))}>
                        <td>
                          <button>
                            <strong>{r.name}</strong>
                            <small>{r.id}</small>
                          </button>
                        </td>
                        <td>
                          {sources[r.source]}
                          {r.scopeName && <small>{r.scopeName}</small>}
                        </td>
                        <td>{ruleCategories[r.category]}</td>
                        <td>{kinds[r.kind]}</td>
                        <td>
                          {Object.keys(r.descriptions)
                            .map((t) => targets[t as keyof typeof targets])
                            .join(' / ')}
                        </td>
                        <td>
                          <Badge status={r.status} />
                        </td>
                        <td>{activity(r)}</td>
                        <td>{date(r.updated)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {!rows.length && (
                <Empty
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description={
                    get('source') === 'learned' && !all.some((r) => r.source === 'learned')
                      ? '尚无系统生成的规则'
                      : '没有符合条件的规则'
                  }
                />
              )}
              <div className="rc-footer">
                <span>共 {rows.length} 条</span>
                <Pagination
                  size="small"
                  current={page}
                  pageSize={15}
                  total={rows.length}
                  showSizeChanger={false}
                  onChange={(n) => set('page', String(n))}
                />
              </div>
            </div>
            <Drawer
              size="min(480px, 100vw)"
              title={active?.name}
              open={!!active}
              onClose={() => set('rule', '', true)}
            >
              {active && (
                <Detail
                  key={keyOf(active)}
                  rule={active}
                  refresh={() => setRefresh((n) => n + 1)}
                />
              )}
            </Drawer>
          </>
        )
      )}
    </main>
  );
}

export function RunRules({ session, run }: { session: string; run: string }) {
  const [value, setValue] = useState<RuleRun | null>();
  const [error, setError] = useState('');
  const path = '/rules/' + id(session) + '/' + id(run);
  async function load() {
    setError('');
    try {
      setValue(await data<RuleRun | null>(path));
    } catch (e) {
      setError((e as Error).message);
    }
  }
  return (
    <details
      className="diagnostics-section rc-run"
      onToggle={(e) => {
        if (e.currentTarget.open) void load();
      }}
    >
      <summary>本次规则</summary>
      {error ? (
        <Alert title={error} type="warning" />
      ) : value === undefined ? (
        <Spin />
      ) : !value ? (
        <p>暂无执行记录，历史轮次或尚未结束的任务可能未记录。</p>
      ) : (
        <>
          <p>
            {targets[value.target]} · 资源版本 {value.resource}
          </p>
          {value.learning?.costs && (
            <section className="rc-costs">
              <h4>规则耗时</h4>
              {Object.entries(value.learning.costs.stages).map(([key, stat]) => (
                <p key={key}>
                  <strong>{ruleStages[key as RuleStage]}</strong> · {stat.calls} 次 · 累计{' '}
                  {stat.totalMs} ms · 最长 {stat.maxMs} ms
                </p>
              ))}
              {value.learning.costs.limited > 0 && (
                <p>已省略 {value.learning.costs.limited} 条重复视觉提示，检查结果仍保留。</p>
              )}
            </section>
          )}
          <h4>规则学习日志</h4>
          {value.learning ? (
            <>
              <p>{value.learning.reason}</p>
              {value.learning.audits?.map((line) => (
                <p key={line}>{line}</p>
              ))}
              <p>
                检查 {value.learning.checks} 次 · 命中 {value.learning.hits} 次
              </p>
              {value.learning.changes.length > 0 && (
                <p>变更特征 · {value.learning.changes.join('、')}</p>
              )}
              {value.learning.rules.length > 0 && (
                <p>候选编号 · {value.learning.rules.join('、')}</p>
              )}
            </>
          ) : (
            <p>尚无学习日志，稍后重新展开查看。</p>
          )}
          {Array.from(new Set(value.events.map((e) => e.id))).map((k) => {
            const events = value.events.filter((e) => e.id === k);
            const counts = value.counts?.[k];
            const summary =
              !counts || k.startsWith('audit-')
                ? events.length + ' 条记录'
                : events[0].result === 'matched'
                  ? '已应用 ' + counts.hits + ' 次'
                  : '检查 ' + counts.checks + ' 次 · 命中 ' + counts.hits + ' 次';
            return (
              <details key={k}>
                <summary>
                  {k.startsWith('audit-')
                    ? '审核样例 · ' + k.slice(6)
                    : k.startsWith('review-')
                      ? '语义复核 · ' + k.slice(7)
                      : executionName(k)
                        ? executionName(k) + ' · ' + k
                        : k}{' '}
                  · {summary} {events[0].mode && states[events[0].mode]}
                </summary>
                {counts && counts.checks > events.length && <p>保留 {events.length} 条明细</p>}
                {events.map((e, i) => (
                  <p key={i}>
                    {e.mode === 'enabled' && e.result === 'hit' ? '重点关注 · ' : ''}
                    {results[e.result]} {e.node} {e.detail}{' '}
                    {e.expected !== undefined && '预期 ' + e.expected}{' '}
                    {e.actual !== undefined && '实测 ' + e.actual}{' '}
                    {e.revision && '版本 ' + e.revision}
                  </p>
                ))}
              </details>
            );
          })}
        </>
      )}
    </details>
  );
}
