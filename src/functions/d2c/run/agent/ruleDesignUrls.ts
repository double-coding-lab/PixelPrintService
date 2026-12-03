import { HumanMessage, HumanMessageChunk, type BaseMessage } from '@langchain/core/messages';
import { messageDesignUrls } from '../designContext';

/** 仅使用本轮入口或本轮已应用的最后一条人工 guidance；不从摘要、平台提醒或工具正文补链接。 */
export function currentRuleDesignUrls(
  messages: BaseMessage[],
  admissionId: string | undefined,
  applied: unknown,
) {
  if (!admissionId) return [];
  const matches = (id: string) =>
    messages.filter(
      (m) => m.id === id && HumanMessage.isInstance(m) && !HumanMessageChunk.isInstance(m),
    );
  const admission = matches(admissionId);
  if (admission.length !== 1) return [];
  let source = admission[0];
  if (Array.isArray(applied) && applied.length) {
    const latest = applied.at(-1);
    if (typeof latest !== 'string') return [];
    const guidance = matches(latest);
    if (guidance.length !== 1) return [];
    if (messages.indexOf(guidance[0]) > messages.indexOf(source)) source = guidance[0];
  }
  return [...messageDesignUrls(source.text)];
}
