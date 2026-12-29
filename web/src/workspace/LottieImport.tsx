import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Form, Input, Modal, Segmented } from 'antd';
import { data, errorMessage, id, type ApiError } from './api';
import { imageBase64 as fileBase64 } from './attachments';

type Imported = { path: string; imageCount: number; fileRevision: number; archiveUrl: string };
type Props = {
  sessionId: string;
  revision?: number;
  busy: boolean;
  paths: string[];
  onReload: () => void;
  onImported: (result: Imported) => void;
  onDraft?: (instruction: string) => void;
};

/** 文件名与 URL 只用于建议模块名，上传时明确传递用户看到的名字。 */
function suggestedName(source: string, isUrl: boolean) {
  try {
    const file = isUrl
      ? decodeURIComponent(new URL(source).pathname.split('/').pop() || '')
      : source;
    return Array.from(
      file
        .normalize('NFKC')
        .replace(/\.(json|js|zip)$/i, '')
        .replace(/[^\p{L}\p{N}_-]+/gu, '-')
        .replace(/^-+|-+$/g, ''),
    )
      .slice(0, 80)
      .join('');
  } catch {
    return '';
  }
}

/** 在会话源码中导入动画；将使用位置填入草稿后由用户决定何时发送。 */
export default function LottieImport({
  sessionId,
  revision,
  busy,
  paths,
  onReload,
  onImported,
  onDraft,
}: Props) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<'url' | 'file'>('url');
  const [url, setUrl] = useState('');
  const [file, setFile] = useState<File>();
  const [customName, setCustomName] = useState('');
  const [base, setBase] = useState<number>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<Imported>();
  const [target, setTarget] = useState('');
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const suggestion = suggestedName(mode === 'url' ? url.trim() : file?.name || '', mode === 'url');
  const name =
    customName.trim().normalize('NFKC').replace(/\.js$/i, '') || suggestion || 'animation';
  const changed = revision !== undefined && revision !== base;
  const overwrite = paths.includes('lottie/' + name + '.js');

  function start() {
    setBase(revision);
    setFile(undefined);
    setUrl('');
    setCustomName('');
    setError('');
    setResult(undefined);
    setTarget('');
    setOpen(true);
  }

  async function submit() {
    if (active.current || busy || base === undefined || revision !== base) return;
    setError('');
    const controller = new AbortController();
    active.current = controller;
    setSaving(true);
    try {
      let source: { url: string } | { fileName: string; fileBase64: string };
      if (mode === 'file') {
        if (!file || !/\.(js|json|zip)$/i.test(file.name))
          throw new Error('请选择 JSON、JS 或 ZIP 文件。');
        if (!file.size || file.size > 10 * 1024 * 1024)
          throw new Error('请选择大小在 10 MiB 以内的非空文件。');
        source = { fileName: file.name, fileBase64: await fileBase64(file, controller.signal) };
      } else {
        if (!/^https?:\/\//i.test(url.trim()))
          throw new Error('请输入完整的 HTTP 或 HTTPS 动画地址。');
        source = { url: url.trim() };
      }
      if (!/^[\p{L}\p{N}_-]{1,80}$/u.test(name))
        throw new Error('模块名可使用 1 至 80 个字母、数字、下划线或短横线。');
      const saved = await data<Imported>(`/sessions/${id(sessionId)}/lottie-import`, {
        method: 'POST',
        body: JSON.stringify({ ...source, name, expectedRevision: base }),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      setResult(saved);
      onImported(saved);
    } catch (e) {
      if (controller.signal.aborted) return;
      setError(errorMessage(e));
      if ((e as ApiError).status === 409) onReload();
    } finally {
      if (!controller.signal.aborted) setSaving(false);
      active.current = null;
    }
  }

  function compose() {
    if (!result || !target.trim() || !onDraft) return;
    try {
      onDraft(
        `请在「${target.trim()}」接入会话中已导入的 Lottie 动画 ${result.path}，沿用当前平台播放器并验证播放效果。`,
      );
      setOpen(false);
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  return (
    <>
      <Button size="small" disabled={busy || revision === undefined} onClick={start}>
        导入 Lottie
      </Button>
      <Modal
        title={result ? 'Lottie 已导入' : '导入 Lottie'}
        open={open}
        onCancel={() => !saving && setOpen(false)}
        closable={!saving}
        keyboard={!saving}
        maskClosable={!saving}
        destroyOnHidden
        footer={
          result ? (
            <>
              <Button onClick={() => setOpen(false)}>完成</Button>
              {onDraft && (
                <Button type="primary" disabled={!target.trim()} onClick={compose}>
                  填入对话草稿
                </Button>
              )}
            </>
          ) : (
            <>
              <Button disabled={saving} onClick={() => setOpen(false)}>
                取消
              </Button>
              <Button
                type="primary"
                loading={saving}
                disabled={
                  busy || revision === undefined || changed || !(mode === 'url' ? url.trim() : file)
                }
                onClick={() => void submit()}
              >
                {overwrite ? '替换已有模块' : '导入'}
              </Button>
            </>
          )
        }
      >
        {result ? (
          <Form layout="vertical" component="div">
            <p>
              已保存 <code>{result.path}</code>，图片 {result.imageCount} 张。
              <a href={result.archiveUrl} target="_blank" rel="noopener noreferrer">
                打开动画 JSON
              </a>
            </p>
            {onDraft && (
              <Form.Item htmlFor="lottie-target" label="使用位置（可选）">
                <Input
                  id="lottie-target"
                  placeholder="例如：首页顶部横幅"
                  value={target}
                  maxLength={500}
                  onChange={(e) => setTarget(e.target.value)}
                />
              </Form.Item>
            )}
          </Form>
        ) : (
          <Form layout="vertical" disabled={saving} component="div">
            <Form.Item>
              <Segmented
                aria-label="动画来源"
                disabled={saving}
                value={mode}
                options={[
                  { label: '动画地址', value: 'url' },
                  { label: '本地文件', value: 'file' },
                ]}
                onChange={(value) => {
                  setMode(value as 'url' | 'file');
                  setFile(undefined);
                  setError('');
                }}
              />
            </Form.Item>
            {mode === 'url' ? (
              <Form.Item htmlFor="lottie-url" label="动画地址">
                <Input
                  id="lottie-url"
                  value={url}
                  placeholder="https://…"
                  onChange={(e) => setUrl(e.target.value)}
                />
              </Form.Item>
            ) : (
              <Form.Item
                htmlFor="lottie-file"
                label="动画文件"
                extra="支持 JSON、JS、ZIP，最大 10 MiB。引用本地图片时，请将动画和图片按原目录一起打包为 ZIP。"
              >
                <input
                  id="lottie-file"
                  type="file"
                  accept=".json,.js,.zip"
                  disabled={saving}
                  onChange={(e) => {
                    setFile(e.target.files?.[0]);
                    setError('');
                  }}
                />
              </Form.Item>
            )}
            <Form.Item
              htmlFor="lottie-name"
              label="模块名"
              extra={
                name ? (
                  <span>
                    保存至 <code>lottie/{name}.js</code>
                    {overwrite && '（已有同名文件）'}
                  </span>
                ) : undefined
              }
            >
              <Input
                id="lottie-name"
                value={customName}
                placeholder={suggestion || 'animation'}
                onChange={(e) => setCustomName(e.target.value)}
              />
            </Form.Item>
            {changed && (
              <Alert
                type="warning"
                showIcon
                title="会话文件已更新，请核对保存位置后继续。"
                action={
                  <Button
                    size="small"
                    onClick={() => {
                      setBase(revision);
                      setError('');
                    }}
                  >
                    使用最新修订
                  </Button>
                }
              />
            )}
          </Form>
        )}
        {error && <Alert role="alert" type="error" showIcon title={error} />}
      </Modal>
    </>
  );
}
