import { z } from 'zod';

/** CSS only: no Playwright engines, frame traversal, XPath or executable expressions. */
const selector = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .refine(
    (value) =>
      !/[\x00-\x1f\x7f]/.test(value) &&
      !/>>|(?:^|\s)(?:xpath|text|id|css)=|:has-text\(|:text\(/i.test(value),
    'Use a bounded CSS selector',
  );
const coordinate = z.number().finite().min(-24000).max(24000);
const text = z.string().max(256);
const numericExpectation = { min: coordinate.optional(), max: coordinate.optional() };
const boundedExpectation = (value: { min?: number; max?: number }) =>
  (value.min !== undefined || value.max !== undefined) &&
  !(value.min !== undefined && value.max !== undefined && value.min > value.max);
const expectations = [
  z.object({ type: z.literal('expect'), selector, state: z.literal('visible') }).strict(),
  z.object({ type: z.literal('expect'), selector, state: z.literal('text'), text }).strict(),
  z
    .object({
      type: z.literal('expect'),
      selector,
      state: z.literal('attribute'),
      attribute: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/),
      value: text,
    })
    .strict(),
  z
    .object({
      type: z.literal('expect'),
      selector,
      state: z.literal('scrollLeft'),
      ...numericExpectation,
    })
    .strict()
    .refine(boundedExpectation),
  z
    .object({
      type: z.literal('expect'),
      selector,
      state: z.literal('centered'),
      container: selector,
      tolerance: z.number().finite().min(0).max(100).default(5),
    })
    .strict(),
  z.object({ type: z.literal('expect'), selector, state: z.literal('hidden') }).strict(),
  z
    .object({ type: z.literal('expect'), selector, state: z.literal('value'), value: text })
    .strict(),
  z
    .object({
      type: z.literal('expect'),
      selector,
      state: z.literal('checked'),
      value: z.boolean(),
    })
    .strict(),
] as const;

/** Only opaque six-digit sRGB expectations are accepted; no CSS expressions or property names. */
const expectedColor = z
  .string()
  .length(7)
  .regex(/^#[0-9a-fA-F]{6}$/);
const channel = '(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])';
const actualColor = z.union([
  z
    .string()
    .length(7)
    .regex(/^#[0-9a-f]{6}$/),
  z
    .string()
    .max(48)
    .regex(
      new RegExp(`^rgba\\(${channel}, ${channel}, ${channel}, (?:0(?:\\.[0-9]{1,16})?|1)\\)$`),
    ),
  z.literal('unsupported'),
]);

/** Bounded geometry and color assertions run in the existing screenshot viewport. */
export const previewLayoutCheckSchema = z
  .object({
    selector,
    color: expectedColor.optional(),
    width: z.number().finite().positive().max(24000).optional(),
    height: z.number().finite().positive().max(24000).optional(),
    container: selector.optional(),
    centerX: z.boolean().optional(),
    centerY: z.boolean().optional(),
    overflow: z.boolean().optional(),
    tolerance: z.number().finite().min(0).max(20).default(3),
  })
  .strict()
  .refine(
    (value) =>
      (value.color !== undefined ||
        value.width !== undefined ||
        value.height !== undefined ||
        value.centerX ||
        value.centerY ||
        value.overflow) &&
      (!(value.centerX || value.centerY) || value.container !== undefined),
  );
export type PreviewLayoutCheck = z.infer<typeof previewLayoutCheckSchema>;

/** Fixed geometry and color evidence only; never page text or arbitrary CSS properties. */
export const previewLayoutResultSchema = z
  .object({
    durationMs: z.number().finite().nonnegative().max(75000),
    checked: z.number().int().min(0).max(300),
    truncated: z.boolean(),
    colors: z
      .array(
        z
          .object({
            selector,
            expected: z
              .string()
              .length(7)
              .regex(/^#[0-9a-f]{6}$/),
            actual: actualColor,
            matched: z.boolean(),
          })
          .strict()
          .refine((value) => value.matched === (value.expected === value.actual)),
      )
      .max(32)
      .optional(),
    issues: z
      .array(
        z
          .object({
            code: z.enum([
              'color_mismatch',
              'width_mismatch',
              'height_mismatch',
              'center_x_mismatch',
              'center_y_mismatch',
              'not_found',
              'ambiguous_selector',
              'not_visible',
              'overflow',
            ]),
            selector,
            expected: z.union([z.number().finite(), expectedColor]).optional(),
            actual: z.union([z.number().finite(), actualColor]).optional(),
          })
          .strict()
          .refine((value) =>
            value.code === 'color_mismatch'
              ? typeof value.expected === 'string' &&
                typeof value.actual === 'string' &&
                value.expected.toLowerCase() !== value.actual
              : (value.expected === undefined || typeof value.expected === 'number') &&
                (value.actual === undefined || typeof value.actual === 'number'),
          ),
      )
      .max(40),
  })
  .strict();
export type PreviewLayoutResult = z.infer<typeof previewLayoutResultSchema>;

/** Every interaction is declarative, bounded and limited to the isolated preview DOM. */
export const previewAnimationResultSchema = z
  .object({ status: z.enum(['changed', 'unchanged', 'unavailable']) })
  .strict();
export type PreviewAnimationResult = z.infer<typeof previewAnimationResultSchema>;

export const previewInspectionOptionsSchema = z
  .object({
    focusSelector: selector.optional(),
    animation: z
      .object({ selector, atMs: z.number().int().min(100).max(5000).optional() })
      .strict()
      .optional(),
    fullPage: z.boolean().optional(),
    layoutChecks: z.array(previewLayoutCheckSchema).max(32).optional(),
    actions: z
      .array(
        z.union([
          z.object({ type: z.literal('click'), selector }).strict(),
          z
            .object({
              type: z.literal('swipe'),
              selector,
              deltaX: z.number().finite().min(-1000).max(1000),
              deltaY: z.number().finite().min(-1000).max(1000),
              pointer: z.enum(['touch', 'mouse']).default('touch'),
              during: z
                .array(
                  z
                    .object({
                      atStep: z.number().int().min(1).max(11),
                      expect: z.union([expectations[1], expectations[2]]),
                    })
                    .strict(),
                )
                .min(1)
                .max(3)
                .optional(),
            })
            .strict()
            .refine((value) => value.deltaX !== 0 || value.deltaY !== 0)
            .refine(
              (value) =>
                value.during?.every(
                  (sample, index, previous) =>
                    index === 0 || sample.atStep > previous[index - 1].atStep,
                ) ?? true,
            ),
          z
            .object({
              type: z.literal('scroll'),
              selector: selector.optional(),
              x: coordinate,
              y: coordinate,
            })
            .strict(),
          ...expectations,
        ]),
      )
      .max(12)
      .optional(),
  })
  .strict();
export type PreviewInspectionOptions = z.input<typeof previewInspectionOptionsSchema>;

/** Trusted protocol strips page exception text and only exposes fixed failure reasons. */
export const previewInteractionResultSchema = z
  .object({
    passed: z.boolean(),
    focus: z
      .object({
        passed: z.boolean(),
        reason: z.enum([
          'completed',
          'not_found',
          'ambiguous_selector',
          'invalid_selector',
          'not_visible',
          'action_failed',
          'timeout',
          'interaction_budget_exceeded',
        ]),
      })
      .strict()
      .optional(),
    steps: z
      .array(
        z
          .object({
            step: z.number().int().min(1).max(12),
            type: z.enum(['click', 'swipe', 'scroll', 'expect']),
            passed: z.boolean(),
            reason: z.enum([
              'completed',
              'matched',
              'not_found',
              'ambiguous_selector',
              'invalid_selector',
              'not_visible',
              'assertion_failed',
              'action_failed',
              'timeout',
              'gesture_out_of_bounds',
              'interaction_budget_exceeded',
            ]),
            during: z
              .array(
                z
                  .object({
                    atStep: z.number().int().min(1).max(11),
                    observed: z.union([z.boolean(), z.string().max(256)]),
                  })
                  .strict(),
              )
              .max(3)
              .optional(),
            observed: z
              .union([z.boolean(), z.number().finite().min(-1e9).max(1e9), z.string().max(256)])
              .optional(),
          })
          .strict(),
      )
      .max(12),
  })
  .strict()
  .refine(
    (value) =>
      value.passed === (value.steps.every((step) => step.passed) && value.focus?.passed !== false),
  );
export type PreviewInteractionResult = z.infer<typeof previewInteractionResultSchema>;

const regionBox = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().positive().finite(),
  height: z.number().positive().finite(),
});
/** Document coordinates describe precisely which portion of a page was rasterized. */
export const previewCoverageSchema = z
  .object({
    mode: z.enum(['page', 'focused']),
    comparison: z
      .object({
        nodeId: z.string().regex(/^[\w:;/-]{1,200}$/),
        scale: z.literal(2),
        expected: regionBox.strict(),
        actual: regionBox
          .extend({
            gaps: z
              .array(
                z
                  .object({ axis: z.enum(['x', 'y']), px: z.number().finite().nonnegative() })
                  .strict(),
              )
              .max(11),
          })
          .strict(),
      })
      .strict()
      .optional(),
    reason: z.enum(['height_limit', 'byte_limit', 'nested_scroll']).optional(),
    documentHeight: z.number().finite().min(0).max(1e9),
    x: z.number().finite().min(0).max(1e9),
    y: z.number().finite().min(0).max(1e9),
    width: z.number().int().min(1).max(1440),
    height: z.number().int().min(1).max(12000),
    viewportHeight: z.literal(900),
    nestedScroll: z.boolean(),
  })
  .strict();
export type PreviewCoverage = z.infer<typeof previewCoverageSchema>;

/** 预览组件可独立升级。旧版本缺少采样，或采样格式不合法时跳过视觉复核。 */
const measurement = z.number().finite().min(-1e7).max(1e7);
export const visualProbeSchema = z
  .object({
    wide: measurement.positive(),
    narrow: measurement.positive().optional(),
    probeMs: measurement.nonnegative().optional(),
    narrowMs: measurement.nonnegative().optional(),
    nodes: z
      .array(
        z
          .object({
            id: z.string().regex(/^[\w:;./-]{1,80}$/),
            x: measurement,
            y: measurement,
            width: measurement.positive(),
            height: measurement.positive(),
            text: z.boolean(),
            fontSize: measurement.optional(),
            fontWeight: measurement,
            lineHeight: measurement.optional(),
            letterSpacing: measurement.optional(),
            wrap: z.boolean(),
            clamp: measurement,
            ellipsis: z.boolean(),
            shadow: z.boolean(),
            blur: z.boolean(),
            opacity: measurement,
            blend: z.string().regex(/^[a-z-]{1,32}$/),
            border: measurement.optional(),
            stroke: z.string().regex(/^[a-z -]{1,32}$/),
            image: z.boolean(),
            fit: z.enum(['cover', 'contain', 'fill', 'none', 'scale-down']).optional(),
            naturalRatio: measurement.positive().optional(),
          })
          .strict(),
      )
      .max(96),
  })
  .strict();
export type VisualProbe = z.infer<typeof visualProbeSchema>;
