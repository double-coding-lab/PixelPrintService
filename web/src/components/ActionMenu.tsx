import { useId, useRef, useState, type ReactNode } from 'react';
import { Button, Popover } from 'antd';
import Icon from './Icon';

/** 收纳低频操作；保留子组件挂载，让已打开的对话框与异步反馈正常完成。 */
export default function ActionMenu({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      trigger="click"
      placement="bottomRight"
      arrow={false}
      zIndex={900}
      destroyOnHidden={false}
      content={
        <section
          id={panelId}
          className="action-menu-actions"
          aria-label={label}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.stopPropagation();
              setOpen(false);
              trigger.current?.focus();
            }
          }}
        >
          {children}
        </section>
      }
    >
      <Button
        ref={trigger}
        size="small"
        className="action-menu-trigger"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
      >
        {label}
        <Icon name="chevron" />
      </Button>
    </Popover>
  );
}
