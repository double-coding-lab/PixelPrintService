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
    /(?:实现|生成|还原|改为|改成|做|更新|重切|刷新)(?:整个页面|整页|全页|全部页面|全部切图)/.test(
      text,
    )
  )
    return false;
  if (
    /(?:只|仅)(?:需(?:要)?)?(?:更新|替换|重切|刷新)|(?:几个|几张|这些|这几处|这几个|部分).{0,60}(?:切图|图层|楼层|louceng|换图)|(?:切图|图片).{0,20}(?:其他|其余).{0,6}(?:不动|不变)/i.test(
      text,
    ) ||
    /只(?:需(?:要)?|要)?(?:实现|生成|还原|做|修改|改|处理|切)|仅(?:需|实现|生成|还原|做|修改|改|处理|切)|局部(?:生成|切图|还原)|only (?:implement|build|render)/i.test(
      text,
    )
  )
    return true;
  return previous;
}
