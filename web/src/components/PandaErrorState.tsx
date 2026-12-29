import React from 'react';
import { Button } from 'antd';

type ErrorKind = 'missing' | 'locked' | 'offline' | 'error';

/** 仅根据接口明确返回的状态选图，不根据 404 推断真实权限。 */
function errorKind(status?: number): ErrorKind {
  if (status === 403) return 'locked';
  if (status === 404) return 'missing';
  if (!status || status === 408 || status >= 500) return 'offline';
  return 'error';
}

/** 紧凑提示保留正文和排查详情，装饰图不重复朗读。 */
export function PandaErrorIcon({ status }: { status?: number }) {
  const kind = status === undefined ? 'error' : errorKind(status);
  return (
    <span
      aria-hidden="true"
      className="panda-error-icon"
      style={{
        display: 'inline-block',
        width: 38,
        height: 30,
        verticalAlign: 'middle',
        background: `url("/assets/panda-${kind}.svg") center / contain no-repeat`,
      }}
    />
  );
}

/** 读取失败时展示可用的返回和重试操作，写操作不在这里重放。 */
export default function PandaErrorState({
  title,
  message,
  status,
  missingTitle,
  onBack,
  backLabel = '返回工作台',
  onRetry,
  retryLabel = '重新加载',
  action,
}: {
  title: string;
  message: string;
  status?: number;
  missingTitle?: string;
  onBack?: () => void;
  backLabel?: string;
  onRetry?: () => void;
  retryLabel?: string;
  action?: React.ReactNode;
}) {
  const kind = errorKind(status);
  const unavailable = kind === 'locked' || kind === 'missing';
  const heading =
    kind === 'locked' ? '没有访问权限' : kind === 'missing' ? (missingTitle ?? title) : title;
  const description =
    kind === 'locked'
      ? '请联系资源所有者或管理员开通访问权限。'
      : kind === 'missing' && missingTitle
        ? '链接可能有误、内容已删除，或你没有访问权限。'
        : /^(Failed to fetch|Load failed|NetworkError when attempting to fetch resource\.?)$/i.test(
              message,
            )
          ? '请检查网络连接后重试。'
          : message;
  const retry = onBack && unavailable ? undefined : onRetry;

  return (
    <div className="panda-error-state" role="alert">
      <img src={`/assets/panda-${kind}.svg`} width="196" height="155" alt="" />
      <h2>{heading}</h2>
      {description && description !== heading && <p>{description}</p>}
      <div className="panda-error-actions">
        {action}
        {onBack && (
          <Button type={retry ? 'default' : 'primary'} onClick={onBack}>
            {backLabel}
          </Button>
        )}
        {retry && (
          <Button type="primary" onClick={retry}>
            {retryLabel}
          </Button>
        )}
      </div>
    </div>
  );
}
