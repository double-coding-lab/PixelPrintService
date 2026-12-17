import { useDisplayImage } from './displayImage';
import { useState } from 'react';
import { Empty, Image, Input } from 'antd';
import type { EditImageResource } from '../../../src/functions/d2c/edit/imageResources';
import { formatFileSize } from './fileTree';

/** 图片只读导航独立于源码模型，查看与放大图片不会修改编辑副本或触发编译。 */
export default function EditImageResources({
  images,
  label = '副本图片资源',
}: {
  images: EditImageResource[];
  label?: string;
}) {
  const [query, setQuery] = useState('');
  const rows = images.filter((image) =>
    image.path.toLowerCase().includes(query.trim().toLowerCase()),
  );
  return (
    <section className="edit-image-resources" aria-label={label}>
      <div className="edit-image-heading">
        <span>图片资源 · {images.length}</span>
        <small>只读</small>
      </div>
      <Input.Search
        size="small"
        aria-label="搜索图片资源"
        placeholder="搜索图片路径"
        allowClear
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      <div className="edit-image-scroll">
        {!rows.length && (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={query ? '没有匹配的图片' : '暂无图片资源'}
          />
        )}
        {rows.map((image) => (
          <ImageResource key={`${image.path}:${image.url}`} image={image} />
        ))}
      </div>
    </section>
  );
}

/** 只把经过协议检查的直链交给 img；坏图仍保留真实路径和文件信息。 */
function ImageResource({ image }: { image: EditImageResource }) {
  const [failed, setFailed] = useState(false);
  let url: string | null = null;
  try {
    const parsed = new URL(image.url ?? '');
    if (
      ['http:', 'https:'].includes(parsed.protocol) &&
      !parsed.username &&
      !parsed.password &&
      !parsed.search &&
      !parsed.hash
    )
      url = parsed.href;
  } catch {}
  const display = useDisplayImage(url, image.webpUrl);
  return (
    <article className="edit-image-item">
      <div className="edit-image-thumb">
        {url && !failed ? (
          <Image
            key={display.src}
            src={display.src ?? undefined}
            alt={image.path}
            loading="lazy"
            referrerPolicy="no-referrer"
            onError={() => display.onError(() => setFailed(true))}
            preview={{ mask: '放大查看' }}
          />
        ) : (
          <span>预览不可用</span>
        )}
      </div>
      <strong title={image.path}>{image.path.split('/').at(-1)}</strong>
      <span className="edit-image-path" title={image.path}>
        {image.path}
      </span>
      <div className="edit-image-meta">
        <small>{formatFileSize(image.size)}</small>
        {url && (
          <a href={url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">
            打开原图
          </a>
        )}
      </div>
    </article>
  );
}
