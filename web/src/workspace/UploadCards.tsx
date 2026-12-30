import { useState, type DragEvent } from 'react';
import { Button, Image } from 'antd';
import { CloseOutlined } from '@ant-design/icons';
import type { DraftImage } from './attachments';
import type { UploadReference } from './uploadSessionJson';

/** 只接管文件拖放，保留编辑区原生拖动文本行为。 */
export function useComposerDrop(add: (files: File[]) => void) {
  const [dragging, setDragging] = useState(false);
  function over(event: DragEvent<HTMLElement>) {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    setDragging(true);
  }
  return {
    'data-dragging': dragging,
    onDragEnter: over,
    onDragOver: over,
    onDragLeave(event: DragEvent<HTMLElement>) {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
    },
    onDrop(event: DragEvent<HTMLElement>) {
      setDragging(false);
      if (!event.dataTransfer.types.includes('Files')) return;
      event.preventDefault();
      event.stopPropagation();
      add(Array.from(event.dataTransfer.files));
    },
  };
}

function size(value?: number) {
  if (!value) return '';
  if (value < 1024) return value + ' B';
  if (value < 1024 * 1024) return Math.ceil(value / 1024) + ' KB';
  return (value / 1024 / 1024).toFixed(1) + ' MB';
}

/** 文件名和状态占据独立一列，移除按钮始终在预览区域之外。 */
export function UploadCards({
  files,
  images = [],
  disabled,
  removeFile,
  removeImage,
  retry,
}: {
  files: UploadReference[];
  images?: DraftImage[];
  disabled?: boolean;
  removeFile?: (index: number) => void;
  removeImage?: (key: string) => void;
  retry?: (key: string) => void;
}) {
  if (!files.length && !images.length) return null;
  const draft = !!removeFile;
  function remove(name: string, onClick: () => void) {
    return (
      <Button
        type="text"
        shape="circle"
        size="small"
        className="attachment-remove"
        aria-label={'移除 ' + name}
        title="从本条消息移除"
        disabled={disabled}
        onClick={onClick}
        icon={<CloseOutlined />}
      />
    );
  }
  return (
    <div
      className={'upload-cards' + (images.length ? ' draft-images' : '')}
      aria-label={draft ? '待发送附件' : '消息附件'}
    >
      {images.map((image) => {
        const name = image.file?.name ?? '分支截图';
        const bytes = size(image.file?.size ?? image.attachment?.size);
        return (
          <div className="attachment-card" key={image.key}>
            <Image src={image.url} alt={name} width={44} height={44} preview={{ mask: '预览' }} />
            <div className="attachment-info">
              <strong title={name}>{name}</strong>
              <small role="status" data-state={image.status}>
                {image.status === 'failed' ? (
                  <>
                    上传失败{' '}
                    <Button type="link" size="small" onClick={() => retry?.(image.key)}>
                      重试
                    </Button>
                  </>
                ) : (
                  <>
                    {bytes && bytes + ' · '}
                    {image.status === 'ready' ? '已上传' : '上传中…'}
                  </>
                )}
              </small>
            </div>
            {remove(name, () => removeImage?.(image.key))}
            {image.error && <span className="attachment-error">{image.error}</span>}
          </div>
        );
      })}
      {files.map((file, index) => {
        const zip = file.count !== undefined;
        const detail = [
          size(file.size),
          zip ? '已解压 ' + file.count + ' 项' : file.isAnimation ? 'Lottie' : '已上传',
          file.ignored ? '跳过 ' + file.ignored + ' 项' : '',
        ]
          .filter(Boolean)
          .join(' · ');
        return (
          <div
            className="attachment-card"
            key={file.path + index}
            title={file.path + ' · ' + detail}
          >
            <span className="attachment-type" data-zip={zip}>
              {zip ? 'ZIP' : 'JSON'}
            </span>
            <div className="attachment-info">
              <strong>{file.name}</strong>
              <small>{detail}</small>
            </div>
            {removeFile && remove(file.name, () => removeFile(index))}
          </div>
        );
      })}
    </div>
  );
}
