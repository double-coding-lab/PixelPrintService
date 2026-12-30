export type SceneGroup = {
  key: string;
  label: string;
  options: { value: string; label: string }[];
};

export type PreviewScenesData = { scope: string; groups: SceneGroup[]; actions: string[] };

/** 预览参数经 URL 传递，也可能存为本地场景，禁止使用认证字段。 */
export function allowedSceneKey(key: string) {
  return (
    !!key.trim() &&
    key.length <= 80 &&
    !/[\x00-\x1f\x7f]|token|password|passwd|secret|authorization|cookie|ticket|sessionid|api[_-]?key|^(__proto__|prototype|constructor)$/i.test(
      key,
    )
  );
}

/** 只提交查询串，保留同名参数、空值和编码后的特殊字符。 */
export function sceneQuery(input: string) {
  const text = input.trim().replace(/^\?/, '');
  if (text.length > 2048 || /[#\r\n]|^[a-z]+:\/\//i.test(text))
    throw new Error('请输入单行 URL 参数，例如 status=claimed&user=new');
  try {
    decodeURIComponent(text);
  } catch {
    throw new Error('请检查参数中的百分号编码');
  }
  const params = new URLSearchParams(text);
  params.forEach((_, key) => {
    if (!allowedSceneKey(key)) throw new Error('请检查参数名，不能包含凭据或登录信息');
  });
  const query = params.toString();
  if (query.length > 2048) throw new Error('编码后的参数不能超过 2048 个字符');
  return query;
}
