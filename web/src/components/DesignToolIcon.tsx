import React from 'react';
/** 外仓的设计稿和凭据入口使用 Figma 标识。 */
export default function DesignToolIcon({ size = 22 }: { kind: 'figma'; size?: number }) {
  return (
    <svg
      className="figma-logo"
      width={size}
      height={size}
      viewBox="-5 0 30 30"
      fill="none"
      aria-hidden="true"
    >
      <path fill="#F24E1E" d="M10 0H5a5 5 0 0 0 0 10h5Z" />
      <path fill="#FF7262" d="M10 0h5a5 5 0 1 1 0 10h-5Z" />
      <path fill="#A259FF" d="M10 10H5a5 5 0 0 0 0 10h5Z" />
      <circle fill="#1ABCFE" cx="15" cy="15" r="5" />
      <path fill="#0ACF83" d="M10 20H5a5 5 0 1 0 5 5Z" />
    </svg>
  );
}
