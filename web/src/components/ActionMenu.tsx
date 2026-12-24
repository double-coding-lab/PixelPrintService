import { useId, useRef, useState, type ReactNode } from 'react';
import { Button, Popover } from 'antd';
import Icon from './Icon';

/** 收纳低频操作；保留子组件挂载，让已打开的对话框与异步反馈正常完成。 */
export default function ActionMenu({
  label,
  children,
  compact,
}: {
  label: string;
  compact?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <Popover
      open={open}
      afterOpenChange={(visible) => {
        if (visible && trigger.current === document.activeElement)
          document
            .getElementById(panelId)
            ?.querySelector<HTMLButtonElement>('button:not(:disabled)')
            ?.focus();
      }}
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
          onClick={(event) => {
            if (
              event.currentTarget.contains(event.target as Node) &&
              (event.target as Element).closest('button[data-close-menu]')
            )
              setOpen(false);
          }}
          onKeyDown={(event) => {
            if (!event.currentTarget.contains(event.target as Node)) return;
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              const buttons = Array.from(
                event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'),
              );
              const index = buttons.findIndex((el) => el === event.target);
              if (index < 0) return;
              event.preventDefault();
              buttons[
                (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length
              ].focus();
            }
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
        aria-label={label}
        title={label}
        type={compact ? 'text' : 'default'}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            setOpen(true);
          }
        }}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
      >
        {compact ? (
          <Icon name="more" />
        ) : (
          <>
            {label}
            <Icon name="chevron" />
          </>
        )}
      </Button>
    </Popover>
  );
}
