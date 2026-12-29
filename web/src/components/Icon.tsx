import React, { type CSSProperties } from 'react';

const paths = {
  more: 'M5 12h.1M12 12h.1M19 12h.1',
  upload: 'M12 16V3m-5 5 5-5 5 5M4 14v6h16v-6',
  edit: 'm4 16 12-12a2.83 2.83 0 0 1 4 4L8 20l-5 1Z M14 6l4 4',
  sliders: 'M3 6h10m4 0h4M3 12h4m4 0h10M3 18h10m4 0h4M13 4h4v4h-4ZM7 10h4v4H7ZM13 16h4v4h-4Z',
  send: 'M21 3 3 10l7 3 3 8 8-18ZM10 13 21 3',
  image:
    'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM3 17l5-5 4 4 4-5 5 6M15 8a1 1 0 1 0 2 0 1 1 0 1 0-2 0Z',
  pointer: 'M4 3l16 7-7 2 5 6-3 2-4-6-3 6Z',
  team: 'M15 20v-2a5 5 0 0 0-5-5H7a5 5 0 0 0-5 5v2M12 7a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0ZM16 4a3.5 3.5 0 0 1 0 6.5M17 13a5 5 0 0 1 5 5v2',
  home: 'M3 10 12 3l9 7v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1ZM9 21v-8h6v8',
  layers: 'M2 8 12 3l10 5-10 5ZM2 12l10 5 10-5M2 16l10 5 10-5',
  compass: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM16 8l-2 6-6 2 2-6Z',
  history: 'M3 11a9 9 0 1 1 2.6 7M3 4v7h7M12 7v5l3 2',
  settings:
    'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM20 12c0-.5-.05-1-.15-1.5L22 9l-2-3.5-2.4 1A8.2 8.2 0 0 0 15 5l-.4-3h-4.2L10 5a8.2 8.2 0 0 0-2.6 1.5L5 5.5 3 9l2.15 1.5a8 8 0 0 0 0 3L3 15l2 3.5 2.4-1A8.2 8.2 0 0 0 10 19l.4 3h4.2l.4-3a8.2 8.2 0 0 0 2.6-1.5l2.4 1 2-3.5-2.15-1.5c.1-.5.15-1 .15-1.5Z',
  info: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18ZM12 11v6M12 7h.01',
  activity: 'M3 12h4l3-8 4 16 3-8h4',
  chevron: 'm9 5 7 7-7 7',
  search: 'M21 21l-5-5M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0Z',
  file: 'M14 2H5v20h14V7l-5-5Zm0 0v6h5M8 13h8M8 17h5',
  copy: 'M8 8h12v13H8V8ZM16 8V3H3v13h5',
  download: 'M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5',
  external: 'M14 3h7v7m0-7L10 14M10 3H3v18h18v-7',
  plus: 'M12 5v14M5 12h14',
  minus: 'M5 12h14',
  maximize: 'M8 3H3v5m13-5h5v5M3 16v5h5m8 0h5v-5',
  minimize: 'M3 8h5V3m8 0v5h5M8 21v-5H3m18 0h-5v5',
  panels: 'M3 4h18v16H3V4Zm11 0v16',
  folder: 'M3 7V5h6l2 2h10v12H3V7Z',
  trash: 'M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13M10 11v5M14 11v5',
  refresh: 'M20 7v5h-5M4 17v-5h5M6 7a7 7 0 0 1 12-1l2 6M4 12l2 6a7 7 0 0 0 12-1',
  mail: 'M3 5h18v14H3zM3 6l9 7 9-7',
  chat: 'M4 4h16v12H9l-5 4V4Z',
  code: 'm8 7-5 5 5 5m8-10 5 5-5 5M14 4l-4 16',
  arrow: 'M5 12h14m-6-6 6 6-6 6',
  pause: 'M7 5h3v14H7V5Zm7 0h3v14h-3V5Z',
  offline: 'M12 3v9M6.3 5.8a9 9 0 1 0 11.4 0',
  play: 'M9 5.8c0-.8.9-1.2 1.5-.8l8 6c.7.5.7 1.5 0 2l-8 6c-.6.4-1.5 0-1.5-.8V5.8Z',
  spark: 'm12 3 2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5L12 3Z',
  key: 'M14 10a5 5 0 1 0-4 4l8 7 3-3-7-8ZM6 7h.01',
};

/** 本地线性图标，不依赖网络资源，也不覆盖按钮的可访问名称。 */
export default function Icon({ name, style }: { name: keyof typeof paths; style?: CSSProperties }) {
  return (
    <svg
      className="icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={style}
    >
      <path
        d={paths[name]}
        fill={name === 'play' ? 'currentColor' : undefined}
        stroke={name === 'play' ? 'none' : undefined}
      />
    </svg>
  );
}
