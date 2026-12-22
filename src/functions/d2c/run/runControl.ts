/** 串行检查运行控制信号。读失败保留原心跳及租约保护，结束后丢弃迟到的结果。 */
export function watchControl(
  check: () => Promise<boolean>,
  interrupt: () => Promise<void> | void,
  interval = 1000,
) {
  let closed = false;
  let timer: ReturnType<typeof setTimeout>;
  async function poll() {
    try {
      if ((await check()) && !closed) {
        await interrupt();
        return;
      }
    } catch {
      // 暂时读失败或结算失败时重试，不能把连接异常解释为用户停止。
    }
    if (!closed) timer = setTimeout(poll, interval);
  }
  timer = setTimeout(poll, interval);
  return () => {
    closed = true;
    clearTimeout(timer);
  };
}

/** 只针对明确限定范围的需求收紧默认切图，后续明确改为全页时可解除。 */
export function localScope(text: string, previous = false) {
  if (
    /只(?:需(?:要)?|要)?(?:实现|生成|还原|做|修改|改|处理|切)|仅(?:需|实现|生成|还原|做|修改|改|处理|切)|局部(?:生成|切图|还原)|only (?:implement|build|render)/i.test(
      text,
    )
  )
    return true;
  if (/(?:实现|生成|还原|改为|改成|做)(?:整个页面|整页|全页|全部页面)/.test(text)) return false;
  return previous;
}
