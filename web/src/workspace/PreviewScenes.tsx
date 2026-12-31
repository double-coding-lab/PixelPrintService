import React, { useEffect, useRef, useState } from 'react';
import { sceneQuery, type PreviewScenesData } from '../../../src/shared/previewScenes';
import { data, errorMessage, id } from './api';
import { applyScene, runSceneAction } from './previewSceneAction';

type Preset = { name: string; query: string };
type AppliedScene = {
  scope: string;
  entryPath: string;
  query: string;
  url: string;
  revision: number;
};

/** 独立于场景面板的生命周期。换票或变更代码后只向已交接的新窗口重放成功的参数。 */
export function usePreviewScene(
  scope: string,
  shown: { url: string; preview: { entryPath: string } } | null,
  frameRoot: React.RefObject<HTMLElement | null>,
  active: boolean,
) {
  const [applied, setApplied] = useState<AppliedScene>();
  const [failure, setFailure] = useState('');
  const pending = useRef<AbortController | null>(null);
  const url = shown?.url;
  const entryPath = shown?.preview.entryPath;
  const scene = applied?.scope === scope && applied.entryPath === entryPath ? applied : undefined;
  useEffect(() => {
    setApplied(undefined);
    setFailure('');
  }, [scope]);
  async function apply(query: string) {
    const frame = frameRoot.current?.querySelector<HTMLIFrameElement>(
      'iframe[title="当前会话浏览器预览"]',
    );
    if (!frame || !url || !entryPath || frame.getAttribute('src') !== url)
      throw new Error('请等待预览就绪');
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    await applyScene(frame, query, controller.signal);
    if (controller.signal.aborted || !frame.isConnected) return;
    setFailure('');
    setApplied({ scope, entryPath, url, query, revision: (scene?.revision ?? 0) + 1 });
  }
  useEffect(() => {
    if (active && url && scene?.query && scene.url !== url) {
      const replay = apply(scene.query);
      const request = pending.current;
      void replay.catch((error) => {
        if (request === pending.current && !request?.signal.aborted) {
          setFailure(errorMessage(error));
          setApplied(undefined);
        }
      });
    }
    return () => pending.current?.abort();
  }, [scope, url, active]);
  return {
    scene,
    apply,
    failure,
    clear: () => {
      pending.current?.abort();
      setFailure('');
      setApplied(undefined);
    },
  };
}

function loadPresets(key: string): Preset[] {
  const items: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
  if (!Array.isArray(items)) return [];
  return items.slice(0, 20).filter((item) => {
    try {
      return (
        typeof item?.name === 'string' &&
        item.name.length <= 24 &&
        typeof item.query === 'string' &&
        sceneQuery(item.query) === item.query
      );
    } catch {
      return false;
    }
  });
}

/** 粘贴完整链接时仅提取查询参数，不访问链接或复制路径、凭据和片段。 */
function manualQuery(input: string) {
  const text = input.trim();
  if (!/^https?:\/\//i.test(text)) return sceneQuery(text);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error('请检查链接格式');
  }
  if (url.username || url.password || /[\r\n]/.test(text))
    throw new Error('请输入有效的单行链接，请勿包含登录信息');
  if (!url.search) throw new Error('链接中没有可用的查询参数');
  return sceneQuery(url.search);
}

