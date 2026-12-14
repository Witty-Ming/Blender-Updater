/* Blender 更新器 · 前端逻辑
   约定：不使用模板字符串，统一用 createElement 构建节点。 */

const tauri = window.__TAURI__ || {};

function inv(cmd, args) {
  return tauri.core.invoke(cmd, args || {});
}

function $(id) {
  return document.getElementById(id);
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined && text !== null) e.textContent = String(text);
  return e;
}

function fmtSize(n) {
  if (!n) return '—';
  const mb = n / 1024 / 1024;
  if (mb >= 1024) return (mb / 1024).toFixed(2) + ' GB';
  return mb.toFixed(1) + ' MB';
}

function shortHash(h) {
  if (!h) return '—';
  return h.length > 10 ? h.slice(0, 10) : h;
}

async function ask(msg, title) {
  try {
    if (tauri.dialog && tauri.dialog.confirm) {
      return await tauri.dialog.confirm(msg, { title: title || '确认', kind: 'warning' });
    }
  } catch (e) { /* 忽略 */ }
  return false;
}

async function pickFolder() {
  try {
    if (tauri.dialog && tauri.dialog.open) {
      const r = await tauri.dialog.open({ directory: true, multiple: false, title: '选择备份位置' });
      return typeof r === 'string' ? r : null;
    }
  } catch (e) { /* 忽略 */ }
  return null;
}

const state = {
  installs: [],
  selected: null,
  channel: 'release',
  results: {},          // 键 path|channel -> CheckResult
  busy: false,
  checking: false,
  snapshots: [],
  settings: null,
  keepCount: 5,
  cl: null              // 当前显示的更新内容（见 renderChangelog）
};

function ckey(path, channel) {
  return String(path || '').toLowerCase() + '|' + (channel || state.channel);
}

function currentResult() {
  if (!state.selected) return null;
  return state.results[ckey(state.selected, state.channel)] || null;
}

function setStatus(text, kind) {
  $('status-text').textContent = text;
  const dot = $('status-dot');
  dot.className = 'dot' + (kind ? ' ' + kind : '');
}

/* ───────────── 侧栏 ───────────── */

function renderInstalls() {
  const list = $('install-list');
  list.innerHTML = '';
  $('side-count').textContent = state.installs.length
    ? '发现 ' + state.installs.length + ' 个'
    : '未发现';

  if (!state.installs.length) {
    const empty = el('div', 'snap-empty', '还没有找到 Blender 安装');
    list.appendChild(empty);
    return;
  }

  state.installs.forEach(function (ins) {
    const active = ins.path === state.selected;
    const item = el('div', 'install-item' + (active ? ' active' : ''));
    item.appendChild(el('span', 'ii-dot'));

    const main = el('div', 'ii-main');
    main.appendChild(el('div', 'ii-ver', ins.version || ins.version_num || '未知版本'));
    main.appendChild(el('div', 'ii-path', ins.path));
    item.appendChild(main);

    const r = state.results[ckey(ins.path, state.channel)];
    if (r) {
      if (r.status === 'update') {
        item.appendChild(el('span', 'ii-badge update', r.kind === 'rebuild' ? '新构建' : '可更新'));
      } else if (r.status === 'latest') {
        item.appendChild(el('span', 'ii-badge latest', '最新'));
      }
    }

    item.addEventListener('click', function () {
      selectInstall(ins.path);
    });
    list.appendChild(item);
  });
}

function selectInstall(path) {
  if (state.busy) return;
  state.selected = path;
  renderInstalls();
  renderHead();
  renderResult();
  refreshActions();
  const cached = currentResult();
  if (!cached) {
    checkCurrent(false);
  } else {
    setStatus(cached.status === 'update' ? '发现可用更新' : '结果来自缓存');
  }
}

/* ───────────── 头部 ───────────── */

function selectedInstall() {
  for (let i = 0; i < state.installs.length; i++) {
    if (state.installs[i].path === state.selected) return state.installs[i];
  }
  return null;
}

function renderHead() {
  const ins = selectedInstall();
  if (!ins) {
    $('cur-version').textContent = '—';
    $('cur-sub').textContent = '请选择左侧的 Blender 安装';
    $('cur-path').textContent = '—';
    return;
  }
  const big = ins.version_num || ins.version || '—';
  $('cur-version').textContent = big;

  const parts = [];
  const suffix = (ins.version || '').split(' ').slice(1).join(' ');
  if (suffix) parts.push(suffix);
  if (ins.series) parts.push('系列 ' + ins.series);
  if (ins.build_hash) parts.push('构建 ' + shortHash(ins.build_hash));
  if (ins.is_portable) parts.push('便携模式');

  // 目录名与实际版本不一致时明确提示
  const dirName = String(ins.path).split('\\').pop() || '';
  const m = dirName.match(/(\d+\.\d+\.\d+)/);
  if (m && ins.version_num && m[1] !== ins.version_num) {
    parts.push('目录名 ' + m[1]);
  }
  $('cur-sub').textContent = parts.join(' · ') || '版本来自 blender.exe --version';
  $('cur-path').textContent = ins.path;
}

