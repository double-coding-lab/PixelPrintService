import { useDisplayImage, withDisplayImages } from './displayImage';
import { useState, useEffect, useRef } from 'react';
import { data, id } from './api';
import { designReferenceFiles, imageUrl } from './DesignReferencePanel';
import type { FileList } from './types';

/** 仅在封面可见时读取已有设计稿，离开时取消请求。 */
export function useSessionCover(sessionId: string) {
  const box = useRef<HTMLSpanElement>(null);
  const [cover, setCover] = useState<{ url?: string; webpUrl?: string }>();
  const display = useDisplayImage(cover?.url, cover?.webpUrl, sessionId);
  useEffect(() => {
    setCover(undefined);
    const controller = new AbortController();
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((item) => item.isIntersecting)) return;
      observer.disconnect();
      void data<FileList>('/sessions/' + id(sessionId) + '/files', {
        signal: controller.signal,
      })
        .then((list) => {
          if (!controller.signal.aborted) {
            const file = designReferenceFiles(withDisplayImages(list).files)[0];
            setCover({ url: imageUrl(file?.url), webpUrl: file?.webpUrl });
          }
        })
        .catch(() => {
          /* A session can exist without an exported reference. */
        });
    });
    observer.observe(box.current!);
    return () => {
      observer.disconnect();
      controller.abort();
    };
  }, [sessionId]);
  return { box, src: display.src, onFailure: () => display.onError(() => setCover(undefined)) };
}
