import { useEffect, useState } from 'react';
import { loadFailure, page, type LoadFailure } from './api';

/** 分页请求按页面及刷新序号取消，切换时清空旧结果，避免显示错误归属的数据。 */
export function useList<T>(path: string | null) {
  const [number, setNumber] = useState(1);
  const [refresh, setRefresh] = useState(0);
  const [state, setState] = useState<{
    rows: T[];
    total: number;
    loading: boolean;
    failure?: LoadFailure;
  }>({ rows: [], total: 0, loading: true });
  useEffect(() => {
    if (path === null) return;
    const controller = new AbortController();
    setState({ rows: [], total: 0, loading: true });
    page<T>(`${path}?page=${number}&pageSize=20`, controller.signal).then(
      (result) => {
        if (!controller.signal.aborted) setState({ ...result, loading: false });
      },
      (error) => {
        if (!controller.signal.aborted)
          setState({ rows: [], total: 0, loading: false, failure: loadFailure(error) });
      },
    );
    return () => controller.abort();
  }, [path, number, refresh]);
  return {
    ...state,
    error: state.failure?.message ?? '',
    errorStatus: state.failure?.status,
    number,
    setNumber,
    reload: () => setRefresh((value) => value + 1),
    first: () => {
      setNumber(1);
      setRefresh((value) => value + 1);
    },
  };
}