/* ───────────── 更新信息卡 ───────────── */

function kv(label, value, mono) {
  const row = el('div', 'kv');
  row.appendChild(el('span', null, label));
  row.appendChild(el('b', mono ? 'mono' : null, value));
  return row;
}

/* 构建周期与构建日期的显示 */

function cycleLabel(c) {
  return ({ alpha: '内测版', beta: '测试版', candidate: '候选版', release: '正式版' })[c] || '';
}

function btag(version, cycle, date) {
  const parts = [version || ''];
  const c = cycleLabel(cycle);
  if (c) parts.push(c);
  if (date) parts.push(date);
  return parts.filter(Boolean).join(' · ');
}

function renderResult() {
  const slot = $('card-slot');
  slot.innerHTML = '';

  if (!state.selected) {
    updateChangelog();
    return;
  }

  const r = currentResult();
  if (!r) {
    const card = el('div', 'card info-card');
    card.setAttribute('data-kind', 'none');
    const left = el('div', 'info-left');
    left.appendChild(el('span', 'badge', '待检查'));
    left.appendChild(el('div', 'info-title', '还没有检查这个安装'));
    left.appendChild(el('div', 'info-line', '点击右侧「检查更新」获取 ' + (state.channel === 'daily' ? '每日构建' : '稳定版') + ' 通道的最新信息'));
    card.appendChild(left);
    slot.appendChild(card);
    updateChangelog();
    return;
  }

  const kind = r.status === 'error' ? 'error' : (r.status === 'update' ? 'update' : 'latest');
  const card = el('div', 'card info-card');
  card.setAttribute('data-kind', kind);

  const left = el('div', 'info-left');
  if (kind === 'error') {
    left.appendChild(el('span', 'badge error', '检查失败'));
    left.appendChild(el('div', 'info-title', '暂时无法获取版本信息'));
    left.appendChild(el('div', 'info-line', r.error || '未知错误'));
  } else if (kind === 'update') {
    left.appendChild(el('span', 'badge update', r.kind === 'rebuild' ? '同版本新构建' : '可更新'));
    left.appendChild(el('div', 'info-title',
      r.kind === 'rebuild' ? '发现同版本的新构建' : '发现新版本 ' + r.latest_version));
    const line = r.channel === 'daily'
      ? '当前 ' + btag(r.current_version, r.current_cycle, r.current_build_date) +
        ' → 最新 ' + btag(r.latest_version, r.latest_cycle, r.date)
      : (r.kind === 'rebuild'
        ? '当前 ' + shortHash(r.current_hash) + ' → 最新 ' + shortHash(r.latest_hash)
        : '当前 ' + r.current_version + ' → 最新 ' + r.latest_version);
    left.appendChild(el('div', 'info-line', line));
  } else {
    left.appendChild(el('span', 'badge latest', '最新'));
    left.appendChild(el('div', 'info-title', '已是最新版本'));
    const chName = r.channel === 'daily' ? '每日构建' : '稳定版';
    left.appendChild(el('div', 'info-line',
      r.channel === 'daily'
        ? '当前 ' + btag(r.current_version, r.current_cycle, r.current_build_date) + ' 已是该分支的最新构建'
        : '当前 ' + r.current_version + ' 已是 ' + chName + ' 通道的最新版本'));
  }

  const right = el('div', 'info-right');
  const isDaily = r.channel === 'daily';
  if (kind === 'update') {
    right.appendChild(kv('安装包', r.file_name, true));
    right.appendChild(kv('大小', fmtSize(r.size_bytes)));
    if (r.date) right.appendChild(kv(isDaily ? '构建日期' : '发布', r.date));
    if (isDaily && cycleLabel(r.latest_cycle)) {
      right.appendChild(kv('构建类型', cycleLabel(r.latest_cycle)));
    }
  } else if (kind === 'latest') {
    right.appendChild(kv('当前版本', r.current_version));
    right.appendChild(kv('当前构建', shortHash(r.current_hash), true));
    if (r.current_build_date) right.appendChild(kv('构建时间', r.current_build_date));
    right.appendChild(kv('通道', isDaily ? '每日构建' : '稳定版'));
    if (isDaily && r.date) {
      right.appendChild(kv('最新构建', r.latest_version + ' · ' + r.date));
    }
  } else {
    right.appendChild(kv('当前版本', r.current_version));
    right.appendChild(kv('通道', r.channel === 'daily' ? '每日构建' : '稳定版'));
  }
  if (r.source_note) right.appendChild(kv('来源', r.source_note));

  card.appendChild(left);
  card.appendChild(right);
  slot.appendChild(card);

  // 大版本提示（永远不自动覆盖）
  if (r.higher_version && kind !== 'error') {
    const hc = el('div', 'card higher-card');
    hc.appendChild(el('div', 'higher-icon', '!'));
    const body = el('div', 'higher-body');
    body.appendChild(el('div', 'higher-title', '官方已经发布 Blender ' + r.higher_version + '（更高的版本线）'));
    body.appendChild(el('div', 'higher-text', r.higher_note || '跨系列升级不会自动覆盖。'));
    const btn = el('button', 'link-btn', '打开官方下载目录');
    btn.addEventListener('click', function () {
      inv('open_path', { path: r.higher_url });
    });
    body.appendChild(btn);
    hc.appendChild(body);
    slot.appendChild(hc);
  }

  updateChangelog();
}

