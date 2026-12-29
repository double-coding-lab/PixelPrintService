import React, { useEffect, useState } from 'react';
import { data } from './api';

type Option = { id: string; source: 'personal' | 'platform'; modelName: string };
export type ModelCatalog = { userId: string; options: Option[] };
const unsaved = new Map<string, string>();
const changed = 'pixelprint:model-options-changed';

function key(user: string, workspace: string, session: string) {
  return 'pixelprint:model:v1:' + JSON.stringify([user, workspace, session]);
}

/** 仅记住不透明选项 ID。浏览器限制存储时仍允许当页切换。 */
function remember(name: string, id: string) {
  try {
    localStorage.setItem(name, id);
    unsaved.delete(name);
  } catch {
    unsaved.set(name, id);
  }
}

/** 每次进入会话重新读取本人可选项。失效偏好必须由用户重新选择。 */
export function useModelChoice(
  workspace: string,
  session: string,
  team: boolean,
  enabled = true,
  lastModelId?: string,
) {
  const scope = JSON.stringify([workspace, session, team]);
  const [state, set] = useState<ModelCatalog & { scope: string; preference?: string }>();
  const [failure, setFailure] = useState(false);
  const [revision, bump] = useState(0);
  const refresh = () => bump((n) => n + 1);
  useEffect(() => {
    if (!enabled) {
      set(undefined);
      return;
    }
    const request = new AbortController();
    setFailure(false);
    data<ModelCatalog>('/credentials/model/options', { signal: request.signal })
      .then(({ userId, options }) => {
        if (request.signal.aborted) return;
        if (!userId || !Array.isArray(options)) throw Error('模型列表不可用');
        let preference: string | undefined;
        if (session) {
          const name = key(userId, workspace, session);
          preference = unsaved.get(name);
          try {
            preference ??= localStorage.getItem(name) || undefined;
          } catch {
            /* memory only */
          }
        }
        set((last) => ({
          userId,
          scope,
          options: team ? options.filter((item) => item.source === 'personal') : options,
          preference:
            last?.scope === scope && last.userId === userId ? last.preference : preference,
        }));
      })
      .catch(() => {
        if (!request.signal.aborted) setFailure(true);
      });
    window.addEventListener(changed, refresh);
    return () => {
      request.abort();
      window.removeEventListener(changed, refresh);
    };
  }, [scope, session, workspace, team, enabled, revision]);
  const current = enabled && state?.scope === scope ? state : undefined;
  const name = current && session ? key(current.userId, workspace, session) : undefined;
  useEffect(() => {
    if (!name) return;
    function sync(event: StorageEvent) {
      if ((event.key === name || event.key === null) && event.storageArea === window.localStorage) {
        unsaved.delete(name!);
        set((last) =>
          last && last.scope === scope
            ? { ...last, preference: event.newValue || undefined }
            : last,
        );
      }
    }
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, [name, scope]);
  const options = current?.options ?? [];
  const requested = current?.preference ?? lastModelId ?? options[0]?.id;
  const modelId = options.find((item) => item.id === requested)?.id;
  const error = failure
    ? '模型加载失败，请重试'
    : !current
      ? '正在加载模型'
      : requested && !modelId
        ? '模型已失效，请重新选择'
        : !options.length
          ? '请先配置个人模型'
          : '';
  return {
    userId: current?.userId,
    modelId,
    options,
    error,
    refresh,
    loaded: !!current,
    failed: failure,
    choose(id: string) {
      if (!current || !options.some((item) => item.id === id)) return;
      if (name) remember(name, id);
      set({ ...current, preference: id });
    },
    created(id: string) {
      if (current && modelId) remember(key(current.userId, workspace, id), modelId);
    },
  };
}

/** 选项不显示服务地址或令牌。 */
export function ModelChoice({
  choice,
  disabled,
  label = '下一轮模型',
}: {
  choice: ReturnType<typeof useModelChoice>;
  disabled: boolean;
  label?: string;
}) {
  const { options, modelId, error, failed } = choice;
  if (failed)
    return (
      <button type="button" className="model-choice" onClick={choice.refresh}>
        {error}
      </button>
    );
  if (choice.loaded && !options.length)
    return (
      <button
        type="button"
        className="model-choice"
        onClick={() =>
          document.querySelector<HTMLButtonElement>('[data-header-panel-trigger="model"]')?.click()
        }
      >
        {error}
      </button>
    );
  return (
    <select
      className="model-choice"
      title={error || label}
      aria-label={label}
      value={modelId ?? ''}
      disabled={disabled || !options.length}
      onChange={(event) => choice.choose(event.target.value)}
    >
      {!modelId && (
        <option value="" disabled>
          {error}
        </option>
      )}
      {options.map((item) => (
        <option key={item.id} value={item.id}>
          {item.source === 'personal' ? '个人' : '平台'} · {item.modelName}
        </option>
      ))}
    </select>
  );
}
