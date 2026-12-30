import { useState } from 'react';
import { App, Button } from 'antd';
import Icon from '../components/Icon';
import { useConfirm } from '../components/useConfirm';
import { data, errorMessage, id } from './api';
import type { TimelineEntry } from './types';

type RemovedRound = NonNullable<TimelineEntry['data']['removedRound']>;

/** 只提交提问序号，实际移除范围以服务端事务回执为准。 */
export default function DeleteRound({
  entry,
  disabled,
  onDeleted,
}: {
  entry: TimelineEntry;
  disabled: boolean;
  onDeleted: (removed: RemovedRound) => void;
}) {
  const confirm = useConfirm();
  const [busy, setBusy] = useState(false);
  const { message } = App.useApp();
  async function remove() {
    if (
      busy ||
      disabled ||
      !(await confirm({
        title: '删除这轮对话？',
        content:
          '所有成员都将看不到这条提问、本轮补充和对应回复。后续对话不再引用本轮记录。已生成的代码、版本和其他轮次会保留。此操作无法撤销。',
        okText: '删除本轮',
        danger: true,
      }))
    )
      return;
    setBusy(true);
    try {
      const result = await data<{ removedRound: RemovedRound }>(
        `/sessions/${id(entry.sessionId)}/rounds/${entry.seq}`,
        { method: 'DELETE' },
      );
      onDeleted(result.removedRound);
      void message.success('本轮对话已删除，代码已保留');
    } catch (reason) {
      void message.error(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Button
      type="text"
      size="small"
      danger
      loading={busy}
      disabled={disabled || busy}
      icon={<Icon name="trash" />}
      aria-label="删除本轮对话"
      title={disabled ? '请先结束当前任务' : '删除本轮对话'}
      onClick={() => void remove()}
    >
      删除本轮
    </Button>
  );
}