/* ───────────── 更新内容 ───────────── */

/* 单批翻译条数，与后端 TRANSLATE_BATCH 保持一致 */
const TRANSLATE_CHUNK = 20;

function changelogKey(r) {
  return String(state.selected || '').toLowerCase() + '|' + r.channel + '|' +
    (r.current_num || r.current_version || '') + '>' + (r.latest_version || '');
}

/* 只有「可更新」时才加载；key 不变就复用已有数据 */
function updateChangelog() {
  const r = currentResult();
  if (!r || r.status !== 'update') {
    if (state.cl) state.cl = null;
    renderChangelog();
    return;
  }
  const key = changelogKey(r);
  if (state.cl && state.cl.key === key) {
    renderChangelog();
    return;
  }
  state.cl = {
    key: key,
    r: r,
    loading: true,
    data: null,
    error: '',
    expanded: false,
    zh: {},
    translating: false,
    done: 0
  };
  renderChangelog();
  fetchChangelog(r, key);
}

async function fetchChangelog(r, key) {
  try {
    const data = await inv('fetch_changelog', { path: state.selected, channel: r.channel });
    const cl = state.cl;
    if (!cl || cl.key !== key) return;
    cl.data = data;
    cl.loading = false;
  } catch (e) {
    const cl = state.cl;
    if (!cl || cl.key !== key) return;
    cl.loading = false;
    cl.error = String(e);
  }
  renderChangelog();
}

/* 需要翻译的英文条目（逐条修复 + 兼容性变更） */
function changelogTexts(data) {
  const out = [];
  if (!data) return out;
  (data.groups || []).forEach(function (g) {
    (g.items || []).forEach(function (it) {
      if (it.text) out.push(it.text);
    });
  });
  (data.highlights || []).forEach(function (t) {
    if (t) out.push(t);
  });
  return out;
}

async function translateChangelog() {
  const cl = state.cl;
  if (!cl || !cl.data || cl.translating) return;
  const all = changelogTexts(cl.data);
  if (!all.length) return;

  cl.translating = true;
  cl.done = all.filter(function (t) { return !!cl.zh[t]; }).length;
  renderChangelog();

  let queue = all.filter(function (t) { return !cl.zh[t]; });
  for (let i = 0; i < queue.length; i += TRANSLATE_CHUNK) {
    const batch = queue.slice(i, i + TRANSLATE_CHUNK);
    try {
      const res = await inv('translate_changelog', { texts: batch });
      const now = state.cl;
      if (!now || now.key !== cl.key) return;
      (res || []).forEach(function (zh, k) {
        if (zh && batch[k]) now.zh[batch[k]] = zh;
      });
      now.done = all.filter(function (t) { return !!now.zh[t]; }).length;
    } catch (e) { /* 单批失败就跳过，保留英文原文 */ }
    const live = state.cl;
    if (!live || live.key !== cl.key) return;
    renderChangelog();
  }

  const fin = state.cl;
  if (fin && fin.key === cl.key && fin.translating) {
    fin.translating = false;
    renderChangelog();
  }
}

