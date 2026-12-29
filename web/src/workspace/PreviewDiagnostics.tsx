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
  const bridge = useRef<ReturnType<typeof bindDiagnostics> | null>(null);
  useLayoutEffect(() => {
    setOpen(false);
  }, [frame, disabled]);
  useLayoutEffect(() => {
    setIndex(-1);
    setWaiting(false);
    setSnapshot(undefined);
    setReport('');
    setError(false);
    if (!frame || disabled || !open) return;
    const binding = bindDiagnostics(
      frame,
      (data, summary) => {
        setSnapshot(data);
        setReport(summary);
        setWaiting(false);
      },
      () => {
        setSnapshot(undefined);
        setReport('');
        setError(true);
        setWaiting(false);
      },
    );
    bridge.current = binding;
    return () => {
      binding.close();
      bridge.current = null;
    };
  }, [frame, disabled, open, revision]);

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
              点击 500ms 后验证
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
      <small>网络仅记录同源或外部、类型、状态、耗时和错误计数。目标有效期 30 秒。</small>
      <div style={{ display: 'flex', gap: 8 }}>
        <Button size="small" disabled={waiting} onClick={() => refresh((n) => n + 1)}>
          刷新诊断
        </Button>
        {onAttach && (
          <Button
            type="primary"
            size="small"
            disabled={!report || waiting}
            onClick={() => {
              if (report && bridge.current?.current()) {
                onAttach(report);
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
        预览诊断
      </Button>
    </Popover>
  );
}
