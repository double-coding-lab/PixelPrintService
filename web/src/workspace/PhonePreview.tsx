import { usePreviewSpace } from './previewSplit';
import PandaLoading from '../components/PandaLoading';
import React, { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Button, Spin } from 'antd';
import Icon from '../components/Icon';
import { ConversationDivider } from './ConversationView';
import { phoneViewports, previewViewportLayout } from './phoneViewport';

/** 全屏只改变原DOM的展示方式，保留iframe、票据及页面交互状态。 */
export function usePhonePreview(available: boolean) {
  const [fullscreen, setFullscreen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const settingsButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef<HTMLElement | null>(null);
  const opened = useRef(false);
  const native = useRef(false);

  function close() {
    opened.current = false;
    setFullscreen(false);
    if (document.fullscreenElement === root.current) void document.exitFullscreen().catch(() => {});
  }
  function open() {
    if (!available) return;
    setSettingsOpen(false);
    restoreFocus.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    opened.current = true;
    native.current = false;
    setFullscreen(true);
    try {
      void root.current
        ?.requestFullscreen?.()
        .then(() => {
          native.current = document.fullscreenElement === root.current;
          if (!opened.current && document.fullscreenElement === root.current)
            void document.exitFullscreen().catch(() => {});
        })
        .catch(() => {});
    } catch {
      // 不支持浏览器全屏或被拒绝时，保留页面内的全屏展示。
    }
  }
  useEffect(() => {
    if (!available) {
      close();
      setSettingsOpen(false);
    }
  }, [available]);
  useEffect(() => {
    if (!fullscreen) return;
    const priorOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const background: { element: HTMLElement; inert: boolean }[] = [];
    for (
      let element: HTMLElement | null = root.current;
      element?.parentElement;
      element = element.parentElement
    ) {
      for (const sibling of element.parentElement.children) {
        if (sibling !== element && sibling instanceof HTMLElement) {
          background.push({ element: sibling, inert: sibling.inert });
          sibling.inert = true;
        }
      }
      if (element.parentElement === document.body) break;
    }
    const change = () => {
      if (document.fullscreenElement === root.current) native.current = true;
      else if (native.current) close();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Tab') {
        const controls = root.current?.querySelectorAll<HTMLElement>(
          'button:not(:disabled), select, textarea:not(:disabled), a[href], iframe',
        );
        const first = controls?.[0],
          last = controls?.[controls.length - 1];
        if (
          first &&
          last &&
          ((event.shiftKey && document.activeElement === first) ||
            (!event.shiftKey && document.activeElement === last))
        ) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        }
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    };
    document.addEventListener('fullscreenchange', change);
    document.addEventListener('keydown', key, true);
    return () => {
      opened.current = false;
      document.body.style.overflow = priorOverflow;
      background.forEach(({ element, inert }) => {
        element.inert = inert;
      });
      document.removeEventListener('fullscreenchange', change);
      document.removeEventListener('keydown', key, true);
      if (document.fullscreenElement === root.current)
        void document.exitFullscreen().catch(() => {});
      if (restoreFocus.current?.isConnected) restoreFocus.current.focus();
    };
  }, [fullscreen]);
  return {
    root,
    fullscreen,
    available,
    open,
    close,
    settingsOpen,
    setSettingsOpen,
    settingsButton,
  };
}
export type PhonePreviewState = ReturnType<typeof usePhonePreview>;

/** 位于预览上方，弹层控件不参与预览高度计算。 */
export function PhonePreviewSettingsButton({ preview }: { preview: PhonePreviewState }) {
  return (
    <Button
      size="small"
      title="预览设置"
      disabled={!preview.available}
      aria-haspopup="dialog"
      icon={<Icon name="sliders" />}
      ref={preview.settingsButton}
      className="phone-preview-settings-button"
      aria-expanded={preview.settingsOpen}
      onClick={() => preview.setSettingsOpen(!preview.settingsOpen)}
    >
      预览设置
    </Button>
  );
}

export type PreviewLoadingState = { title: string; entryPath?: string | null };

/** 加载提示位于显示区域内，独立于页面缩放和滚动位置。 */
export function PreviewLoading({ title, entryPath }: PreviewLoadingState) {
  return (
    <div className="preview-loading-indicator" role="status" aria-live="polite">
      <Spin size="large" indicator={<PandaLoading size={96} />} />
      <strong>{title}</strong>
      {entryPath && <code>{entryPath}</code>}
    </div>
  );
}

/** 常规工具条中的全屏入口，未有可见页面时禁用。 */
export function PhonePreviewButton({ preview }: { preview: PhonePreviewState }) {
  return (
    <Button
      size="small"
      title="全屏预览"
      icon={<Icon name="maximize" />}
      disabled={!preview.available}
      onClick={preview.open}
    >
      全屏预览
    </Button>
  );
}

