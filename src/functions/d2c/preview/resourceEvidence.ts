/** 资源失败仅说明本轮截图不能作证，不推断切图文件丢失，也不回显资源地址。 */
export function resourceIssue(report: { errors?: { code?: string }[]; missingAssets?: string[] }) {
  const codes = report.errors?.map((error) => error.code ?? '') ?? [];
  if (codes.some((code) => ['CDN_ASSET_NOT_FOUND', 'FONT_ASSET_NOT_FOUND'].includes(code)))
    return '图片或字体地址返回 404/410，请核对引用和资源是否存在。';
  if (codes.includes('CDN_ASSET_MIME_INVALID') || codes.includes('FONT_ASSET_INVALID_FORMAT'))
    return '图片或字体响应格式无效，请核对资源内容。';
  if (codes.some((code) => /^(CDN_|FONT_ASSET_).*LIMIT$/.test(code)))
    return '截图资源超过采集限额，请检查资源大小和数量。';
  if (
    codes.some((code) =>
      [
        'CDN_PREFETCH_TIMEOUT',
        'CDN_ASSET_UNAVAILABLE',
        'FONT_ASSET_NETWORK_ERROR',
        'FONT_ASSET_TIMEOUT',
        'FONT_ASSET_UNAVAILABLE',
      ].includes(code),
    )
  )
    return '截图预取资源时网络或上游服务暂不可用，请在服务恢复后复验。';
  if (codes.includes('NETWORK_BLOCKED')) return '截图环境阻止了外部请求，请核对资源来源。';
  if (codes.some((code) => code === 'ASSET_NOT_READY' || code === 'FONT_ASSET_NOT_READY'))
    return '截图时图片或字体仍未就绪。';
  if (codes.some((code) => /^(CDN_|FONT_ASSET_)/.test(code)))
    return '截图资源加载失败，原因待核实。';
  if (report.missingAssets?.length) return '预览中有资源未加载，请核对页面引用与资源可用性。';
}
