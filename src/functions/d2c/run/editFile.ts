import { createHash } from 'node:crypto';
import { z } from 'zod';
import { toolArgumentDetail } from './agent/argumentFeedback';
import { toolIssue } from './toolFeedback';

const fragmentSchema = z.strictObject({ oldText: z.string().min(1), newText: z.string() });
const fragmentsSchema = z.array(fragmentSchema).min(1);
export type FileEdit = z.infer<typeof fragmentSchema>;
export const fileSha256Schema = z.string().regex(/^[a-f0-9]{64}$/);

export const singleEditFileSchema = z.object({
  path: z.string(),
  ...fragmentSchema.shape,
  expectedSha256: fileSha256Schema.nullish(),
  edits: z.never().optional(),
});

/** 两种形式互斥；工具声明保留对象根节点，供模型发现 edits 及其元素契约。 */
export const editFileSchema = singleEditFileSchema
  .partial({ oldText: true, newText: true })
  .extend({ edits: fragmentsSchema.optional() })
  .refine(({ edits, oldText, newText }) =>
    edits === undefined
      ? oldText !== undefined && newText !== undefined
      : oldText === undefined && newText === undefined,
  )
  .meta({
    description: '传 oldText 和 newText，或传 edits 数组。两种形式互斥。',
    if: { required: ['edits'] },
    then: { properties: { oldText: false, newText: false } },
    else: { required: ['oldText', 'newText'] },
  });

/** 字段级纠错只反馈类型和长度，不回传摘要、源码或替换片段。 */
export function editArgumentDetail(args: Record<string, unknown>): string | undefined {
  if (args.edits !== undefined && (args.oldText !== undefined || args.newText !== undefined))
    return 'edits 与顶层 oldText/newText 不能混用。';
  const schema = args.edits === undefined ? singleEditFileSchema : editFileSchema;
  const parsed = schema.safeParse(args);
  if (!parsed.success && parsed.error.issues.some((issue) => issue.path[0] !== 'expectedSha256'))
    return toolArgumentDetail(schema, args);
  if (args.expectedSha256 != null && typeof args.expectedSha256 !== 'string')
    return 'expectedSha256 必须是64位小写十六进制字符串，请重新read_file取得原值。';
  if (typeof args.expectedSha256 === 'string' && !/^[a-f0-9]{64}$/.test(args.expectedSha256))
    return `expectedSha256 要求64位小写十六进制；当前长度为${args.expectedSha256.length}。请重新read_file复制完整sha256，不要截短或猜测。`;
  if (
    parsed.success &&
    (parsed.data.edits ?? [parsed.data]).some((edit) => edit.oldText === edit.newText)
  )
    return 'oldText 与 newText 相同，无需执行写入。';
  return undefined;
}

/** 精确替换一个已读片段；摘要过期或匹配不唯一时不写入，交回模型重新读取定位。 */
export function editFileText(
  path: string,
  current: string,
  oldText: string,
  newText: string,
  expectedSha256: string,
) {
  return editFileFragments(path, current, [{ oldText, newText }], expectedSha256);
}

/** 所有匹配都在同一快照上定位，验证后按原始偏移一次拼出完整结果。 */
export function editFileFragments(
  path: string,
  current: string,
  edits: FileEdit[],
  expectedSha256: string,
) {
  const reject = (
    code: 'EDIT_REVISION_CONFLICT' | 'EDIT_MATCH_INVALID' | 'INVALID_ARGUMENT',
  ): never => {
    throw toolIssue(
      code,
      'VALIDATION_FAILED',
      { stage: 'tool', tool: 'edit_file' },
      {
        path: path.slice(0, 1024),
        ...(code === 'INVALID_ARGUMENT'
          ? { detail: editArgumentDetail({ path, edits, expectedSha256 }) }
          : {}),
      },
    );
  };
  if (
    !fileSha256Schema.safeParse(expectedSha256).success ||
    !fragmentsSchema.safeParse(edits).success ||
    edits.some(({ oldText, newText }) => oldText === newText)
  )
    reject('INVALID_ARGUMENT');
  if (createHash('sha256').update(current).digest('hex') !== expectedSha256)
    reject('EDIT_REVISION_CONFLICT');
  const matches = edits
    .map(({ oldText, newText }) => {
      const start = current.indexOf(oldText);
      if (start < 0 || current.indexOf(oldText, start + 1) >= 0) reject('EDIT_MATCH_INVALID');
      return { start, end: start + oldText.length, newText };
    })
    .sort((a, b) => a.start - b.start);
  let end = 0;
  const parts: string[] = [];
  for (const match of matches) {
    if (match.start < end) reject('EDIT_MATCH_INVALID');
    parts.push(current.slice(end, match.start), match.newText);
    end = match.end;
  }
  return parts.join('') + current.slice(end);
}