function changelogItemNode(item, cl) {
  const row = el('div', 'cl-item');
  const txt = el('div', 'cl-text');
  const zh = cl.zh[item.text];
  if (zh) {
    const line = el('div', 'cl-zh');
    if (item.tag) {
      line.appendChild(el('span', 'cl-tag', item.tag));
      line.appendChild(document.createTextNode(' ' + zh));
    } else {
      line.textContent = zh;
    }
    txt.appendChild(line);
    txt.appendChild(el('div', 'cl-en', item.text));
  } else {
    const line = el('div', 'cl-en cl-solo');
    if (item.tag) {
      line.appendChild(el('span', 'cl-tag', item.tag));
      line.appendChild(document.createTextNode(' ' + item.text));
    } else {
      line.textContent = item.text;
    }
    txt.appendChild(line);
  }
  row.appendChild(txt);
  return row;
}

function renderPatchBody(body, cl) {
  const groups = cl.data.groups || [];
  let total = 0;
  groups.forEach(function (g) { total += (g.items || []).length; });
  const limit = cl.expanded ? total : 6;
  let shown = 0;

  groups.forEach(function (g) {
    if (shown >= limit) return;
    const items = g.items || [];
    if (!items.length) return;
    const take = Math.min(items.length, limit - shown);
    const box = el('div', 'cl-group');
    const gh = el('div', 'cl-group-head');
    gh.appendChild(el('span', 'cl-ver', g.version));
    gh.appendChild(el('span', 'cl-count', items.length + ' 条'));
    box.appendChild(gh);
    for (let i = 0; i < take; i++) {
      box.appendChild(changelogItemNode(items[i], cl));
    }
    shown += take;
    body.appendChild(box);
  });

  if (total > 6) {
    const btn = el('button', 'cl-more', cl.expanded ? '收起' : '展开全部 ' + total + ' 条');
    btn.addEventListener('click', function () {
      cl.expanded = !cl.expanded;
      renderChangelog();
    });
    body.appendChild(btn);
  }
}

function renderSeriesBody(body, cl) {
  const d = cl.data;
  const hs = d.highlights || [];
  const stats = d.stats || [];

  if (hs.length) {
    body.appendChild(el('div', 'cl-sec', '兼容性变更'));
    hs.forEach(function (t) {
      body.appendChild(changelogItemNode({ text: t, tag: '' }, cl));
    });
  }

  if (stats.length) {
    body.appendChild(el('div', 'cl-sec', '本系列修复分布（共 ' + d.total + ' 处）'));
    const max = stats.reduce(function (m, s) { return Math.max(m, s.count); }, 1);
    const limit = cl.expanded ? stats.length : 8;
    stats.slice(0, limit).forEach(function (s) {
      const row = el('div', 'cl-stat');
      row.appendChild(el('span', 'cl-stat-name', s.name));
      const bar = el('div', 'cl-bar');
      const fill = el('div', 'cl-bar-fill');
      fill.style.width = Math.round((s.count / max) * 100) + '%';
      bar.appendChild(fill);
      row.appendChild(bar);
      row.appendChild(el('span', 'cl-stat-num', String(s.count)));
      body.appendChild(row);
    });
    if (stats.length > 8) {
      const btn = el('button', 'cl-more', cl.expanded ? '收起' : '展开全部 ' + stats.length + ' 个模块');
      btn.addEventListener('click', function () {
        cl.expanded = !cl.expanded;
        renderChangelog();
      });
      body.appendChild(btn);
    }
  }

  if (!hs.length && !stats.length) {
    body.appendChild(el('div', 'cl-empty', '官方暂时没有这两个版本的更新说明'));
  }
}

