import React from 'react';
import { scriptFailureFacts } from '../../../src/shared/failureDetails';
import { PandaErrorIcon } from '../components/PandaErrorState';
import { getEventFailure } from './timeline';

/** 紧凑展示安全原因和建议，技术元数据按需展开，不隐藏失败状态。 */
export default function FailureNotice({
  failure,
  title,
  toolLabel,
  onLayoutChange,
}: {
  failure: NonNullable<ReturnType<typeof getEventFailure>>;
  title: string;
  toolLabel?: string;
  onLayoutChange?: () => void;
}) {
  return (
    <section
      className={`failure-notice${failure.requiresUser ? ' failure-notice-warning' : ''}`}
      aria-label={failure.requiresUser ? '需要处理' : '执行失败'}
    >
      <div className="failure-notice-heading">
        <PandaErrorIcon status={failure.statusCode} />
        <strong>{title}</strong>
      </div>
      <p className="failure-notice-suggestion">{failure.suggestion}</p>
      <details
        className="failure-notice-details"
        onToggle={(event) => {
          if (event.target === event.currentTarget) onLayoutChange?.();
        }}
      >
        <summary>排查详情</summary>
        <div className="failure-details">
          {toolLabel && <div>工具：{toolLabel}</div>}
          {failure.command && <div>命令：{failure.command}</div>}
          {failure.statusCode !== undefined && <div>状态码：{failure.statusCode}</div>}
          {scriptFailureFacts(failure).map(([label, value]) => (
            <div key={label}>
              {label}：{value}
            </div>
          ))}
          <div>排查编号：{failure.errorId ?? '未提供'}</div>
          {failure.runId && <div>runId：{failure.runId}</div>}
        </div>
      </details>
    </section>
  );
}
