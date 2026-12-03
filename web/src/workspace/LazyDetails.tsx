import React, { useState, type ComponentProps, type ReactNode } from 'react';

type Props = Omit<ComponentProps<'details'>, 'children' | 'open' | 'onToggle'> & {
  summary: ReactNode;
  children: () => ReactNode;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
};

/** Closed details keep only their summary; expensive renderers and readers exist only while open. */
export default function LazyDetails({
  summary,
  children,
  defaultOpen = false,
  onOpenChange,
  ...props
}: Props) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <details
      {...props}
      open={open}
      onToggle={(event) => {
        if (event.target !== event.currentTarget) return;
        setOpen(event.currentTarget.open);
        onOpenChange?.(event.currentTarget.open);
      }}
    >
      <summary>{summary}</summary>
      {open && children()}
    </details>
  );
}
