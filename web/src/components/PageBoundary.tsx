import type { BoundaryScope } from '../pageGuard';
import React, { Component, type ErrorInfo, type ReactNode } from 'react';

type Props = {
  scope: BoundaryScope;
  resetKey?: string;
  fallback?: ReactNode;
  children: ReactNode;
};

/** 分层隔离渲染错误。只在故障后重置，正常导航保留编辑器和工作台状态。 */
export default class PageBoundary extends Component<Props> {
  state = { failed: false, id: '' };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidMount() {
    if (this.props.scope === 'root') window.pixelPrintGuard?.ready();
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    const id = window.pixelPrintGuard?.report(
      'render',
      this.props.scope,
      error,
      info.componentStack,
    );
    if (id) this.setState({ id });
  }
  componentDidUpdate(previous: Props, previousState: typeof this.state) {
    if (previousState.failed && this.state.failed && previous.resetKey !== this.props.resetKey)
      this.retry();
  }
  retry = () => this.setState({ failed: false, id: '' });
  render() {
    if (!this.state.failed) return this.props.children;
    if (this.props.fallback) return this.props.fallback;
    return (
      <section
        role="alert"
        style={{
          display: 'grid',
          placeContent: 'center',
          textAlign: 'center',
          gap: 14,
          flex: 1,
          width: '100%',
          minHeight: '50vh',
          color: '#16253c',
          background: '#fff',
        }}
      >
        <strong>{this.props.scope === 'root' ? '页面显示异常' : '当前内容显示异常'}</strong>
        <div style={{ display: 'flex', gap: 16, alignItems: 'center', justifyContent: 'center' }}>
          <button
            type="button"
            style={{
              background: '#124fff',
              color: 'white',
              border: 0,
              borderRadius: 8,
              padding: '9px 20px',
              cursor: 'pointer',
            }}
            onClick={this.retry}
          >
            重试
          </button>
          <button type="button" onClick={() => window.location.reload()}>
            重新加载
          </button>
          <a href="/workbench">返回工作台</a>
        </div>
        {this.state.id && <small>故障编号 {this.state.id}</small>}
      </section>
    );
  }
}
