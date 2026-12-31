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

/** 提取聊天记录中的独立引用行，允许历史换行方式，保留代码示例和不完整的引用。 */
export function messageElements(value: string) {
  const elements: ElementReference[] = [];
  if (!value.includes('预览元素')) return { text: value, elements };
  const body: string[] = [];
  let fence = '';
  for (const line of value.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1].startsWith(fence) && !marker[2].trim()) fence = '';
    }
    const match = !fence && /^预览元素\s*（仅供定位）\s*(\{.*\})\s*$/.exec(line);
    if (match) {
      try {
        const data = JSON.parse(match[1]);
        if (
          typeof data.selector === 'string' &&
          data.selector.trim() &&
          typeof data.entry === 'string' &&
          typeof data.revision === 'number' &&
          data.rect &&
          data.styles
        ) {
          elements.push({
            label: elementLabel(data.selector),
            title: data.selector + ' · ' + data.entry + ' r' + data.revision,
            block: line,
          });
          continue;
        }
      } catch {
        // 用户粘贴的普通文本保留原样。
      }
    }
    if (!fence && line.startsWith(prefix)) {
      const ref = splitElements(line).elements[0];
      if (ref) {
        elements.push(ref);
        continue;
      }
    }
    body.push(line);
  }
  return { text: elements.length ? body.join('\n').trimEnd() : value, elements };
}
