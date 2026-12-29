import { useEffect, useRef } from 'react';
import { Button } from 'antd';
import Icon from '../components/Icon';
import { errorMessage } from './api';
import { uploadSessionJson } from './uploadSessionJson';

type Props = {
  sessionId: string;
  disabled: boolean;
  uploading: boolean;
  onUploading: (uploading: boolean) => void;
  onError: (message: string) => void;
  onSaved: (file: Awaited<ReturnType<typeof uploadSessionJson>>) => void;
};

/** 在输入区选择本地 JSON；会话切换时停止请求，晚到的结果不会进入其他草稿。 */
export default function ComposerJsonUpload(props: Props) {
  const picker = useRef<HTMLInputElement>(null);
  const active = useRef<AbortController | null>(null);
  const latest = useRef(props);
  latest.current = props;
  useEffect(
    () => () => {
      active.current?.abort();
      if (active.current) latest.current.onUploading(false);
    },
    [],
  );
  async function upload(file: File) {
    if (active.current || props.disabled) return;
    const controller = new AbortController();
    active.current = controller;
    props.onError('');
    props.onUploading(true);
    try {
      const saved = await uploadSessionJson(props.sessionId, file, controller.signal);
      if (!controller.signal.aborted) latest.current.onSaved(saved);
    } catch (error) {
      if (!controller.signal.aborted) latest.current.onError(errorMessage(error));
    } finally {
      if (!controller.signal.aborted) latest.current.onUploading(false);
      active.current = null;
    }
  }
  return (
    <>
      <input
        type="file"
        accept=".json,application/json"
        aria-label="选择本地 Lottie JSON 文件"
        hidden
        ref={picker}
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (file) void upload(file);
        }}
      />
      <Button
        className="composer-attach"
        icon={<Icon name="file" />}
        type="text"
        size="small"
        title="选择本地 Lottie JSON 文件，将路径加入草稿"
        disabled={props.disabled}
        loading={props.uploading}
        onClick={() => picker.current?.click()}
      >
        Lottie
      </Button>
    </>
  );
}