/** 场景按钮只操作已生效的参数，手填草稿独立保存，直到用户明确应用。 */
export default function PreviewScenes({
  previewId,
  entryPath,
  query,
  frameRoot,
  onClose,
  onApply,
  onDraft,
}: {
  previewId: string;
  entryPath: string;
  query: string;
  frameRoot: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  onApply: (query: string) => Promise<void>;
  onDraft?: (instruction: string) => void;
}) {
  const [draft, setDraft] = useState('');
  const [info, setInfo] = useState<PreviewScenesData>();
  const [loadError, setLoadError] = useState(false);
  const [saved, setSaved] = useState<Preset[]>([]);
  const [name, setName] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<boolean>();
  const [notice, setNotice] = useState('');
  const [running, setRunning] = useState(false);
  const action = useRef<AbortController | null>(null);
  const storageKey = 'pixelprint:scenes:v1:' + info?.scope;
  useEffect(() => {
    const controller = new AbortController();
    data<PreviewScenesData>(`/previews/${id(previewId)}/scenes`, { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return;
        setInfo(result);
        try {
          setSaved(loadPresets('pixelprint:scenes:v1:' + result.scope));
        } catch {
          setNotice('无法读取本地场景，仍可手动测试');
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoadError(true);
      });
    return () => {
      controller.abort();
      action.current?.abort();
    };
  }, [previewId]);
  let normalized = '',
    error = '';
  try {
    normalized = manualQuery(draft);
  } catch (e) {
    error = errorMessage(e);
  }
  const params = new URLSearchParams(query);
  function edit(value: string) {
    setDraft(value);
    setNotice('');
  }
  async function apply(value: string, reset = false) {
    if (running) return;
    setNotice('');
    setName(null);
    setRunning(true);
    try {
      await onApply(value);
      if (reset) setDraft('');
    } catch (e) {
      setNotice(errorMessage(e));
    } finally {
      setRunning(false);
    }
  }
  function persist(items: Preset[]) {
    try {
      localStorage.setItem(storageKey, JSON.stringify(items));
      setSaved(items);
      setName(null);
      setNotice('已更新本地场景');
    } catch {
      setNotice('浏览器未能保存场景，请检查存储权限');
    }
  }
  async function click(label: string) {
    const frame = frameRoot.current?.querySelector<HTMLIFrameElement>(
      'iframe[title="当前会话浏览器预览"]',
    );
    if (!frame || running) return;
    const controller = new AbortController();
    action.current = controller;
    setRunning(true);
    setNotice('');
    try {
      await runSceneAction(frame, label, controller.signal);
      setNotice('已点击「' + label + '」');
    } catch (e) {
      if (!controller.signal.aborted) setNotice(errorMessage(e));
    } finally {
      if (!controller.signal.aborted) setRunning(false);
    }
  }
  return (
    <aside
      aria-label="场景测试"
      className="pp-scenes"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <header>
        <strong>场景测试</strong>
        <button aria-label="关闭场景测试" onClick={onClose}>
          ×
        </button>
      </header>
      <div className="pp-scenes-body">
        {saved.length > 0 && (
          <section>
            <h4>已保存的场景</h4>
            <div className="pp-scene-buttons">
              {saved.map((item) => (
                <span className="pp-saved" key={item.name}>
                  <button disabled={running} title={item.query} onClick={() => apply(item.query)}>
                    {item.name}
                  </button>
                  <button
                    aria-label={'删除场景 ' + item.name}
                    onClick={() => persist(saved.filter((p) => p !== item))}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          </section>
        )}
        {!info && <p>{loadError ? '未能读取页面场景，可手动输入参数。' : '正在识别页面场景…'}</p>}
        {info && !info.groups.length && <p>未识别到可切换的状态，可手动输入页面支持的参数。</p>}
        {info?.groups.map((group) => (
          <section key={group.key}>
            <h4 title={group.key}>{group.label}</h4>
            <div className="pp-scene-buttons">
              {group.options.map(({ value, label }) => {
                const selected = params.get(group.key) === value;
                return (
                  <button
                    key={value}
                    title={group.key + '=' + value}
                    disabled={running}
                    aria-pressed={selected}
                    onClick={() => {
                      if (selected) params.delete(group.key);
                      else params.set(group.key, value);
                      void apply(params.toString());
                    }}
                  >
                    {selected && <span aria-hidden="true">✓ </span>}
                    {label}
                  </button>
                );
              })}
            </div>
          </section>
        ))}
        {!!info?.actions.length && (
          <section>
            <h4>交互测试</h4>
            <div className="pp-scene-buttons">
              {info.actions.map((label) => (
                <button key={label} disabled={running} onClick={() => void click(label)}>
                  <span aria-hidden="true">▷ </span>
                  {label}
                </button>
              ))}
            </div>
          </section>
        )}
        <details open={expanded ?? !info?.groups.length}>
          <summary
            onClick={(e) => {
              e.preventDefault();
              setExpanded(!(expanded ?? !info?.groups.length));
            }}
          >
            自定义 URL 参数
          </summary>
          <textarea
            aria-label="自定义 URL 参数"
            spellCheck={false}
            rows={3}
            maxLength={2048}
            value={draft}
            onChange={(e) => edit(e.target.value)}
            placeholder="输入参数或粘贴带参数的链接"
            disabled={running}
          />
          <p>应用后将替换当前场景参数。仅提取链接中的参数，请勿填写敏感信息。</p>
          {error && <p role="alert">{error}</p>}
          {draft.trim() && (
            <button
              className="pp-apply"
              disabled={running || !!error || !normalized || normalized === query}
              onClick={() => void apply(normalized)}
            >
              应用
            </button>
          )}
        </details>
        {onDraft && query && (
          <button
            className="pp-to-chat"
            onClick={() => {
              try {
                onDraft('当前预览入口 ' + entryPath + '，已应用参数 ?' + query);
                setNotice('已加入对话草稿');
              } catch (e) {
                setNotice(errorMessage(e));
              }
            }}
          >
            将已应用参数加入对话
          </button>
        )}
      </div>
      <footer>
        {notice && <p role="status">{notice}</p>}
        {name !== null && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!name.trim() || running || !query) return;
              if (saved.some((item) => item.name === name.trim()))
                return setNotice('场景名称已存在，请更换名称');
              if (saved.length >= 20) return setNotice('最多保存 20 个场景，请先删除旧场景');
              persist([...saved, { name: name.trim(), query }]);
            }}
          >
            <input
              autoFocus
              maxLength={24}
              placeholder="场景名称"
              aria-label="场景名称"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            <button type="submit" disabled={!name.trim() || running || !query}>
              保存
            </button>
            <button type="button" onClick={() => setName(null)}>
              取消
            </button>
          </form>
        )}
        <div>
          <button disabled={running} onClick={() => void apply('', true)}>
            <span aria-hidden="true">↺ </span>恢复默认
          </button>
          <button
            disabled={!info || !query || running || name !== null}
            onClick={() => {
              setNotice('');
              setName('');
            }}
          >
            保存场景
          </button>
        </div>
      </footer>
    </aside>
  );
}
