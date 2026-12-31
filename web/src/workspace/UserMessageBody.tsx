import React from 'react';
import { Tag } from 'antd';
import MarkdownMessage from '../components/MarkdownMessage';
import Icon from '../components/Icon';
import { messageElements, type ElementReference } from './elementReference';

/** 已发送消息可带有历史格式的引用，正文沿用聊天记录的 Markdown 展示。 */
export function UserMessageBody({
  value,
  onLayoutChange,
}: {
  value: string;
  onLayoutChange?: () => void;
}) {
  const { text, elements } = messageElements(value);
  return (
    <>
      {text && <MarkdownMessage text={text} onLayoutChange={onLayoutChange} />}
      <ElementTags elements={elements} />
    </>
  );
}

/** 输入区和已发送消息共用短标签，只有草稿允许移除。 */
export function ElementTags({
  elements,
  onRemove,
}: {
  elements: ElementReference[];
  onRemove?: (index: number) => void;
}) {
  if (!elements.length) return null;
  return (
    <div className="composer-elements">
      {elements.map((element, index) => (
        <Tag
          key={index + element.block}
          title={element.title}
          closable={!!onRemove}
          onClose={(event) => {
            event.preventDefault();
            onRemove?.(index);
          }}
          color="blue"
        >
          <Icon name="pointer" />
          <span>元素引用 · {element.label}</span>
        </Tag>
      ))}
    </div>
  );
}
