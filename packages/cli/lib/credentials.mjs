import { readSecret } from './secrets.mjs';

/** 只输出本人凭据的固定元数据，远程响应不能携带任意额外字段。 */
function statusSummary(value) {
  return {
    configured: value?.configured === true,
    ...(typeof value?.credentialId === 'string' ? { credentialId: value.credentialId } : {}),
    ...(typeof value?.baseUrl === 'string' ? { baseUrl: value.baseUrl } : {}),
    ...(typeof value?.modelName === 'string' ? { modelName: value.modelName } : {}),
  };
}

/** 凭据只提交到当前已登录平台；不保存到CLI配置、输出或命令参数。 */
export async function configureCredentials(args, flags, context) {
  const { client, emit, signal } = context;
  if (args.length !== 1 || !['status', 'model', 'figma'].includes(args[0]))
    throw new Error('credentials 支持 status、model、figma');
  const kind = args[0];
  if (kind === 'status') {
    const [model, figma] = await Promise.all([
      client.data('/api/d2c/credentials/model/status'),
      client.data('/api/d2c/credentials/figma/status'),
    ]);
    emit('credentials', { model: statusSummary(model), figma: statusSummary(figma) });
    return 0;
  }
  let connection = {};
  if (kind === 'model') {
    let url;
    try {
      url = new URL(flags['base-url']);
    } catch {
      throw new Error('模型配置需要 --base-url 和 --model');
    }
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      /[\u0000-\u0020\u007f]/u.test(flags['base-url']) ||
      !flags.model?.trim() ||
      flags.model.trim().length > 200 ||
      /[\u0000-\u001f\u007f]/u.test(flags.model) ||
      flags['base-url'].length > 2048
    )
      throw new Error('模型地址须为无账号、查询参数及片段的HTTP(S)地址，同时指定 --model');
    connection = { baseUrl: flags['base-url'], modelName: flags.model.trim() };
  } else if (flags['base-url'] || flags.model) {
    throw new Error('Figma凭据不接受模型地址或名称');
  }
  const token = await (context.readSecret || readSecret)({
    stdin: flags['token-stdin'] === true,
    signal,
    label: kind === 'model' ? '模型 API Key' : 'Figma Token',
  });
  if (
    typeof token !== 'string' ||
    !token.trim() ||
    Buffer.byteLength(token) > 8192 ||
    /[\u0000-\u001f\u007f]/u.test(token)
  )
    throw new Error('密钥必须为1～8192字节的单行文本');
  client.secrets.add(token);
  client.secrets.add(token.trim());
  const saved = await client.data(`/api/d2c/credentials/${kind}`, { token, ...connection });
  emit('credentials', {
    kind,
    ...statusSummary(saved),
    message: '已保存当前账号的凭据；密钥未写入本机配置',
  });
  return 0;
}
