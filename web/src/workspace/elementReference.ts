const prefix = '预览元素 ';
export type ElementReference = { label: string; title: string; block: string };

/** 仅缩短标签。保留目标节点及同级序号，完整路径仍供定位和悬停查看。 */
export function elementLabel(selector: string) {
  const leaf = selector.split(' > ').pop()?.trim() || selector;
  const suffix = leaf.match(/:nth-of-type\((\d+)\)$/);
  const text = suffix ? leaf.slice(0, -suffix[0].length) : leaf;
  const chars = Array.from(text);
  const name =
    chars.length > 30 ? chars.slice(0, 16).join('') + '…' + chars.slice(-12).join('') : text;
  return suffix ? name + ' · ' + suffix[1] : name;
}

/** 只拆出草稿末尾完整的预览选择器，普通消息原样保留。 */
export function splitElements(value: string) {
  const elements: ElementReference[] = [];
  const lines = value.split('\n');
  while (lines.length) {
    const block = lines[lines.length - 1];
    if (!block.startsWith(prefix)) break;
    try {
      const selector: unknown = JSON.parse(block.slice(prefix.length));
      if (typeof selector !== 'string' || !selector.trim()) break;
      elements.unshift({ label: elementLabel(selector), title: selector, block });
      lines.pop();
    } catch {
      break;
    }
  }
  return { text: lines.join('\n'), elements };
}

/** 保持原有引用行格式，按完整路径去重。 */
export function withElements(text: string, elements: ElementReference[], selector?: string) {
  const blocks = elements.map((e) => e.block);
  if (selector && !elements.some((e) => e.title === selector))
    blocks.push(prefix + JSON.stringify(selector) + ' ');
  return [text, ...blocks].filter(Boolean).join('\n');
}
