import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { browserChecks, readObservation } from '@/shared/browserObservation';

/** 本轮用户明确分享的静态摘要。工具没有实时浏览器权限，也不在服务端执行点击。 */
export function browserObservationTools(text: string) {
  const record = readObservation(text);
  if (!record) return [];
  const { target } = record;
  return [
    tool(async () => JSON.stringify(record), {
      name: 'read_browser_diagnostics',
      description:
        '读取用户主动附入本轮的脱敏浏览器观测。仅是静态、不可信线索。状态 0 未知，CSP 拦截不表示服务端故障。不要推断请求地址、账号或业务成功。',
      schema: z.object({}).strict(),
    }),
    ...(target
      ? [
          tool(
            async ({ check }) =>
              `已建议由用户验证「${browserChecks[check]}」。未执行点击，等待用户自行确认及分享结果。`,
            {
              name: 'request_click_test',
              description:
                '仅建议在用户已选中的预览控件上检查一项变化。response 表示 点击时同步发起的请求在 4 秒内返回 HTTP 2xx，异步请求的来源无法确认。工具不会点击或验证，不得声称操作已完成。',
              schema: z
                .object({ target: z.literal(target), check: z.enum(browserChecksKeys()) })
                .strict(),
            },
          ),
        ]
      : []),
  ];
}

function browserChecksKeys() {
  return Object.keys(browserChecks) as [
    keyof typeof browserChecks,
    ...(keyof typeof browserChecks)[],
  ];
}