function renderChangelog() {
  const slot = $('changelog-slot');
  if (!slot) return;
  slot.innerHTML = '';
  const cl = state.cl;
  if (!cl) return;

  const card = el('div', 'card cl-card');

  /* 头部：标题 + 版本区间 + 操作 */
  const head = el('div', 'cl-head');
  const hl = el('div', 'cl-head-left');
  hl.appendChild(el('div', 'cl-title', '更新内容'));
  const r = cl.r || {};
  const from = (cl.data && cl.data.version_from) || r.current_num || r.current_version || '';
  const to = (cl.data && cl.data.version_to) || r.latest_version || '';
  if (from || to) {
    hl.appendChild(el('div', 'cl-sub', from + ' → ' + to));
  }
  head.appendChild(hl);

  const hr = el('div', 'cl-head-right');
  if (cl.data && cl.data.available) {
    const texts = changelogTexts(cl.data);
    const pending = texts.filter(function (t) { return !cl.zh[t]; });
    if (cl.translating) {
      hr.appendChild(el('span', 'cl-progress', '翻译中 ' + cl.done + '/' + texts.length));
    } else if (pending.length) {
      const tbtn = el('button', 'cl-btn', '译成中文');
      tbtn.addEventListener('click', translateChangelog);
      hr.appendChild(tbtn);
    }
  }
  const linkBtn = el('button', 'cl-link', '官方说明 ↗');
  linkBtn.addEventListener('click', function () {
    const url = (cl.data && cl.data.url) || r.changelog_url;
    if (url) inv('open_path', { path: url });
  });
  hr.appendChild(linkBtn);
  head.appendChild(hr);
  card.appendChild(head);

  /* 主体 */
  const body = el('div', 'cl-body');
  if (cl.loading) {
    body.appendChild(el('div', 'cl-empty', '正在获取官方更新说明…'));
  } else if (cl.error) {
    body.appendChild(el('div', 'cl-empty', '获取失败：' + cl.error));
  } else if (!cl.data || !cl.data.available) {
    body.appendChild(el('div', 'cl-empty',
      (cl.data && cl.data.message) || '官方暂时没有这两个版本的更新说明'));
  } else if (cl.data.mode === 'patch') {
    renderPatchBody(body, cl);
  } else {
    renderSeriesBody(body, cl);
  }
  card.appendChild(body);

  slot.appendChild(card);
}

function refreshActions() {
  const r = currentResult();
  $('btn-update').disabled = !r || r.status !== 'update' || state.busy;
  $('btn-open').disabled = !state.selected;
  $('btn-backup').disabled = !state.selected;
  $('btn-check').disabled = !state.selected || state.checking || state.busy;
}

/* ───────────── 检查更新 ───────────── */

function setChecking(on) {
  state.checking = on;
  $('btn-check').textContent = on ? '检查中…' : '检查更新';
  refreshActions();
}

async function checkCurrent(force) {
  const p = state.selected;
  if (!p || state.checking || state.busy) return;

  setChecking(true);
  setStatus('正在查询 ' + (state.channel === 'daily' ? '每日构建' : '稳定版') + ' 通道…', 'busy');
  try {
    const r = await inv('check_update', { path: p, channel: state.channel, force: !!force });
    state.results[ckey(p, state.channel)] = r;
    renderInstalls();
    renderResult();
    const latestTag = r.channel === 'daily' && r.date
      ? r.latest_version + '（' + r.date + '）'
      : r.latest_version;
    if (r.status === 'update') {
      setStatus(r.kind === 'rebuild' ? '发现同版本的新构建 ' + latestTag : '发现新版本 ' + latestTag, 'ok');
    } else if (r.status === 'latest') {
      setStatus('已是最新版本');
    } else {
      setStatus('检查失败：' + (r.error || '未知错误'), 'err');
    }
  } catch (e) {
    setStatus('检查失败：' + e, 'err');
  } finally {
    setChecking(false);
  }
}

/* ───────────── 执行更新 ───────────── */

function setProgress(p) {
  $('progress-card').hidden = false;
  $('prog-phase').textContent = p.message || '处理中';
  const pct = Math.max(0, Math.min(100, Math.round(p.percent || 0)));
  $('prog-pct').textContent = pct + '%';
  $('prog-fill').style.width = pct + '%';
  $('prog-detail').textContent = p.detail || '';
  setStatus(p.message + (p.detail ? ' · ' + p.detail : ''), 'busy');
}

async function doUpdate() {
  const r = currentResult();
  if (!r || r.status !== 'update' || state.busy) return;
  const ins = selectedInstall();
  const name = ins ? (ins.version || ins.path) : '该安装';

  const ok = await ask(
    '将把 ' + name + ' 更新到 ' + r.latest_version + '。\n\n' +
    '· 更新会覆盖程序文件，目录路径保持不变\n' +
    '· portable/config 会先备份并原样保留\n' +
    '· 更新过程中请不要启动这个 Blender\n\n继续？',
    '确认更新'
  );
  if (!ok) return;

  state.busy = true;
  refreshActions();
  $('progress-card').hidden = false;
  $('prog-phase').textContent = '准备更新';
  $('prog-pct').textContent = '0%';
  $('prog-fill').style.width = '0%';
  $('prog-detail').textContent = r.file_name || '';

  try {
    const msg = await inv('start_update', { path: state.selected, channel: state.channel });
    state.busy = false;
    setStatus(msg, 'ok');
    $('prog-phase').textContent = '更新完成';
    $('prog-pct').textContent = '100%';
    $('prog-fill').style.width = '100%';
    $('prog-detail').textContent = msg;
    await afterUpdate();
  } catch (e) {
    state.busy = false;
    const text = String(e);
    if (text.indexOf('已取消') >= 0) {
      setStatus('已取消更新');
      $('progress-card').hidden = true;
    } else {
      setStatus('更新失败：' + text, 'err');
      $('prog-phase').textContent = '更新失败';
      $('prog-pct').textContent = '';
      $('prog-detail').textContent = text;
    }
  }
  refreshActions();
}

