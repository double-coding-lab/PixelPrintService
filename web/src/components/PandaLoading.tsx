import React from 'react';
import { Skeleton, type SkeletonProps } from 'antd';

/** 动画由独立 SVG 提供，状态文本由宿主控件朗读。 */
export default function PandaLoading({
  size,
  className,
  style,
}: {
  size?: number;
  className?: string;
  style?: React.CSSProperties;
}) {
  return (
    <span
      aria-hidden="true"
      className={['panda-loading', className].filter(Boolean).join(' ')}
      style={{
        ...style,
        display: 'inline-block',
        background: "url('/assets/panda-run.svg') center / contain no-repeat",
        width: size,
        height: size && size * 0.9,
      }}
    />
  );
}

/** 骨架屏只在整块内容上方展示一次加载动效。 */
export function PandaSkeleton(props: SkeletonProps) {
  return (
    <div className="panda-skeleton">
      <PandaLoading size={64} />
      <Skeleton {...props} />
    </div>
  );
}
