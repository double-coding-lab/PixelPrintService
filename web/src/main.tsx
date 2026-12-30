import { PandaErrorIcon } from './components/PandaErrorState';
import './components/pandaError.css';
import PandaLoading from './components/PandaLoading';
import './workspace/ruleCenter.css';
import Icon from './components/Icon';
import SessionSearch from './workspace/SessionSearch';
import './components/actionMenu.css';
import './workspace/sessionResources.css';
import { createAppHistory, readAppRoute, type AppRoute } from './workspace/appRoutes';
import RuleCenter from './workspace/RuleCenter';
import CommunityPanel from './workspace/CommunityPanel';
import './components/fileTypeIcon.css';
import './workspace/editorSearch.css';
import './workspace/editableFileTree.css';
import PageBoundary from './components/PageBoundary';
import { StrictMode, useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { App as AntApp, ConfigProvider } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { useConfirm } from './components/useConfirm';
import WorkspaceSwitcher, { useSelectedWorkspace } from './workspace/WorkspaceSwitcher';
import ActiveSessions from './workspace/ActiveSessions';
import RecentSessions from './workspace/RecentSessions';
import WorkspacePanel from './workspace/WorkspacePanel';
import { SessionMigrationNavigation } from './workspace/SessionMigration';

import { data, id } from './workspace/api';
import type { Session } from './workspace/types';
import Workbench from './workspace/Workbench';
import CredentialSettings from './workspace/CredentialSettings';
import ModelCredentialSettings from './workspace/ModelCredentialSettings';
import AccountMenu from './workspace/AccountMenu';
import TeamSettings, { TeamProvider } from './workspace/TeamSettings';

import { HeaderPanelsProvider } from './components/HeaderPanels';
import { nonBlockingMessages } from './components/uiFeedback';
import WorksPanel from './workspace/WorksPanel';
import './workspace/works.css';
import './styles.css';
import './workspace/navigation.css';
import './workspace/diagnostics.css';
import './workspace/versions.css';
import './workspace/designReference.css';
import './workspace/messageQueue.css';
import './workspace/conversationRound.css';
import './workspace/previewPanel.css';
import './workspace/failureNotice.css';
import './workspace/phonePreview.css';
import './workspace/previewScenes.css';
import './workspace/previewInspector.css';
import './workspace/subagents.css';
import './workspace/team.css';
import './workspace/appNavigation.css';
import './workspace/detail.css';
import './theme.css';

/** 工作台统一组织导航、会话和凭据入口；业务操作继续使用同源接口。 */
function App() {
  const confirm = useConfirm();
  const leavingPage = useRef(false);
  const [initialRoute] = useState(() => readAppRoute(new URL(window.location.href)));
  const [selection, setSelection] = useState({
    workspaceId: initialRoute.workspaceId ?? '',
    sessionId: initialRoute.sessionId ?? '',
  });
  function workSelection(route: AppRoute) {
    return {
      query: route.query ?? '',
      active: route.view !== 'workbench',
      view: route.view === 'workbench' ? 'works' : route.view,
      versionId: route.versionId ?? '',
      resourceId: route.resourceId ?? '',
    };
  }
  const [works, setWorks] = useState(() => workSelection(initialRoute));
  const selectedWorkspace = useSelectedWorkspace(works.active ? '' : selection.workspaceId);
  const [createIn, setCreateIn] = useState('');
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [relocatedSession, setRelocatedSession] = useState<{
    session: Session;
    fromWorkspaceId: string;
  } | null>(null);
  const [plazaScope, setPlazaScope] = useState<'all' | 'mine'>('all');
  useEffect(() => {
    /** 浏览器刷新或关闭时保护未保存源码，任务生命周期与此提醒无关。 */
    function beforeUnload(event: BeforeUnloadEvent) {
      if (!leavingPage.current && (dirty || busy)) {
        event.preventDefault();
        event.returnValue = '';
      }
    }
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, [dirty, busy]);

  const navigation = useRef<ReturnType<typeof createAppHistory> | null>(null);
  const guard = useRef({ dirty, busy, confirm });
  guard.current = { dirty, busy, confirm };
  /** 写入结束后同步释放导航锁，避免同一批更新中的创建跳转仍读到旧 busy。 */
  const changeBusy = useCallback((value: boolean) => {
    guard.current.busy = value;
    setBusy(value);
  }, []);
  /** 迁移与普通导航复用同一保护，写请求之前询问，失败仍保留脏状态。 */
  async function prepareSessionMigration() {
    const current = guard.current;
    if (current.busy) return false;
    if (
      current.dirty &&
      !(await current.confirm({
        title: '放弃未保存的修改？',
        content: '离开当前页面后，尚未应用或保存为作品的修改将丢失。',
        okText: '放弃并进入',
        danger: true,
      }))
    )
      return false;
    return !guard.current.busy;
  }
  async function openHome(event: React.MouseEvent<HTMLAnchorElement>) {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    const current = guard.current;
    if (current.busy) return;
    if (
      current.dirty &&
      !(await current.confirm({
        title: '返回首页？',
        content: '尚未保存的编辑会丢失，请先保存。',
        okText: '放弃修改并返回',
        danger: true,
      }))
    )
      return;
    leavingPage.current = true;
    window.location.assign('/');
  }
  useEffect(() => {
    const history = createAppHistory(window, {
      isBlocked: () => guard.current.dirty || guard.current.busy,
      canLeave: async () => {
        const current = guard.current;
        if (current.busy) return false;
        return (
          !current.dirty ||
          current.confirm({
            title: '放弃未保存的修改？',
            content: '离开当前页面后，尚未应用或保存为作品的修改将丢失。',
            okText: '放弃并进入',
            danger: true,
          })
        );
      },
      onRoute: (route) => {
        if (route.view === 'workbench')
          setSelection({ workspaceId: route.workspaceId ?? '', sessionId: route.sessionId ?? '' });
        if (route.view !== 'workbench' || !route.workspaceId || route.sessionId) setCreateIn('');
        setWorks(workSelection(route));
        setDirty(false);
      },
    });
    navigation.current = history;
    return () => {
      history.dispose();
      navigation.current = null;
    };
  }, []);

  useEffect(() => {
    if (works.active || !selection.sessionId) return;
    const controller = new AbortController();
    /** 即使原工作区已失权，仍按会话自身的授权读取结果修正旧深链。 */
    void data<Session>(`/sessions/${id(selection.sessionId)}`, { signal: controller.signal }).then(
      (session) => {
        if (controller.signal.aborted || session.workspaceId === selection.workspaceId) return;
        setRelocatedSession({ session, fromWorkspaceId: selection.workspaceId });
      },
      () => {},
    );
    return () => controller.abort();
  }, [selection.workspaceId, selection.sessionId, works.active]);

  useEffect(() => {
    if (!relocatedSession || busy) return;
    setRelocatedSession(null);
    const { session, fromWorkspaceId } = relocatedSession;
    if (
      works.active ||
      selection.sessionId !== session.sessionId ||
      selection.workspaceId !== fromWorkspaceId
    )
      return;
    void navigation.current?.navigate(
      { view: 'workbench', workspaceId: session.workspaceId, sessionId: session.sessionId },
      true,
    );
  }, [relocatedSession, busy, selection.workspaceId, selection.sessionId, works.active]);

  async function select(workspaceId: string, sessionId = '', replace = false) {
    return (
      (await navigation.current?.navigate(
        { view: 'workbench', workspaceId, sessionId },
        replace,
      )) ?? false
    );
  }

  /** 删除确认已包含草稿提醒，直接替换失效定位。 */
  function navigate(workspaceId: string, sessionId = '') {
    void navigation.current?.navigate({ view: 'workbench', workspaceId, sessionId }, true, true);
  }

  async function openWorks(versionId = '', view = 'works', resourceId = '') {
    if (view !== 'works' && view !== 'plaza' && view !== 'my-works') return;
    await navigation.current?.navigate({ view, versionId, resourceId });
  }

  return (
    <Workbench
      page={
        works.active
          ? works.view === 'rules'
            ? 'rules'
            : works.view === 'works'
              ? 'works'
              : 'plaza'
          : selection.workspaceId
            ? 'detail'
            : 'home'
      }
      busy={busy}
      onBusy={changeBusy}
      onHome={openHome}
      onSelect={select}
      onCreate={(workspaceId) => {
        setCreateIn(workspaceId);
        void select(workspaceId);
      }}
      onWorks={() => void openWorks()}
      onRules={() => void navigation.current?.navigate({ view: 'rules' })}
      onPlaza={() => void openWorks('', 'plaza')}
    >
      {(backLabel) => (
        <div className={works.active ? 'app-shell wb-library' : 'app-shell wb-detail'}>
          <header className="app-header">
            <div className="header-leading">
              {!works.active && (
                <button
                  type="button"
                  className="brand wb-back-to-sessions"
                  title={backLabel}
                  aria-label={backLabel}
                  disabled={busy}
                  onClick={() => void select('')}
                >
                  <Icon name="arrow" />
                  <img
                    className="brand-logo"
                    src="/assets/pixelprint-logo.png"
                    alt="PixelPrint"
                    width="120"
                    height="30"
                  />
                </button>
              )}
              {!works.active && (
                <button
                  type="button"
                  className="icon-button wb-menu-toggle"
                  aria-label="打开工作台菜单"
                  title="工作台菜单"
                  popoverTarget="workbench-navigation"
                >
                  <Icon name="panels" />
                </button>
              )}
              {!works.active && (
                <WorkspaceSwitcher
                  selected={selection.workspaceId}
                  selectedWorkspace={selectedWorkspace}
                  onSelect={(workspaceId) => select(workspaceId)}
                  blocked={busy}
                  onBusy={changeBusy}
                  onDeleted={(workspaceId) => {
                    if (selection.workspaceId === workspaceId) navigate('');
                  }}
                />
              )}
            </div>
            <div className="header-actions">
              <SessionSearch
                blocked={busy}
                currentSessionId={!works.active ? selection.sessionId : ''}
                onSelect={select}
              />
              <RecentSessions
                blocked={busy}
                currentSessionId={!works.active ? selection.sessionId : ''}
                onSelect={select}
              />
              <ActiveSessions
                blocked={busy}
                currentSessionId={!works.active ? selection.sessionId : ''}
                onSelect={select}
              />
              {!works.active && (
                <>
                  <CredentialSettings />
                  <ModelCredentialSettings />
                  <TeamSettings
                    workspaceTeamId={selectedWorkspace?.teamId}
                    loadingWorkspace={selectedWorkspace === undefined}
                  />
                </>
              )}
              <AccountMenu />
            </div>
          </header>
          <div className="app-layout">
            <PageBoundary scope="workspace" resetKey={JSON.stringify([works, selection])}>
              {works.active ? (
                works.view === 'rules' ? (
                  <RuleCenter
                    query={works.query}
                    navigate={(query, replace) =>
                      void navigation.current?.navigate({ view: 'rules', query }, replace)
                    }
                  />
                ) : works.view === 'plaza' || works.view === 'my-works' ? (
                  <div className="plaza-layout">
                    <CommunityPanel
                      key={works.view}
                      kind={works.view}
                      plazaScope={plazaScope}
                      onScopeChange={setPlazaScope}
                      onKindChange={(kind) => void openWorks('', kind)}
                      navigationDisabled={busy}
                      resourceId={works.resourceId}
                      onDirty={setDirty}
                      onBusy={changeBusy}
                      onSelect={(value) => void openWorks('', works.view, value)}
                      onOpenSession={(workspaceId, sessionId) =>
                        void select(workspaceId, sessionId)
                      }
                      onDeleted={
                        works.view === 'my-works'
                          ? () =>
                              void navigation.current?.navigate({ view: 'my-works' }, true, true)
                          : undefined
                      }
                    />
                  </div>
                ) : (
                  <div className="library-layout">
                    <WorksPanel
                      versionId={works.versionId}
                      onSelect={(value) => void openWorks(value)}
                      onOpenSession={(workspaceId, sessionId) =>
                        void select(workspaceId, sessionId)
                      }
                    />
                  </div>
                )
              ) : (
                <SessionMigrationNavigation.Provider
                  value={{
                    prepare: prepareSessionMigration,
                    follow: (session) =>
                      setRelocatedSession({ session, fromWorkspaceId: selection.workspaceId }),
                    complete: (session) => {
                      void navigation.current?.navigate(
                        {
                          view: 'workbench',
                          workspaceId: session.workspaceId,
                          sessionId: session.sessionId,
                        },
                        true,
                        true,
                      );
                    },
                  }}
                >
                  <WorkspacePanel
                    key={selection.workspaceId}
                    initialCreate={createIn === selection.workspaceId}
                    workspaceId={selection.workspaceId}
                    sessionId={selection.sessionId}
                    onSelect={(sessionId, replace) =>
                      select(selection.workspaceId, sessionId, replace)
                    }
                    onOpenSession={select}
                    onBack={() => void select('')}
                    onDirty={setDirty}
                    onBusy={changeBusy}
                    blocked={busy}
                    onDeleted={(sessionId) => {
                      if (selection.sessionId === sessionId) navigate(selection.workspaceId);
                    }}
                  />
                </SessionMigrationNavigation.Provider>
              )}
            </PageBoundary>
          </div>
        </div>
      )}
    </Workbench>
  );
}

createRoot(document.getElementById('root')!, {
  onRecoverableError(error, info) {
    window.pixelPrintGuard?.report('recoverable', 'root', error, info.componentStack);
  },
}).render(
  <StrictMode>
    <PageBoundary scope="root">
      <ConfigProvider
        locale={zhCN}
        button={{ autoInsertSpace: false, loadingIcon: <PandaLoading size={24} /> }}
        select={{ loadingIcon: <PandaLoading size={20} /> }}
        alert={{ errorIcon: <PandaErrorIcon /> }}
        spin={{ indicator: <PandaLoading /> }}
        theme={{
          components: {
            Button: {
              primaryShadow: 'none',
              defaultShadow: 'none',
              dangerShadow: 'none',
              fontWeight: 500,
            },
            Modal: { titleFontSize: 18, headerBg: '#fff' },
            Segmented: { trackBg: '#f1f4fa', itemSelectedColor: '#124fff', itemSelectedBg: '#fff' },
            Select: { optionSelectedBg: '#e9f0ff', optionActiveBg: '#f4f7ff' },
            Menu: { itemSelectedBg: '#e7efff', itemHoverBg: '#f3f6fd' },
            Tabs: { horizontalItemGutter: 24, titleFontSize: 14 },
            Tooltip: { borderRadius: 8 },
            Table: { headerBg: '#f6f8fc', rowHoverBg: '#f2f6ff' },
            Tree: {
              directoryNodeSelectedBg: '#edf2fc',
              directoryNodeSelectedColor: '#365b9d',
              nodeSelectedBg: '#edf2fc',
            },
          },
          token: {
            colorPrimary: '#124fff',
            colorInfo: '#124fff',
            colorLink: '#164ee8',
            colorTextSecondary: '#56647c',
            colorTextTertiary: '#67738b',
            colorBorderSecondary: '#e6eaf2',
            colorBgMask: 'rgba(16, 28, 56, .34)',
            borderRadiusLG: 12,
            borderRadiusSM: 7,
            boxShadowSecondary: '0 12px 44px #162b581a, 0 2px 8px #162b580a',
            colorText: '#141d31',
            borderRadius: 8,
            colorBorder: '#d6ddec',
            colorBgLayout: '#f6f8fc',
            controlHeight: 32,
            fontSize: 13,
            fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
          },
        }}
      >
        <AntApp message={nonBlockingMessages}>
          <HeaderPanelsProvider>
            <TeamProvider>
              <App />
            </TeamProvider>
          </HeaderPanelsProvider>
        </AntApp>
      </ConfigProvider>
    </PageBoundary>
  </StrictMode>,
);
import './workspace/editWorkspace.css';
