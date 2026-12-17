/** 短结构化任务关闭推理，避免推理占满正文预算。 */
export function shortCompletionOptions(name: string) {
  if (/^deepseek-(?:v4(?:[.-]|$)|flash$)/i.test(name)) return { thinking: { type: 'disabled' } };
  if (/^(Qwen|deepseek)/i.test(name)) return { chat_template_kwargs: { enable_thinking: false } };
  return {};
}