async function afterUpdate() {
  state.results = {};
  await rescan(false);
  if (state.selected) {
    renderHead();
    renderResult();
    await checkCurrent(true);
  }
}

/* ───────────── 扫描 ───────────── */

async function rescan(keepSelection) {
  try {
    const list = await inv('scan_installs');
    state.installs = list || [];
    if (!keepSelection) {
      const still = state.installs.some(function (i) { return i.path === state.selected; });
      if (!still) {
        state.selected = state.installs.length ? state.installs[0].path : null;
      }
    }
    if (!state.selected && state.installs.length) {
      state.selected = state.installs[0].path;
    }
    renderInstalls();
    renderHead();
    renderResult();
    refreshActions();
  } catch (e) {
    setStatus('扫描失败：' + e, 'err');
  }
}

/* ───────────── 备份面板 ───────────── */

function reasonLabel(r) {
  if (r === 'manual') return '手动备份';
  if (r === 'before_install') return '更新前';
  if (r === 'before_restore') return '恢复前';
  return r;
}

function renderSnapshots() {
  const list = $('snap-list');
  list.innerHTML = '';
  $('snap-count').textContent = '共 ' + state.snapshots.length + ' 份备份';
  $('backup-path').textContent = state.selected
    ? state.selected + '\\portable\\config'
    : '—';

  if (!state.snapshots.length) {
    list.appendChild(el('div', 'snap-empty',
      '还没有备份。\n点击「立即备份」保存当前的 portable/config。'));
    return;
  }

  state.snapshots.forEach(function (s) {
    const item = el('div', 'snap-item');
    item.appendChild(el('div', 'snap-colorbar ' + s.reason));

    const main = el('div', 'snap-main');
    const top = el('div', 'snap-top');
    const dt = String(s.created_at || '').split(' ');
    top.appendChild(el('span', 'snap-date', dt[0] || s.created_at));
    top.appendChild(el('span', 'snap-time', dt[1] || ''));
    top.appendChild(el('span', 'snap-reason ' + s.reason, reasonLabel(s.reason)));
    if (s.locked) top.appendChild(el('span', 'snap-lock', '永久保留'));
    main.appendChild(top);

    const meta = [];
    if (s.blender_version) meta.push('Blender ' + s.blender_version);
    meta.push(s.file_count + ' 个文件');
    meta.push(fmtSize(s.bytes));
    meta.push(s.id);
    main.appendChild(el('div', 'snap-meta', meta.join(' · ')));
    item.appendChild(main);

    const acts = el('div', 'snap-actions');
    const btnRestore = el('button', 'ghost-btn', '恢复');
    btnRestore.addEventListener('click', function () { restoreSnapshot(s); });
    const btnDel = el('button', 'ghost-btn', '删除');
    btnDel.addEventListener('click', function () { deleteSnapshot(s); });
    acts.appendChild(btnRestore);
    acts.appendChild(btnDel);
    item.appendChild(acts);

    list.appendChild(item);
  });
}

async function openBackup() {
  if (!state.selected) return;
  $('backup-mask').hidden = false;
  $('keep-select').value = String(state.keepCount || 5);
  await loadSnapshots();
}

async function loadSnapshots() {
  try {
    const list = await inv('list_snapshots', { path: state.selected });
    state.snapshots = list || [];
    renderSnapshots();
  } catch (e) {
    $('snap-list').innerHTML = '';
    $('snap-list').appendChild(el('div', 'snap-empty', '读取备份失败：' + e));
  }
}

async function makeSnapshot() {
  try {
    const list = await inv('make_snapshot', { path: state.selected });
    state.snapshots = list || [];
    renderSnapshots();
    setStatus('已保存配置备份', 'ok');
  } catch (e) {
    setStatus('备份失败：' + e, 'err');
  }
}

async function restoreSnapshot(s) {
  const ok = await ask(
    '恢复 ' + s.created_at + ' 的配置备份？\n\n当前 portable/config 会先自动存一份「恢复前」备份。',
    '确认恢复'
  );
  if (!ok) return;
  try {
    const list = await inv('restore_snapshot', { path: state.selected, id: s.id });
    state.snapshots = list || [];
    renderSnapshots();
    setStatus('已恢复到 ' + s.created_at + ' 的配置', 'ok');
  } catch (e) {
    setStatus('恢复失败：' + e, 'err');
  }
}

