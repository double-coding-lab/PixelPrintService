import React from 'react';
import { Button } from 'antd';
import { useHeaderPanel } from '../components/HeaderPanels';
import { scriptFailureFacts } from '../../../src/shared/failureDetails';
import { PandaErrorIcon } from '../components/PandaErrorState';
import { getEventFailure } from './timeline';

/** 复用当前工作台的凭据面板，不导航或重建会话。旧响应只匹配明确的 Figma 提示。 */
export function CredentialSettingsShortcut({
  reason,
  message = '',
}: {
  reason?: string;
  message?: string;
}) {
  const { setOpen } = useHeaderPanel('figma');
  const tokenHint =
    (reason === 'INVALID_MESSAGE' || reason === 'INVALID_FIGMA_URL' || !reason) &&
    /Figma.*凭据入口保存 Token/i.test(message);
  const legacy = !reason && /Figma\s*(?:凭据|Token)/i.test(message);
  if (reason !== 'CREDENTIAL_UNAVAILABLE' && !tokenHint && !legacy) return null;
  return (
    <Button type="link" size="small" htmlType="button" onClick={() => setOpen(true)}>
      打开 Figma 凭据设置
    </Button>
  );
}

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
      <p className="failure-notice-suggestion">
        {failure.suggestion}
        <CredentialSettingsShortcut reason={failure.code} />
      </p>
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
