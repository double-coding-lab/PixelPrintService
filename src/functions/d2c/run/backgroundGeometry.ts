import { z } from 'zod';
import type { FigmaSliceNode } from './slicePlan';

const pixels = z.number().int().nonnegative();
export const backgroundCropSchema = z.object({
  originalWidth: pixels.positive(),
  originalHeight: pixels.positive(),
  x: pixels,
  y: pixels,
  width: pixels.positive(),
  height: pixels.positive(),
});
export type BackgroundCrop = z.infer<typeof backgroundCropSchema>;
export const backgroundGeometrySchema = z.object({
  parentNodeId: z.string(),
  x: z.number(),
  y: z.number(),
  width: z.number().positive(),
  height: z.number().positive(),
  mount: z.enum(['parent', 'overflow']),
  crop: backgroundCropSchema.optional(),
});

/** 仅识别整图背景前缀。 */
export function isBackgroundSlice(name: string) {
  return name === 'bg' || name.startsWith('bg-');
}

/** 用导出节点的绝对盒计算带符号偏移；裁剪框从 PNG 像素换算回设计单位。 */
export function backgroundGeometry(
  node: FigmaSliceNode,
  parent: FigmaSliceNode,
  crop?: BackgroundCrop,
): z.infer<typeof backgroundGeometrySchema> | undefined {
  const box = node.absoluteBoundingBox;
  const host = parent.absoluteBoundingBox;
  if (!box || !host || !(box.width > 0 && box.height > 0 && host.width > 0 && host.height > 0))
    return;
  if (
    ![box.x, box.y, box.width, box.height, host.x, host.y, host.width, host.height].every(
      Number.isFinite,
    )
  )
    return;
  const x = box.x - host.x;
  const y = box.y - host.y;
  const overflow =
    x < -0.01 ||
    y < -0.01 ||
    x + box.width > host.width + 0.01 ||
    y + box.height > host.height + 0.01;
  return {
    parentNodeId: parent.id,
    mount: parent.clipsContent !== true && overflow ? 'overflow' : 'parent',
    x: x + (crop ? (crop.x * box.width) / crop.originalWidth : 0),
    y: y + (crop ? (crop.y * box.height) / crop.originalHeight : 0),
    width: crop ? (crop.width * box.width) / crop.originalWidth : box.width,
    height: crop ? (crop.height * box.height) / crop.originalHeight : box.height,
    ...(crop ? { crop } : {}),
  };
}