async function deleteSnapshot(s) {
  const ok = await ask('删除 ' + s.created_at + ' 的配置备份？此操作不可撤销。', '删除备份');
  if (!ok) return;
  try {
    const list = await inv('delete_snapshot', { path: state.selected, id: s.id });
    state.snapshots = list || [];
    renderSnapshots();
    setStatus('已删除备份', 'ok');
  } catch (e) {
    setStatus('删除失败：' + e, 'err');
  }
}

/* ───────────── 设置 ───────────── */

function renderSettings(s) {
  if (!s) return;
  state.settings = s;
  state.keepCount = s.keep_count;
  $('set-snap-dir').value = s.snapshot_dir || '';
  $('set-snap-dir').dataset.original = s.snapshot_dir || '';
  $('set-keep').value = s.keep_count;
  $('set-auto-backup').checked = !!s.auto_backup;
  $('set-prefer-mirror').checked = !!s.prefer_mirror;
  $('set-version').textContent = 'v' + (s.app_version || '');
  $('tb-version').textContent = 'v' + (s.app_version || '');
  $('set-author').textContent = s.author || 'WittyMing';
  $('set-data-dir').textContent = s.data_dir || '';
  $('set-snap-note').textContent = s.snapshot_dir_custom ? '当前为自定义位置' : '当前为默认位置';
  $('set-snap-note').className = 'set-note';
}

async function loadSettings() {
  try {
    const s = await inv('get_settings');
    renderSettings(s);
  } catch (e) {
    $('set-status').textContent = '读取设置失败：' + e;
    $('set-status').className = 'set-status err';
  }
}

async function browseSnapshotDir() {
  const dir = await pickFolder();
  if (!dir) return;
  $('set-snap-dir').value = dir;
  const original = $('set-snap-dir').dataset.original || '';
  if (dir !== original) {
    $('set-snap-note').textContent = '保存后会把已有快照迁移到新位置';
    $('set-snap-note').className = 'set-note warn';
  }
}

function resetSnapshotDir() {
  const def = state.settings ? state.settings.default_snapshot_dir : '';
  $('set-snap-dir').value = def;
  $('set-snap-note').textContent = '保存后会把已有快照迁移回默认位置';
  $('set-snap-note').className = 'set-note warn';
}

async function saveSettings() {
  if (!state.settings) return;
  const keep = parseInt($('set-keep').value, 10);
  if (!keep || keep < 1 || keep > 50) {
    $('set-status').textContent = '保留份数需要是 1 到 50 之间的整数';
    $('set-status').className = 'set-status err';
    return;
  }
  const next = Object.assign({}, state.settings, {
    snapshot_dir: $('set-snap-dir').value,
    keep_count: keep,
    auto_backup: $('set-auto-backup').checked,
    prefer_mirror: $('set-prefer-mirror').checked
  });

  $('btn-save-settings').disabled = true;
  $('set-status').textContent = '正在保存…';
  $('set-status').className = 'set-status';
  try {
    const rep = await inv('save_settings', { next: next });
    let msg = '设置已保存';
    if (rep && rep.moved > 0) msg += '，已迁移 ' + rep.moved + ' 份快照';
    if (rep && rep.failed > 0) msg += '（' + rep.failed + ' 份因重名未迁移）';
    $('set-status').textContent = msg;
    $('set-status').className = 'set-status ok';
    state.keepCount = keep;
    await loadSettings();
  } catch (e) {
    $('set-status').textContent = '保存失败：' + e;
    $('set-status').className = 'set-status err';
  }
  $('btn-save-settings').disabled = false;
}

function switchView(which) {
  const main = which === 'settings';
  $('view-main').hidden = main;
  $('view-settings').hidden = !main;
  if (main) loadSettings();
}

/* ───────────── 事件绑定 ───────────── */

