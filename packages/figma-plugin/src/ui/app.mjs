import { PlatformClient, delay, followProgress } from '../core/client.mjs';
import { designSource, sessionLink, stateLabel } from '../core/source.mjs';
import { cleanSettings } from '../core/settings.mjs';
export async function mount(host) {
  const $ = (id) => document.getElementById(id);
  const client = new PlatformClient(__PLUGIN_CONFIG__);
  let selected,
    lastSession,
    operation,
    tracking,
    busy = false,
    authorized = false;
  const pages = { teams: 0, workspaces: 0 };
  const teamId = () => $('team').value || null;
  const notice = (message) => {
    $('notice').textContent = message;
  };
  const controller = () => {
    operation?.abort();
    operation = new AbortController();
    return operation;
  };
  const preferences = () =>
    host.save(
      cleanSettings({
        platformOrigin: client.origin,
        link: $('link').value,
        target: $('target').value,
        lastSession,
        pending: client.pending,
      }),
    );
  const update = () => {
    if (!client.loggedIn) {
      if (!busy) $('account').textContent = '尚未登录';
      $('credentials-status').textContent = '';
      $('model').replaceChildren();
      resetDestinations();
      authorized = false;
    }
    $('destination').hidden = !client.loggedIn;
    for (const element of $('destination').querySelectorAll('select, button, input'))
      element.disabled = busy || !client.loggedIn;
    $('generate').disabled =
      busy ||
      !client.loggedIn ||
      !authorized ||
      !$('model').value ||
      $('workspace').selectedIndex < 0 ||
      Boolean(teamId() && !$('workspace').value);
    $('fresh').disabled = $('generate').disabled;
    $('model').disabled = busy || !client.loggedIn || !$('model').options.length;
    $('login').disabled = busy || client.loggedIn;
    $('logout').hidden = !client.loggedIn && !busy;
    $('logout').disabled = false;
    $('check').disabled = busy || !client.loggedIn;
    for (const id of ['link', 'target', 'requirement', 'confirm', 'refresh', 'reconnect'])
      $(id).disabled = busy;
  };
  function openLink(element, url) {
    element.href = url;
    element.onclick = (event) => {
      event.preventDefault();
      host.open(url).catch(() => notice('无法打开浏览器，请复制链接后手动打开'));
    };
  }
  async function selection(value) {
    const previousKey = selected?.fileKey;
    selected = value || (await host.selection());
    $('selection').textContent =
      selected?.ids?.length === 1
        ? `${selected.name || '选中节点'} · ${selected.ids[0]}`
        : '请选择一个页面画板或节点';
    const automatic = Boolean(selected?.fileKey);
    $('link').readOnly = automatic;
    if (automatic || previousKey) $('link').value = '';
    if (automatic && selected.ids?.length === 1 && /^\d+:\d+$/.test(selected.ids[0])) {
      $('link').value = designSource(
        `https://www.figma.com/design/${encodeURIComponent(selected.fileKey)}`,
        selected,
      ).url;
    }
    $('confirm-row').hidden = automatic;
    $('confirm').checked = false;
  }
  async function credentials(signal) {
    authorized = false;
    const result = await client.credentialStatus(signal, teamId());
    signal.throwIfAborted();
    const select = $('model');
    const previous = select.value;
    select.replaceChildren(
      ...result.options.map(
        ({ id, source, modelName }) =>
          new Option((source === 'personal' ? '个人 · ' : '平台 · ') + modelName, id),
      ),
    );
    if (previous && !result.options.some((item) => item.id === previous)) {
      select.prepend(new Option('原模型已失效，请重新选择', ''));
      select.value = '';
    } else if (previous) select.value = previous;
    authorized = result.model && result.figma;
    $('credentials-status').textContent =
      `可用模型 ${result.options.length} 个 · Figma：${result.figma ? '已配置' : '未配置'}`;
  }
  function resetWorkspaces() {
    pages.workspaces = 0;
    $('workspace').replaceChildren(
      new Option(teamId() ? '请选择工作区' : '按生成目标使用默认工作区', ''),
    );
    $('more-workspaces').hidden = true;
    $('workspace-name').value = '';
    $('new-workspace').open = false;
    $('scope-hint').textContent = teamId()
      ? '团队成员可以访问此工作区。生成仅使用你自己的个人模型。'
      : '默认按 H5 或 React Native 选择个人 CLI 工作区。';
  }
  function resetDestinations() {
    pages.teams = 0;
    $('team').replaceChildren(new Option('个人', ''));
    $('team-name').value = '';
    $('new-team').open = false;
    $('more-teams').hidden = true;
    $('retry').hidden = true;
    resetWorkspaces();
  }
  function addOption(select, item) {
    if ([...select.options].some((option) => option.value === item.id)) return;
    const option = new Option(item.name + (item.disabled ? '（未就绪）' : ''), item.id);
    option.disabled = Boolean(item.disabled);
    select.add(option);
  }
  async function loadPage(kind, signal) {
    const page = pages[kind] + 1;
    const result = await client.destinations(kind, page, teamId(), signal);
    signal.throwIfAborted();
    const select = $(kind === 'teams' ? 'team' : 'workspace');
    for (const item of result.items) addOption(select, item);
    pages[kind] = page;
    $('more-' + kind).hidden = !result.hasMore;
  }
  async function changeTeam(signal) {
    resetWorkspaces();
    $('model').replaceChildren();
    await credentials(signal);
    await loadPage('workspaces', signal);
  }
  async function loadLists(signal) {
    await loadPage('teams', signal);
    await loadPage('workspaces', signal);
  }
  /** Serialize selection changes and discard any late response after logout. */
  function action(id, run, event = 'onclick') {
    $(id)[event] = async () => {
      if (busy || !client.loggedIn) return;
      const active = controller();
      busy = true;
      notice('');
      update();
      try {
        await run(active.signal);
      } catch (e) {
        if (!active.signal.aborted) notice(e.message);
      } finally {
        if (operation === active) {
          busy = false;
          update();
        }
      }
    };
  }
  action('team', changeTeam, 'onchange');
  $('workspace').onchange = update;
  for (const kind of ['teams', 'workspaces'])
    action('more-' + kind, (signal) => loadPage(kind, signal));
  action('refresh-lists', async (signal) => {
    // Refresh the current scope without silently falling back to another workspace.
    const selected = $('workspace').value;
    const needsChoice = $('workspace').selectedIndex < 0 || Boolean(selected);
    const previousTeam = $('team').selectedOptions[0];
    $('team').replaceChildren(new Option('个人', ''));
    if (previousTeam.value) {
      $('team').add(previousTeam);
      $('team').value = previousTeam.value;
    }
    pages.teams = 0;
    $('more-teams').hidden = true;
    resetWorkspaces();
    if (needsChoice) $('workspace').selectedIndex = -1;
    await loadLists(signal);
    if (needsChoice) {
      const available =
        selected &&
        [...$('workspace').options].some((item) => item.value === selected && !item.disabled);
      if (available) $('workspace').value = selected;
      else {
        $('workspace').selectedIndex = -1;
        notice('原工作区未在当前页找到，请重新选择保存位置');
      }
    }
  });
  action('create-team', async (signal) => {
    const team = await client.createTeam($('team-name').value, signal);
    signal.throwIfAborted();
    addOption($('team'), team);
    $('team').value = team.id;
    $('team-name').value = '';
    $('new-team').open = false;
    await changeTeam(signal);
  });
  action('create-workspace', async (signal) => {
    const workspace = await client.createWorkspace($('workspace-name').value, teamId(), signal);
    signal.throwIfAborted();
    addOption($('workspace'), workspace);
    $('workspace').value = workspace.id;
    $('workspace-name').value = '';
    $('new-workspace').open = false;
    update();
  });
  function showSession(session) {
    lastSession = session;
    $('task').hidden = false;
    $('session-id').textContent = `会话 ${session.sessionId}`;
    $('session-id').title = session.sessionId;
    openLink($('session-link'), sessionLink(client.origin, session));
  }
  async function follow() {
    if (!lastSession || !client.loggedIn) return notice('请先登录后重新连接');
    tracking?.abort();
    const active = (tracking = new AbortController());
    $('events').replaceChildren();
    const failures = new Set();
    try {
      await followProgress(client, lastSession.sessionId, {
        signal: active.signal,
        onUpdate(page) {
          $('status').textContent = stateLabel(page.status);
          for (const entry of page.entries) {
            const d = entry.data || {};
            let text = '';
            if (entry.kind === 'run_status') {
              const failure = d.failure;
              if (failure?.errorId && failures.has(failure.errorId)) continue;
              if (failure?.errorId) failures.add(failure.errorId);
              text =
                stateLabel(d.status) +
                (failure?.message ? ` · ${failure.message}` : '') +
                (failure?.errorId ? ` · 排查编号 ${failure.errorId}` : '');
            } else if (entry.kind === 'stage') text = `阶段：${d.stage || d.name || ''}`;
            else if (entry.kind === 'tool_result') text = `工具 ${d.name || ''}：${d.status || ''}`;
            else if (entry.kind === 'user_question') text = '需要回答，请打开会话继续';
            if (!text) continue;
            const li = document.createElement('li');
            li.textContent = String(text).slice(0, 600);
            $('events').append(li);
            while ($('events').children.length > 40) $('events').firstElementChild.remove();
          }
        },
      });
    } catch (e) {
      if (!active.signal.aborted) {
        notice(e.message);
        update();
      }
    }
  }
  $('platform').textContent = client.origin;
  openLink($('credentials'), client.origin + '/workbench');
  $('refresh').onclick = () => selection().catch((e) => notice(e.message));
  for (const id of ['link', 'target'])
    $(id).onchange = () => {
      $('confirm').checked = false;
      preferences().catch(() => notice('偏好保存失败'));
    };
  $('logout').onclick = () => {
    operation?.abort();
    tracking?.abort();
    client.logout();
    lastSession = undefined;
    $('task').hidden = true;
    $('session-link').removeAttribute('href');
    $('events').replaceChildren();
    preferences().catch(() => notice('偏好保存失败'));
    busy = false;
    authorized = false;
    $('authorize').hidden = true;
    $('authorize').removeAttribute('href');
    $('account').textContent = '尚未登录';
    $('credentials-status').textContent = '';
    update();
  };
  $('login').onclick = async () => {
    const active = controller();
    busy = true;
    update();
    notice('');
    try {
      const login = await client.startLogin(active.signal);
      active.signal.throwIfAborted();
      openLink($('authorize'), login.url);
      $('authorize').hidden = false;
      $('account').textContent = '请在浏览器登录并确认本人账号（五分钟内有效）';
      await host.open(login.url).catch(() => {});
      const start = Date.now();
      while (!(await client.pollLogin(login, active.signal))) {
        if (Date.now() - start > 300000) throw Error('登录等待超时，请重新授权');
        await delay(2000, active.signal);
      }
      $('authorize').hidden = true;
      $('authorize').removeAttribute('href');
      await credentials(active.signal);
      $('account').textContent = '已登录' + (client.userId ? ' · ' + client.userId : '');
      await loadLists(active.signal);
    } catch (e) {
      if (!active.signal.aborted) notice(e.message);
    } finally {
      if (operation === active) {
        $('authorize').hidden = true;
        $('authorize').removeAttribute('href');
        busy = false;
        update();
      }
    }
  };
  action('check', async (signal) => {
    await credentials(signal);
    notice('凭据状态已刷新');
  });
  $('model').onchange = update;
  async function generate(signal, fresh) {
    notice('正在提交生成任务…');
    let submitted = false;
    try {
      const before = selected;
      const current = await host.selection();
      signal.throwIfAborted();
      if (
        selected !== before ||
        current?.fileKey !== before?.fileKey ||
        current?.ids?.length !== 1 ||
        current.ids[0] !== before?.ids?.[0]
      ) {
        if (selected === before) await selection(current);
        throw Error('选区已变化，请确认当前稿件和图层后重新生成');
      }
      if (!selected?.fileKey && !$('confirm').checked) throw Error('请确认稿件链接属于当前文件');
      const source = designSource($('link').value, current);
      const session = await client.generate(
        {
          source,
          workspaceId: $('workspace').value || undefined,
          teamId: teamId(),
          savePending: async () => {
            await preferences();
            submitted = true;
          },
          fresh,
          target: $('target').value,
          modelId: $('model').value,
          requirement: $('requirement').value,
        },
        signal,
      );
      signal.throwIfAborted();
      $('retry').hidden = true;
      showSession(session);
      await preferences().catch(() => notice('任务已创建，但上次会话入口未保存，请保留在线链接'));
      notice('任务已创建，关闭插件不会停止生成');
      void follow();
    } catch (e) {
      if (submitted && !signal.aborted && client.loggedIn && client.pending.length)
        $('retry').hidden = false;
      throw e;
    }
  }
  action('generate', (signal) => generate(signal, false));
  action('fresh', (signal) => generate(signal, true));
  $('reconnect').onclick = follow;
  try {
    const stored = cleanSettings(await host.load());
    const prefs = stored.platformOrigin === client.origin ? stored : cleanSettings();
    client.pending = prefs.pending ?? [];
    $('link').value = prefs.link;
    $('target').value = prefs.target;
    if (prefs.lastSession) showSession(prefs.lastSession);
    await selection();
    host.subscribe((value) => {
      selection(value).catch((e) => notice(e.message));
    });
    update();
  } catch (e) {
    notice(e.message);
  }
}
