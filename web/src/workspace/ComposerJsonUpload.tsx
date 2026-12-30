import { useEffect, useImperativeHandle, useRef, type Ref } from 'react';
import { Button } from 'antd';
import Icon from '../components/Icon';
import { errorMessage } from './api';
import { uploadSessionFile } from './uploadSessionJson';

export type FileUploadHandle = { add: (files: File[]) => void };
type Props = {
  uploadRef?: Ref<FileUploadHandle>;
  sessionId: string;
  disabled: boolean;
  uploading: boolean;
  onUploading: (uploading: boolean) => void;
  onError: (message: string) => void;
  onSaved: (file: Awaited<ReturnType<typeof uploadSessionFile>>) => void;
};

/** 在输入区选择 JSON 或 ZIP；会话切换时停止请求，晚到的结果不会进入其他草稿。 */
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
  useImperativeHandle(props.uploadRef, () => ({ add: upload }));
  async function upload(files: File[]) {
    if (!files.length) return;
    if (active.current || props.disabled) {
      props.onError('请等待当前任务或上传完成后再添加 JSON 或 ZIP');
      return;
    }
    const controller = new AbortController();
    active.current = controller;
    props.onError('');
    props.onUploading(true);
    const errors: string[] = [];
    try {
      for (const file of files) {
        if (controller.signal.aborted) break;
        try {
          const saved = await uploadSessionFile(props.sessionId, file, controller.signal);
          if (!controller.signal.aborted) latest.current.onSaved(saved);
        } catch (error) {
          errors.push(file.name + '：' + errorMessage(error));
        }
      }
    } finally {
      if (!controller.signal.aborted) {
        latest.current.onUploading(false);
        latest.current.onError(errors.join('，'));
      }
      active.current = null;
    }
  }
  return (
    <>
      <input
        type="file"
        multiple
        accept=".json,application/json,.zip,application/zip,application/x-zip-compressed"
        aria-label="选择 JSON 或 ZIP 文件"
        hidden
        ref={picker}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = '';
          void upload(files);
        }}
      />
      <Button
        className="composer-attach"
        icon={<Icon name="file" />}
        type="text"
        size="small"
        title="上传 JSON（含 Lottie）或 ZIP，也可以拖到输入区"
        disabled={props.disabled || props.uploading}
        loading={props.uploading}
        onClick={() => picker.current?.click()}
      >
        JSON / ZIP
      </Button>
    </>
  );
}
