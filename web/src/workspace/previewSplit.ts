import { createContext, useContext, useLayoutEffect, useState } from 'react';
const defaultChatWidth = 55;

type PreviewSpace = { phone: number | null; tools: boolean };
export const PreviewSpaceContext = createContext<((size: PreviewSpace | null) => void) | null>(
  null,
);

/** 只上报设备和显式缩放，避免把当前列的适应缩放反馈给父布局。 */
export function usePreviewSpace(active: boolean, phone: number | null, tools: boolean) {
  const report = useContext(PreviewSpaceContext);
  useLayoutEffect(() => {
    if (!report || !active) return;
    report({ phone, tools });
    return () => report(null);
  }, [report, active, phone, tools]);
}

/** 仅分配实际可用的两列宽度。手机预留画布内边距与工具栏，桌面和自适应入口保持比例。 */
export function previewColumns(
  available: number,
  preview: PreviewSpace | null,
  manual?: number,
  expanded?: number,
) {
  const base = manual ?? defaultChatWidth;
  if (!available || (!preview?.phone && !preview?.tools))
    return { percent: base, pixels: undefined };
  const minimumChat = Math.min(360, available * 0.45);
  const natural = preview.phone ? Math.max(404, Math.ceil(preview.phone) + 46) : available * 0.45;
  const normal = manual === undefined ? natural : available * (1 - manual / 100);
  const requested = !preview.tools
    ? normal
    : expanded !== undefined
      ? available * (1 - expanded / 100)
      : Math.max(normal, natural + 288);
  const pixels = Math.min(available - minimumChat, Math.max(320, Math.round(requested)));
  return { percent: Math.round(100 * (1 - pixels / available)), pixels };
}

/** 工具展开期间的拖动独立于日常分栏。关闭或切换会话后不保留临时宽度。 */
export function usePreviewSplit(
  scope: string | undefined,
  divider: number,
  mode: 'design' | 'repository' = 'repository',
) {
  const [container, ref] = useState<HTMLDivElement | null>(null);
  const [size, setSize] = useState(0);
  const [space, report] = useState<PreviewSpace | null>(null);
  const [manual, setManual] = useState<number>();
  const storageKey = 'pixelprint:conversation-width';
  /** 只记住用户主动拖动的比例，自动布局和临时侧栏不覆盖偏好。 */
  function saveWidth(value?: number) {
    setManual(value);
    try {
      if (value === undefined) localStorage.removeItem(storageKey);
      else localStorage.setItem(storageKey, String(value));
    } catch {
      // 禁用存储时仍可调整当前布局。
    }
  }
  const [expanded, setExpanded] = useState<number>();
  useLayoutEffect(() => {
    if (!container) return;
    function measure() {
      if (container?.clientWidth) setSize(container.clientWidth);
    }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    return () => observer.disconnect();
  }, [container]);
  useLayoutEffect(() => {
    if (mode === 'design') {
      setManual(undefined);
      setExpanded(undefined);
      return;
    }
    try {
      const width = Number(localStorage.getItem(storageKey));
      // 旧版会把默认 55% 也写入存储，这种情况恢复为自动分栏。
      setManual(
        Number.isInteger(width) && width >= 30 && width < 100 && width !== defaultChatWidth
          ? width
          : undefined,
      );
    } catch {
      setManual(undefined);
    }
    setExpanded(undefined);
  }, [scope, mode]);
  useLayoutEffect(() => {
    if (!space?.tools) setExpanded(undefined);
  }, [space?.tools]);
  // UI 还原在同一右栏内切换场景与审查，保持加载时的分栏比例和用户拖动结果。
  if (mode === 'design')
    return {
      ref: null,
      report: null,
      percent: manual ?? defaultChatWidth,
      pixels: undefined,
      maximum: 75,
      change: setManual,
      reset: () => setManual(undefined),
    };
  const available = Math.max(0, size - divider);
  const layout = previewColumns(available, space, manual, expanded);
  return {
    ref,
    report,
    ...layout,
    maximum: available ? Math.max(70, Math.floor(100 * (1 - 320 / available))) : undefined,
    change: space?.tools ? setExpanded : saveWidth,
    reset: () => {
      setExpanded(undefined);
      saveWidth();
    },
  };
}
