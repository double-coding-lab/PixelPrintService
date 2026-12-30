/// <reference types="vite/client" />

declare module 'pixelprint:entry-params' {
  export function bindPage(render: (revision: number) => void): void;
  export const pageProps: Record<string, unknown>;
}

declare module '@preview-entry' {
  import type { ComponentType } from 'react';
  const Page: ComponentType;
  export default Page;
}
