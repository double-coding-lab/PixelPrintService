import { PandaSkeleton } from '../components/PandaLoading';
import { useDisplayImage } from './displayImage';
import React, { useState } from 'react';
import { Alert, Button, Empty, Image, Select, Spin, Tooltip } from 'antd';
import Icon from '../components/Icon';
import type { FileInfo } from './types';

/** 只选正式保存的完整目标根基准，不将切图或运行截图冒充设计原图。 */
export function designReferenceFiles(files: FileInfo[] = []) {
  return files
    .filter(
      (file) =>
        ['asset', 'attachment'].includes(file.kind) &&
        /^design-reference\/root-\d+_\d+\.png$/.test(file.path),
    )
    .sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
}

/** 图片地址只来自现有文件摘要，拒绝脚本、data 和协议相对地址。 */
export function imageUrl(value?: string | null) {
  if (!value || value.startsWith('//')) return undefined;
  if (value.startsWith('/') && !value.includes('\\')) return value;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

/** 一份固定修订的原图；切换图片后重新显示加载状态和尺寸。 */
function ReferenceImage({ file, children }: { file: FileInfo; children: React.ReactNode }) {
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [dimensions, setDimensions] = useState('');
  const url = imageUrl(file.url);
  const display = useDisplayImage(url, imageUrl(file.webpUrl));
  const node = file.path
    .match(/root-(\d+)_(\d+)\.png$/)
    ?.slice(1)
    .join(':');
  const details = [node && '节点 ' + node, '图片修订 r' + file.revision]
    .filter(Boolean)
    .join(' · ');
  return (
    <>
      <div className="design-reference-meta">
        <strong>原设计稿</strong>
        {dimensions && <span className="design-reference-dimensions">{dimensions}</span>}
        <Tooltip title={details} trigger={['hover', 'focus', 'click']}>
          <Button
            type="text"
            size="small"
            aria-label={'截图详情，' + details}
            icon={<Icon name="info" />}
          />
        </Tooltip>
        {children}
      </div>
      {!url || failed ? (
        <Alert
          type="warning"
          showIcon
          title="设计稿截图暂不可用"
          description="可重新加载图片，或在源码与资源中查看已保存的基准图。"
          action={
            url ? (
              <Button
                size="small"
                onClick={() => {
                  setFailed(false);
                  setLoaded(false);
                }}
              >
                重新加载图片
              </Button>
            ) : undefined
          }
        />
      ) : (
        <>
          {!loaded && (
            <div className="design-reference-loading" role="status">
              <Spin size="small" />
              <span>正在加载设计稿…</span>
            </div>
          )}
          <div className="design-reference-canvas">
            <Image
              key={display.src}
              src={display.src ?? undefined}
              referrerPolicy="no-referrer"
              alt={`原设计稿截图${node ? `，节点 ${node}` : ''}`}
              preview={{ mask: '放大查看原图' }}
              onLoad={(event) => {
                const image = event.target;
                if (image instanceof HTMLImageElement)
                  setDimensions(`${image.naturalWidth} × ${image.naturalHeight} px`);
                setLoaded(true);
              }}
              onError={() => display.onError(() => setFailed(true))}
            />
          </div>
        </>
      )}
    </>
  );
}

/** 会话可显式重新生成基准，冻结版本仅展示已有文件。 */
export default function DesignReferencePanel({
  files,
  loading = false,
  busy = false,
  onRegenerate,
}: {
  files?: FileInfo[];
  loading?: boolean;
  busy?: boolean;
  onRegenerate?: () => Promise<void>;
}) {
  const [selected, setSelected] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const images = designReferenceFiles(files);
  const file = images.find((image) => image.fileId === selected) ?? images[0];
  const actions = onRegenerate && (
    <div className="design-reference-actions">
      <Button
        type="text"
        size="small"
        icon={<Icon name="refresh" />}
        loading={submitting || busy}
        disabled={loading || busy || submitting}
        onClick={async () => {
          if (submitting || busy) return;
          setSubmitting(true);
          setError('');
          setNotice('');
          try {
            await onRegenerate();
            setNotice('已开始生成，进度可在对话中查看。');
          } catch (reason) {
            setError(reason instanceof Error ? reason.message : '提交失败，请重试');
          } finally {
            setSubmitting(false);
          }
        }}
      >
        重新生成
      </Button>
    </div>
  );
  return (
    <section className="design-reference-panel" aria-label="原设计稿截图">
      {!file && actions}
      {error && <Alert type="error" showIcon title={error} />}
      {notice && <Alert type="info" showIcon title={notice} />}
      {loading && !file ? (
        <PandaSkeleton active paragraph={{ rows: 4 }} />
      ) : !file ? (
        <Empty
          description={onRegenerate ? '暂无设计稿截图，点击重新生成即可。' : '暂无原设计稿截图。'}
        />
      ) : (
        <>
          {images.length > 1 && (
            <Select
              aria-label="选择原设计稿截图"
              value={file.fileId}
              onChange={setSelected}
              options={images.map((image) => ({ value: image.fileId, label: image.path }))}
            />
          )}
          <ReferenceImage key={`${file.fileId}:${file.revision}:${file.url}`} file={file}>
            {actions}
          </ReferenceImage>
        </>
      )}
    </section>
  );
}
