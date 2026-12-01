/** 显式标准输入有界读取；TTY默认关闭回显，不把密钥放进argv。 */
export async function readSecret({
  stdin = false,
  label = 'Token',
  signal,
  input = process.stdin,
  output = process.stderr,
} = {}) {
  signal?.throwIfAborted();
  if (stdin) {
    const chunks = [];
    let size = 0;
    const abort = () => input.destroy(new Error('密钥输入已取消'));
    signal?.addEventListener('abort', abort, { once: true });
    try {
      for await (const chunk of input) {
        size += Buffer.byteLength(chunk);
        if (size > 8194) throw new Error('密钥输入超过8192字节');
        chunks.push(Buffer.from(chunk));
      }
      return Buffer.concat(chunks)
        .toString('utf8')
        .replace(/\r?\n$/, '');
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  }
  if (!input.isTTY || typeof input.setRawMode !== 'function')
    throw new Error('当前终端不支持隐藏输入，请使用 --token-stdin 从标准输入提供密钥');
  output.write(`${label}（隐藏输入）：`);
  const wasRaw = input.isRaw;
  return new Promise((resolve, reject) => {
    let value = '';
    const finish = (error) => {
      input.off('data', onData);
      input.off('end', onEnd);
      input.off('error', onError);
      signal?.removeEventListener('abort', onAbort);
      input.setRawMode(wasRaw);
      input.pause();
      output.write('\n');
      error ? reject(error) : resolve(value);
    };
    const onAbort = () => finish(Object.assign(new Error('密钥输入已取消'), { exitCode: 130 }));
    const onEnd = () => finish(new Error('密钥输入未完成'));
    const onError = () => finish(new Error('密钥输入失败'));
    const onData = (chunk) => {
      for (const char of chunk.toString('utf8')) {
        if (char === '\x03') return onAbort();
        if (char === '\r' || char === '\n') return finish();
        if (char === '\x7f' || char === '\b') value = [...value].slice(0, -1).join('');
        else if (/[\u0000-\u001f\u007f]/u.test(char))
          return finish(new Error('密钥不能包含控制字符'));
        else value += char;
        if (Buffer.byteLength(value) > 8192) return finish(new Error('密钥输入超过8192字节'));
      }
    };
    input.setRawMode(true);
    input.resume();
    input.on('data', onData);
    input.once('end', onEnd);
    input.once('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
