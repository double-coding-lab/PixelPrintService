import PandaLoading from '../components/PandaLoading';
import React, { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button } from 'antd';
import MarkdownMessage from '../components/MarkdownMessage';
import LazyDetails from './LazyDetails';
import { SessionReadRoot } from './sharing';
import { id } from './api';
import type { TimelineEntry } from './types';
import { createReasoningDetailReader } from './reasoningDetail';

function ReasoningBody({
  entry,
  onLayoutChange,
}: {
  entry: TimelineEntry;
  onLayoutChange?: () => void;
}) {
  const root = useContext(SessionReadRoot) || `/sessions/${id(entry.sessionId)}`;
  const reader = useRef<ReturnType<typeof createReasoningDetailReader> | null>(null);
  const [snapshot, setSnapshot] = useState({
    text: null as string | null,
    loading: true,
    error: '',
  });
  const key = JSON.stringify([root, entry.sessionId, entry.runId, entry.data.streamId]);
  useEffect(() => {
    setSnapshot({ text: null, loading: true, error: '' });
    const active = createReasoningDetailReader(root, setSnapshot);
    reader.current = active;
    active.refresh(entry);
    return () => {
      active.dispose();
      reader.current = null;
    };
  }, [key]);
  useEffect(() => reader.current?.refresh(entry), [entry]);
  useLayoutEffect(() => onLayoutChange?.(), [snapshot.text, snapshot.loading, onLayoutChange]);
  return (
    <>
      {snapshot.loading && (
        <p role="status">
          <PandaLoading /> 正在读取思考详情…
        </p>
      )}
      {snapshot.error && (
        <p role="alert">
          {snapshot.error}{' '}
          <Button size="small" onClick={() => reader.current?.retry()}>
            重试
          </Button>
        </p>
      )}
      {snapshot.text !== null && (
        <MarkdownMessage text={snapshot.text} onLayoutChange={onLayoutChange} />
      )}
    </>
  );
}

/** Lightweight events retain a locator; legacy inline history is rendered lazily as well. */
export default function ReasoningDetails({
  entry,
  text,
  status,
  onLayoutChange,
}: {
  entry?: TimelineEntry;
  text?: string;
  status?: string;
  onLayoutChange?: () => void;
}) {
  const body = text ?? entry?.data.text;
  const detailSeq = entry?.data.detailSeq;
  if (!body && !detailSeq) return null;
  return (
    <LazyDetails
      className="model-reasoning"
      summary={(status ?? entry?.data.status) === 'streaming' ? '思考中' : '思考'}
      onOpenChange={onLayoutChange}
    >
      {() =>
        detailSeq && entry ? (
          <ReasoningBody entry={entry} onLayoutChange={onLayoutChange} />
        ) : (
          <MarkdownMessage text={body ?? ''} onLayoutChange={onLayoutChange} />
        )
      }
    </LazyDetails>
  );
}
