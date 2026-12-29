import { BrowserAdvice, suggestedCheck } from './BrowserAdvice';
import React, { useLayoutEffect, useRef, useState } from 'react';
import { Button, Popover } from 'antd';
import { bindDiagnostics, checks, type Check, type Snapshot } from './previewDiagnosticsBridge';

export interface PreviewDiagnosticsProps {
  frame: HTMLIFrameElement | null;
  disabled?: boolean;
  onAttach?: (report: string) => void;
}

/** 在工作台显式查看、确认交互和附入草稿。预览消息本身不能触发上述操作。 */
export default function PreviewDiagnostics({ frame, disabled, onAttach }: PreviewDiagnosticsProps) {
  const [open, setOpen] = useState(false);
  const [revision, refresh] = useState(0);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [report, setReport] = useState('');
  const [error, setError] = useState(false);
  const [index, setIndex] = useState(-1);
  const [check, setCheck] = useState<Check>('text');
  const [waiting, setWaiting] = useState(false);
  const [pinned, setPinned] = useState<string>();
  const advice = suggestedCheck(React.useContext(BrowserAdvice), pinned);
  const active = open || !!pinned;
  const bridge = useRef<ReturnType<typeof bindDiagnostics> | null>(null);
  useLayoutEffect(() => {
    setOpen(false);
    setPinned(undefined);
  }, [frame, disabled]);
  useLayoutEffect(() => {
    setIndex(-1);
    setWaiting(false);
    setSnapshot(undefined);
    setReport('');
    setError(false);
    if (!frame || disabled || !active) return;
    const binding = bindDiagnostics(
      frame,
      (data, summary) => {
        if (data.result !== 'snapshot') setPinned(undefined);
        setSnapshot(data);
        setReport(summary);
        setWaiting(false);
      },
      () => {
        setSnapshot(undefined);
        setReport('');
        setPinned(undefined);
        setError(true);
        setWaiting(false);
      },
    );
    bridge.current = binding;
    return () => {
      binding.close();
      bridge.current = null;
    };
  }, [frame, disabled, active, revision]);

  const content = (
    <div style={{ width: 'min(340px, 80vw)', display: 'grid', gap: 10 }}>
      <div role="status" style={{ whiteSpace: 'pre-wrap', maxHeight: '30vh', overflow: 'auto' }}>
        {error
          ? '预览已变化或响应超时，请刷新诊断。'
          : waiting
            ? '正在验证点击结果…'
            : report || '正在读取当前预览…'}
      </div>
      {snapshot?.result === 'snapshot' &&
        (snapshot.targets.length ? (
          <>
            <label>
              点击目标（控件中心坐标）
              <select
                style={{ width: '100%' }}
                value={index}
                disabled={waiting}
                onChange={(e) => {
                  const next = Number(e.target.value);
                  setPinned(undefined);
                  setIndex(next);
                  bridge.current?.highlight(next);
                }}
              >
                <option value={-1} disabled>
                  选择后在预览中高亮
                </option>
                {snapshot.targets.map(({ x, y }, i) => (
                  <option key={i} value={i}>
                    控件 {i + 1} · ({x}, {y})
                  </option>
                ))}
              </select>
            </label>
            <label>
              点击后验证（页面状态 500ms，响应 4 秒）
              <select
                style={{ width: '100%' }}
                disabled={waiting}
                value={check}
                onChange={(e) => setCheck(e.target.value as Check)}
              >
                {Object.entries(checks).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            {advice && (
              <Button size="small" disabled={waiting} onClick={() => setCheck(advice)}>
                采用建议 · {checks[advice]}
              </Button>
            )}
            <Button
              size="small"
              disabled={index < 0 || waiting}
              onClick={() => {
                if (bridge.current?.confirmClick(index, check)) setWaiting(true);
              }}
            >
              点击一次并验证
            </Button>
          </>
        ) : (
          <span>当前视口未找到可操作的按钮或选项卡。</span>
        ))}
      <small>
        仅显示脱敏请求与资源摘要。安全策略可能阻止联网。选择控件后附入对话可请求 Agent 建议，30
        秒内有效，实际点击需确认。
      </small>
      <div style={{ display: 'flex', gap: 8 }}>
        <Button
          size="small"
          disabled={waiting}
          onClick={() => {
            setPinned(undefined);
            refresh((n) => n + 1);
          }}
        >
          刷新诊断
        </Button>
        {onAttach && (
          <Button
            type="primary"
            size="small"
            disabled={!report || waiting}
            onClick={() => {
              if (report && bridge.current?.current()) {
                const ref =
                  snapshot?.result === 'snapshot' && index >= 0
                    ? crypto.randomUUID().replaceAll('-', '').slice(0, 16)
                    : undefined;
                setPinned(ref);
                onAttach(ref ? report + '\n建议目标 ' + ref : report);
                setOpen(false);
              }
            }}
          >
            附入对话
          </Button>
        )}
      </div>
    </div>
  );
  return (
    <Popover
      trigger="click"
      open={open && !!frame && !disabled}
      onOpenChange={setOpen}
      content={content}
      destroyOnHidden
    >
      <Button size="small" disabled={!frame || disabled}>
        {advice ? '预览诊断 · 有建议' : '预览诊断'}
      </Button>
    </Popover>
  );
}
