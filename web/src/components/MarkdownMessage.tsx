import React, { createContext, useContext } from 'react';
import { Image } from 'antd';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { Element, ElementContent } from 'hast';
import type { Parent, Root } from 'mdast';
import Icon from './Icon';

const ImageLayoutContext = createContext<(() => void) | undefined>(undefined);
const imageBase = 'https://markdown.invalid/';

/**
 * GFM 裸链接的标签和地址从同一字符开始。只拆这类链接，显式指定的地址可包含中文标点。
 */
function remarkChatAutolinks() {
  function splitLinks(parent: Parent) {
    for (let index = 0; index < parent.children.length; index++) {
      const node = parent.children[index];
      if (node.type !== 'link') {
        if ('children' in node) splitLinks(node);
        continue;
      }
      const label = node.children[0];
      if (
        node.children.length !== 1 ||
        label?.type !== 'text' ||
        node.position?.start.offset !== label.position?.start.offset ||
        !/^(?:https?:\/\/|www\.)/i.test(label.value)
      )
        continue;
      const end = label.value.search(/[，。！？；：、”“‘’（）【】《》「」『』　]/u);
      if (end < 0) continue;
      const suffix = label.value.slice(end);
      if (!node.url.endsWith(suffix)) continue;
      node.url = node.url.slice(0, -suffix.length);
      label.value = label.value.slice(0, end);
      parent.children.splice(index + 1, 0, { type: 'text', value: suffix });
    }
  }
  return (tree: Root) => splitLinks(tree);
}

/** 图片只接受完整 HTTP(S) 地址或同源路径，拒绝空值、协议相对地址及协议混淆。 */
export function safeMarkdownImageUrl(value: unknown): string | null {
  if (
    typeof value !== 'string' ||
    !value ||
    /[\s\u0000-\u001f\u007f\\]/u.test(value) ||
    /%(?:0[\da-f]|1[\da-f]|7f|5c)/i.test(value)
  )
    return null;
  if (/^(?:\/\/|[?#])/.test(value)) return null;
  const absolute = /^[a-z][a-z\d+.-]*:/i.test(value);
  if (absolute && !/^https?:\/\//i.test(value)) return null;
  try {
    const url = new URL(value, imageBase);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    if (!absolute && url.origin !== new URL(imageBase).origin) return null;
    return value;
  } catch {
    return null;
  }
}

/** 稳定的图片组件类型使流式正文更新复用原节点；加载与失败都通知父级重算布局。 */
function MarkdownImage({ src, alt, title }: React.ComponentProps<'img'>) {
  const onLayoutChange = useContext(ImageLayoutContext);
  const safeSrc = safeMarkdownImageUrl(src);
  if (!safeSrc) return <span>{alt || '图片地址不可用'}</span>;
  return (
    <Image
      src={safeSrc}
      alt={alt || '图片'}
      title={title}
      onLoad={onLayoutChange}
      onError={onLayoutChange}
      preview={{ cover: '放大查看' }}
      styles={{
        root: { display: 'inline-block', maxWidth: '100%', verticalAlign: 'middle' },
        image: {
          width: 'auto',
          height: 'auto',
          maxWidth: '100%',
          maxHeight: 480,
          objectFit: 'contain',
        },
      }}
    />
  );
}

/** Antd Image 的根节点是 div，含图片的段落改用块容器以保持有效 DOM 结构。 */
function containsImage(node: Element | ElementContent): boolean {
  return node.type === 'element' && (node.tagName === 'img' || node.children.some(containsImage));
}

/** 只读取当前 pre，排除工具栏和 Markdown 自动补的末尾换行。 */
function MarkdownCodeBlock({ node, children }: React.ComponentProps<'pre'> & { node?: Element }) {
  const pre = React.useRef<HTMLPreElement>(null);
  const [status, setStatus] = React.useState('');
  const code = node?.children[0];
  const classes = code?.type === 'element' && code.properties.className;
  const language = Array.isArray(classes)
    ? classes.find((name) => typeof name === 'string' && name.startsWith('language-'))
    : null;

  React.useEffect(() => {
    if (!status) return;
    const timer = window.setTimeout(() => setStatus(''), 2200);
    return () => window.clearTimeout(timer);
  }, [status]);

  /** 剪贴板不可用时选中当前代码，方便直接手动复制。 */
  async function copy() {
    const block = pre.current;
    if (!block) return;
    try {
      await navigator.clipboard.writeText((block.textContent ?? '').replace(/\n$/, ''));
      setStatus('已复制');
    } catch {
      if (!block.isConnected) return;
      window.getSelection()?.selectAllChildren(block);
      setStatus('请手动复制');
    }
  }

  return (
    <div className="markdown-code-block">
      <div className="markdown-code-toolbar">
        <span>{typeof language === 'string' ? language.slice(9) : '代码'}</span>
        <button type="button" className="markdown-code-copy" onClick={copy} aria-label="复制代码">
          <Icon name="copy" />
          <span aria-live="polite">{status || '复制代码'}</span>
        </button>
      </div>
      <pre ref={pre}>{children}</pre>
    </div>
  );
}

/** 所有 renderer 都在模块级创建，避免流式快照或布局回调变化时重挂图片。 */
const markdownComponents: Components = {
  pre: MarkdownCodeBlock,
  a: ({ href, children }) =>
    href ? (
      <a href={href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    ) : (
      <span>{children}</span>
    ),
  p: ({ node, children }) =>
    node && containsImage(node) ? (
      <div style={{ margin: '0 0 10px' }}>{children}</div>
    ) : (
      <p>{children}</p>
    ),
  table: ({ children }) => (
    <div className="markdown-table">
      <table>{children}</table>
    </div>
  ),
  img: MarkdownImage,
};

/** Markdown 将 HTML 作为文本转义；图片原尺寸内缩略展示并分组预览，布局回调可选。 */
function MarkdownMessage({
  text,
  onLayoutChange,
}: {
  text: string;
  /** 图片 onLoad/onError 均调用此回调，供会话维护滚动位置和布局。 */
  onLayoutChange?: () => void;
}) {
  return (
    <div className="event-content markdown-message">
      <ImageLayoutContext.Provider value={onLayoutChange}>
        <Image.PreviewGroup>
          <ReactMarkdown
            remarkPlugins={[remarkGfm, remarkChatAutolinks]}
            components={markdownComponents}
          >
            {text}
          </ReactMarkdown>
        </Image.PreviewGroup>
      </ImageLayoutContext.Provider>
    </div>
  );
}

/** Stable text avoids reparsing Markdown during unrelated pagination and status updates. */
export default React.memo(MarkdownMessage);