/** 视口控制页面布局，缩放只控制显示大小；普通与全屏共用同一 iframe。 */
export default function PhonePreview({
  preview,
  children,
  scenePanel,
  inspecting = false,
  toolbarStart,
  sidebar,
  onResetFrame,
  settingsMode = 'inline',
  loading,
}: {
  preview: PhonePreviewState;
  children: ReactNode;
  scenePanel?: ReactNode;
  inspecting?: boolean;
  toolbarStart?: ReactNode;
  sidebar?: ReactNode;
  onResetFrame?: () => void;
  settingsMode?: 'inline' | 'popover';
  loading?: PreviewLoadingState;
}) {
  const [chatWidth, setChatWidth] = useState(55);
  const [landscape, setLandscape] = useState(false);
  const [preset, setPreset] = useState<string>('standard');
  const [zoom, setZoom] = useState<number | 'fit'>('fit');
  const [available, setAvailable] = useState({
    width: 422,
    height: 876,
    paddingX: 32,
    paddingY: 32,
  });
  const stage = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  const [settingsPosition, setSettingsPosition] = useState({ top: 0, left: 0, width: 460 });
  const exit = useRef<HTMLButtonElement>(null);
  const visible = preview.available || !!loading;
  // 横屏对调布局坐标轴，保持 iframe 的真实 CSS 尺寸与显示缩放互相独立。
  const rotated = landscape && preset !== 'responsive';
  function layoutAt(value: number | 'fit') {
    return rotated
      ? previewViewportLayout(
          available.height,
          available.width,
          preset,
          value,
          available.paddingY,
          available.paddingX,
        )
      : previewViewportLayout(
          available.width,
          available.height,
          preset,
          value,
          available.paddingX,
          available.paddingY,
        );
  }
  const layout = layoutAt(zoom);
  const { scale } = layout;
  const width = rotated ? layout.height : layout.width;
  const height = rotated ? layout.width : layout.height;
  usePreviewSpace(
    preview.available && !preview.fullscreen,
    preset === 'responsive' ? null : width * (zoom === 'fit' ? 1 : zoom),
    inspecting || !!scenePanel,
  );
  const fittedScale = zoom === 'fit' ? scale : layoutAt('fit').scale;
  const floatingSettings = settingsMode === 'popover' && !preview.fullscreen;
  useEffect(() => {
    if (!stage.current) return;
    const element = stage.current;
    const resize = () => {
      const width = element.clientWidth;
      const height = element.clientHeight;
      const style = content.current && getComputedStyle(content.current);
      const paddingX = style ? parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) : 32;
      const paddingY = style ? parseFloat(style.paddingTop) + parseFloat(style.paddingBottom) : 32;
      setAvailable((prior) =>
        prior.width === width &&
        prior.height === height &&
        prior.paddingX === paddingX &&
        prior.paddingY === paddingY
          ? prior
          : { width, height, paddingX, paddingY },
      );
    };
    resize();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(resize);
    observer?.observe(element);
    if (content.current) observer?.observe(content.current);
    window.addEventListener('resize', resize);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', resize);
    };
  }, [preview.fullscreen, preview.available]);
  // 浮层挂载在body，滚动预览正文不会改变其屏幕位置或裁剪它。
  useLayoutEffect(() => {
    if (!floatingSettings || !preview.settingsOpen) return;
    const position = () => {
      const anchor = preview.settingsButton.current?.getBoundingClientRect();
      const panelHeight = toolbar.current?.offsetHeight || 120;
      const width = Math.min(460, window.innerWidth - 16);
      const top = Math.max(
        8,
        Math.min((anchor?.bottom ?? 0) + 8, window.innerHeight - panelHeight - 8),
      );
      const left = Math.max(
        8,
        Math.min((anchor?.right ?? window.innerWidth - 8) - width, window.innerWidth - width - 8),
      );
      setSettingsPosition((prior) =>
        prior.top === top && prior.left === left && prior.width === width
          ? prior
          : { top, left, width },
      );
    };
    position();
    const observer =
      typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(position);
    if (toolbar.current) observer?.observe(toolbar.current);
    window.addEventListener('resize', position);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', position);
    };
  }, [floatingSettings, preview.settingsOpen, preview.settingsButton]);
  useEffect(() => {
    if (preview.fullscreen) exit.current?.focus();
  }, [preview.fullscreen]);
  useEffect(() => {
    if (!preview.settingsOpen) return;
    const dismiss = (event: PointerEvent) => {
      const target = event.target;
      if (
        target instanceof Element &&
        !toolbar.current?.contains(target) &&
        !target.closest('.phone-preview-settings-button, .ant-select-dropdown')
      )
        preview.setSettingsOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') preview.setSettingsOpen(false);
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', escape);
    };
  }, [preview.settingsOpen, preview.setSettingsOpen]);
  const settings = (
    <div
      ref={toolbar}
      className={`phone-preview-toolbar${toolbarStart ? ' has-entry' : ''}${floatingSettings ? ' is-floating' : ''}`}
      hidden={floatingSettings && !preview.settingsOpen}
      style={floatingSettings ? settingsPosition : undefined}
      role={floatingSettings ? 'dialog' : undefined}
      aria-label={floatingSettings ? '预览设置' : undefined}
    >
      {toolbarStart || <strong>手机预览</strong>}
      <label>
        <span className="phone-preview-screen-label">视口</span>
        <select
          aria-label="预览视口尺寸"
          value={preset}
          onChange={(event) => setPreset(event.target.value)}
        >
          <option value="responsive">
            适合窗口{preset === 'responsive' ? ` · ${width} × ${height}` : ''}
          </option>
          {phoneViewports.map((item) => (
            <option key={item.id} value={item.id}>
              {item.label}
            </option>
          ))}
        </select>
      </label>
      <Button
        size="small"
        disabled={preset === 'responsive'}
        aria-label="切换横屏"
        aria-pressed={rotated}
        title={rotated ? '切换为竖屏' : '切换为横屏'}
        onClick={() => setLandscape(!landscape)}
      >
        {rotated ? '竖屏' : '横屏'}
      </Button>
      <label className="phone-preview-zoom">
        <span className="phone-preview-screen-label">缩放</span>
        <select
          aria-label="预览显示缩放"
          value={zoom}
          onChange={(event) =>
            setZoom(event.target.value === 'fit' ? 'fit' : Number(event.target.value))
          }
        >
          <option value="fit">自动适应 · {Math.round(fittedScale * 100)}%</option>
          {[0.25, 0.5, 0.75, 1, 1.25, 1.5, 2].map((value) => (
            <option key={value} value={value}>
              {value * 100}%
            </option>
          ))}
        </select>
      </label>
      <span className="phone-preview-dimensions" aria-live="polite">
        {width} × {height}
      </span>
      {floatingSettings && onResetFrame && (
        <div className="preview-reset">
          <Button
            size="small"
            icon={<Icon name="trash" />}
            onClick={() => {
              preview.setSettingsOpen(false);
              onResetFrame();
            }}
          >
            重置当前预览
          </Button>
          <span>
            仅清理当前页面的内存状态，重新取票加载。保留浏览器缓存、工作台登录与数据、服务端构建缓存。
          </span>
        </div>
      )}
      {preview.fullscreen && (
        <Button ref={exit} size="small" onClick={preview.close} icon={<Icon name="minimize" />}>
          退出全屏
        </Button>
      )}
    </div>
  );
  return (
    <div
      ref={preview.root}
      className={`phone-preview-shell${preview.fullscreen ? ' is-fullscreen' : ''}${!visible ? ' is-pending' : ''}`}
      aria-hidden={!visible}
      inert={!visible}
      role={preview.fullscreen ? 'dialog' : undefined}
      aria-modal={preview.fullscreen ? true : undefined}
      aria-label={preview.fullscreen ? '全屏手机预览' : undefined}
    >
      {floatingSettings
        ? visible && preview.settingsOpen && createPortal(settings, document.body)
        : settings}
      <div
        className="phone-preview-display"
        aria-busy={!!loading}
        style={
          preview.fullscreen && sidebar
            ? ({ '--preview-chat-width': chatWidth + '%' } as React.CSSProperties)
            : undefined
        }
      >
        {preview.fullscreen && sidebar}
        {preview.fullscreen && sidebar && (
          <ConversationDivider value={chatWidth} onChange={setChatWidth} />
        )}
        <div
          ref={stage}
          className="phone-preview-stage"
          inert={!!loading}
          aria-hidden={loading ? true : undefined}
        >
          <div ref={content} className="phone-preview-stage-content">
            <div
              className="phone-preview-device"
              style={{ width: width * scale, height: height * scale }}
            >
              <div
                className="phone-preview-canvas"
                style={{ width, height, transform: `scale(${scale})` }}
              >
                {children}
              </div>
            </div>
          </div>
        </div>
        {loading && (
          <div className="phone-preview-loading">
            <PreviewLoading {...loading} />
          </div>
        )}
        {scenePanel}
      </div>
    </div>
  );
}
