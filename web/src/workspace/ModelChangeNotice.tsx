import React from 'react';
import { Tooltip } from 'antd';
import Icon from '../components/Icon';

/** 用实际执行轮次记录的模型，在对应用户消息前标出切换位置。 */
export default function ModelChangeNotice({ from, to }: { from?: string; to: string }) {
  return (
    <div className="model-change-notice">
      <Icon name="layers" />
      <span>{from ? `模型已从 ${from} 更改为 ${to}。` : `模型已更改为 ${to}。`}</span>
      <Tooltip title="从这条消息开始使用新模型。" trigger={['hover', 'focus', 'click']}>
        <button type="button" aria-label="查看模型切换说明">
          <Icon name="info" />
        </button>
      </Tooltip>
    </div>
  );
}