function bind() {
  // 窗口控制
  $('btn-min').addEventListener('click', function () { inv('win_minimize'); });
  $('btn-max').addEventListener('click', function () { inv('win_toggle_maximize'); });
  $('btn-close').addEventListener('click', function () { inv('win_close'); });
  $('btn-settings').addEventListener('click', function () { switchView('settings'); });
  $('btn-set-back').addEventListener('click', function () { switchView('main'); });

  const drag = document.querySelector('.tb-drag');
  if (drag) {
    drag.addEventListener('dblclick', function () { inv('win_toggle_maximize'); });
  }

  // 侧栏
  $('btn-rescan').addEventListener('click', function () {
    setStatus('正在扫描…', 'busy');
    rescan(true).then(function () { setStatus('扫描完成'); });
  });

  $('btn-add').addEventListener('click', async function () {
    const dir = await pickFolder();
    if (!dir) return;
    try {
      const list = await inv('add_install', { path: dir });
      state.installs = list || [];
      state.selected = dir.toLowerCase();
      for (let i = 0; i < state.installs.length; i++) {
        if (state.installs[i].path.toLowerCase() === dir.toLowerCase()) {
          state.selected = state.installs[i].path;
        }
      }
      renderInstalls();
      renderHead();
      renderResult();
      refreshActions();
      checkCurrent(false);
    } catch (e) {
      setStatus('添加失败：' + e, 'err');
    }
  });

  // 通道
  const segs = document.querySelectorAll('#channel-seg .seg');
  segs.forEach(function (btn) {
    btn.addEventListener('click', function () {
      if (state.busy) return;
      const ch = btn.dataset.channel;
      if (ch === state.channel) return;
      state.channel = ch;
      segs.forEach(function (b) {
        b.classList.toggle('active', b.dataset.channel === ch);
      });
      renderInstalls();
      renderResult();
      refreshActions();
      const cached = currentResult();
      if (cached) {
        setStatus('结果来自缓存');
      } else {
        checkCurrent(false);
      }
    });
  });

  $('btn-check').addEventListener('click', function () { checkCurrent(true); });
  $('btn-update').addEventListener('click', doUpdate);
  $('btn-backup').addEventListener('click', openBackup);
  $('btn-open').addEventListener('click', function () {
    if (state.selected) inv('open_path', { path: state.selected });
  });

  // 备份浮层
  $('backup-close').addEventListener('click', function () { $('backup-mask').hidden = true; });
  $('backup-mask').addEventListener('click', function (e) {
    if (e.target === $('backup-mask')) $('backup-mask').hidden = true;
  });
  $('btn-make-snapshot').addEventListener('click', makeSnapshot);
  $('btn-open-snapdir').addEventListener('click', function () {
    if (state.selected) inv('open_snapshot_dir', { path: state.selected });
  });
  $('keep-select').addEventListener('change', async function () {
    const n = parseInt($('keep-select').value, 10);
    try {
      await inv('set_keep_count', { count: n });
      state.keepCount = n;
      await loadSnapshots();
      setStatus('自动备份保留 ' + n + ' 份');
    } catch (e) {
      setStatus('设置保留份数失败：' + e, 'err');
    }
  });

  // 设置页
  $('btn-snap-browse').addEventListener('click', browseSnapshotDir);
  $('btn-snap-reset').addEventListener('click', resetSnapshotDir);
  $('set-keep-minus').addEventListener('click', function () {
    const v = Math.max(1, (parseInt($('set-keep').value, 10) || 5) - 1);
    $('set-keep').value = v;
  });
  $('set-keep-plus').addEventListener('click', function () {
    const v = Math.min(50, (parseInt($('set-keep').value, 10) || 5) + 1);
    $('set-keep').value = v;
  });
  $('btn-save-settings').addEventListener('click', saveSettings);
  $('set-author').addEventListener('click', function () {
    if (state.settings && state.settings.homepage) {
      inv('open_path', { path: state.settings.homepage });
    }
  });
  $('set-data-dir').addEventListener('click', function () {
    if (state.settings && state.settings.data_dir) {
      inv('open_path', { path: state.settings.data_dir });
    }
  });

  // 后端事件
  if (tauri.event && tauri.event.listen) {
    tauri.event.listen('update-progress', function (e) {
      setProgress(e.payload || {});
    });
    tauri.event.listen('update-done', function (e) {
      const p = e.payload || {};
      if (p.ok) {
        $('progress-card').hidden = false;
        $('prog-phase').textContent = '更新完成';
        $('prog-pct').textContent = '100%';
        $('prog-fill').style.width = '100%';
        setStatus(p.message || '更新完成', 'ok');
      } else {
        setStatus(p.message || '更新失败', 'err');
      }
    });
    tauri.event.listen('snapshot-changed', function () {
      if (!$('backup-mask').hidden && state.selected) loadSnapshots();
    });
  }
}

/* ───────────── 启动 ───────────── */

async function boot() {
  bind();
  await loadSettings();
  await rescan(false);
  if (state.selected) {
    setStatus('就绪');
    checkCurrent(false);
  } else {
    setStatus('没有发现 Blender 安装，可以手动添加目录');
  }
}

boot();
