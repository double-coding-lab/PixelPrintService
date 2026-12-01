import { z } from 'zod';

/** 字体目录只包含公开静态地址，不接收任意 CSS 或带身份的 URL。 */
const fontFace = z.object({
  family: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .refine((v) => !/[\\"'{};\u0000-\u001f\u007f]/u.test(v)),
  weight: z.number().int().min(1).max(1000),
  style: z.enum(['normal', 'italic']).default('normal'),
  display: z.enum(['swap', 'auto', 'block', 'fallback', 'optional']).default('swap'),
  format: z.enum(['woff2', 'woff', 'truetype', 'opentype']).default('woff2'),
  src: z
    .string()
    .max(2048)
    .refine((v) => {
      try {
        const url = new URL(v);
        return (
          url.protocol === 'https:' &&
          !url.username &&
          !url.password &&
          !/[\\"'\s\u0000-\u001f\u007f]/u.test(v)
        );
      } catch {
        return false;
      }
    }),
});
export const fontFacesSchema = z
  .array(fontFace)
  .max(128)
  .superRefine((faces, context) => {
    const keys = new Set<string>();
    faces.forEach((face, index) => {
      const key = `${face.family.toLowerCase()}\n${face.weight}\n${face.style}`;
      if (keys.has(key))
        context.addIssue({ code: 'custom', path: [index], message: '字体声明重复' });
      keys.add(key);
    });
  });
export type FontFace = z.infer<typeof fontFace>;

/** 缺省目录兼容旧配置；显式空数组关闭自动注入，目录本身不会写入页面。 */
export const defaultFontFaces: FontFace[] = [
  {
    family: 'FZLanTingYuanS-H-GB',
    weight: 400,
    src: 'https://images3.c-ctrip.com/train/activity/fonts/FZLanTingYuanS-H-GB-full.woff2',
    style: 'normal',
    display: 'swap',
    format: 'woff2',
  },
  ...[
    [300, 'Alibaba-PuHuiTi-Light'],
    [400, 'Alibaba-PuHuiTi-Regular'],
    [500, 'Alibaba-PuHuiTi-Medium'],
    [700, 'AlibabaPuHuiTi-Bold'],
    [900, 'AlibabaPuHuiTi-Heavy'],
  ].map(([weight, file]) => ({
    family: 'Alibaba PuHuiTi',
    weight: Number(weight),
    src: `https://images3.c-ctrip.com/train/activity/fonts/${file}.woff2`,
    style: 'normal' as const,
    display: 'swap' as const,
    format: 'woff2' as const,
  })),
];

/** CSP只开放目录中的字体来源；不放开脚本、连接或其他资源权限。 */
export function fontFaceSources(value: unknown = defaultFontFaces) {
  const result = fontFacesSchema.safeParse(value);
  return result.success
    ? [...new Set(result.data.map((face) => new URL(face.src).origin))].join(' ')
    : '';
}
