'use strict';

const $ = (id) => document.getElementById(id);
const toggles = ['enabled', 'watch', 'share', 'coin', 'vipExp', 'notify'];
let config = {};
let cookieChecking = false;

function fmtTime(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function renderStatus(s) {
  const el = $('status');
  if (!s || s.error) { el.innerHTML = `<span class="bad">状态读取失败</span>`; return; }
  const done = s.lastDate === s.today;
  const head = done
    ? `<span class="ok">✓ 今天（${s.today}）已签到</span>`
    : `<span class="bad">○ 今天还未签到</span>`;
  el.innerHTML = head + `<br>自动签到：<b>${s.config.enabled ? '开启' : '关闭'}</b>`;
}

function renderAccount(s) {
  const badge = $('accountBadge');
  if (s && s.hasCookie) {
    badge.textContent = s.accountName ? `签到账号：${s.accountName}` : '账号已配置（未验证昵称）';
    badge.style.background = '#fff0f4';
  } else {
    badge.textContent = '未配置账号';
    badge.style.background = '#f0f1f3';
  }
}

function fmtAgo(ts) {
  if (!ts) return '';
  const diff = Date.now() - Number(ts);
  if (diff < 60 * 1000) return '刚刚';
  if (diff < 60 * 60 * 1000) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff < 24 * 60 * 60 * 1000) return `${Math.floor(diff / 3600000)} 小时前`;
  return `${Math.floor(diff / 86400000)} 天前`;
}

function renderCookieHealth(s) {
  const el = $('cookieHealth');
  const cs = s && s.cookieStatus;
  if (!s || !s.hasCookie || !cs || !cs.state || cs.state === 'unknown') {
    el.style.display = 'none';
    el.innerHTML = '';
    return;
  }
  el.style.display = 'block';
  el.className = `cookie-health ${cs.state}`;
  if (cs.state === 'ok') {
    el.innerHTML = `✓ Cookie 有效${cs.lastOk ? ` · ${fmtAgo(cs.lastOk)}验证` : ''}`;
  } else {
    el.innerHTML = `✗ ${escapeHtml(cs.failReason || 'Cookie 已失效')}<br><span style="font-size:11px;">请在上方重新粘贴有效 Cookie 并点「验证并保存」</span>`;
  }
}

function renderLog(log) {
  const el = $('log');
  if (!log || !log.length) { el.textContent = '暂无记录'; return; }
  el.innerHTML = log.slice(0, 12).map((e) => {
    const cls = e.ok ? 'ok' : 'bad';
    const task = e.task ? `[${escapeHtml(e.task)}] ` : '';
    const msg = escapeHtml(e.message || (e.ok ? '成功' : '失败'));
    return `<div><span class="${cls}">${fmtTime(e.time)}</span> ${task}${msg}</div>`;
  }).join('');
}

function renderExp(expLog) {
  const el = $('expBox');
  if (!expLog || !expLog.length) {
    el.innerHTML = '暂无记录，签到后会自动记录当天经验值';
    return;
  }
  const list = expLog.slice().sort((a, b) => (a.date < b.date ? 1 : -1));
  const cur = list[0];
  const prev = list[1];
  const curExp = Number(cur.currentExp) || 0;
  const nextExp = Number(cur.nextExp) || 0;
  const level = cur.level || 0;
  const gained = Number(cur.gained) || 0;

  // 本级经验区间：简化用 nextExp 作为下一级阈值，进度按“当前/下一级”粗略展示
  const pct = nextExp > curExp ? Math.min(100, Math.round((curExp / nextExp) * 100)) : 100;
  let gainHtml = '<span class="exp-gain exp-meta">较上次 —</span>';
  if (prev && prev.currentExp) {
    const cls = gained > 0 ? 'up' : (gained < 0 ? 'down' : '');
    const sign = gained > 0 ? '+' : '';
    gainHtml = `<span class="exp-gain ${cls}">较 ${escapeHtml(prev.date)} ${sign}${gained}</span>`;
  }

  const rows = list.slice(0, 10).map((x) => {
    const g = Number(x.gained) || 0;
    const cls = g > 0 ? 'up' : (g < 0 ? 'down' : '');
    const sign = g > 0 ? '+' : '';
    return `<div><span>${escapeHtml(x.date)}</span><span class="${cls}">${Number(x.currentExp) || 0} (${sign}${g})</span></div>`;
  }).join('');

  el.innerHTML = `
    <div class="exp-head">
      <span class="exp-num">${curExp.toLocaleString()}</span>
      <span class="exp-lv">Lv${level} · 距下一级 ${Math.max(0, nextExp - curExp).toLocaleString()}</span>
      ${gainHtml}
    </div>
    <div class="exp-bar"><i style="width:${pct}%"></i></div>
    <div class="exp-meta">记录于 ${fmtTime(cur.time)}，每天签到后自动更新</div>
    <div class="exp-list">${rows}</div>
  `;
}

/* 累计经验：从首次记录的经验为基线，展示使用扩展以来总共加了多少经验。
 * 数值来自后台用每天 gained 累加出的 expTotal，不在前端重复计算。 */
function renderExpTotal(expTotal) {
  const el = $('expTotalBox');
  if (!expTotal || !expTotal.startExp) {
    el.style.display = 'none';
    el.innerHTML = '';
    return;
  }
  const startExp = Number(expTotal.startExp) || 0;
  const gained = Number(expTotal.totalGained) || 0;
  const start = expTotal.startDate || '';
  const cls = gained > 0 ? 'ok' : (gained < 0 ? 'bad' : '');
  const sign = gained > 0 ? '+' : '';
  el.style.display = 'block';
  el.innerHTML = `
    <div class="lbl">使用扩展以来累计增长</div>
    <div><span class="big ${cls}">${sign}${gained.toLocaleString()}</span> <span class="lbl">经验</span></div>
    <div class="lbl" style="margin-top:2px;">起始 ${escapeHtml(start)} · ${startExp.toLocaleString()} → 现 ${(startExp + gained).toLocaleString()}</div>
  `;
}

/* 账号剩余硬币：与经验值同一时机（所有任务执行后）由后台读取并保存 */
function renderCoinBalance(s) {
  const el = $('coinBalanceLine');
  if (!el) return;
  const cb = s && s.coinBalance;
  if (cb && typeof cb.value === 'number') {
    const val = Number(cb.value).toLocaleString();
    el.textContent = `账号剩余硬币：${val} 枚 · ${fmtTime(cb.time)} 查询`;
  } else {
    el.textContent = '账号剩余硬币：签到后自动显示';
  }
}

function renderMode(cfg) {
  const silent = !!(cfg && cfg.silentMode);
  $('modeTab').classList.toggle('active', !silent);
  $('modeSilent').classList.toggle('active', silent);
}

function applyConfigToUI(cfg) {
  config = cfg;
  toggles.forEach((id) => { $(id).checked = !!cfg[id]; });
  $('coinsPerDay').value = String(cfg.coinsPerDay || 5);
  $('watchSource').value = cfg.watchSource === 'popular' ? 'popular' : 'fav';
  $('coinSource').value = cfg.coinSource === 'popular' ? 'popular' : 'fav';
  $('coinCountRow').style.display = cfg.coin ? 'flex' : 'none';
  $('watchSourceRow').style.display = cfg.watch ? 'flex' : 'none';
  $('coinSourceRow').style.display = cfg.coin ? 'flex' : 'none';
  renderMode(cfg);
}

function collectConfig() {
  const cfg = {};
  toggles.forEach((id) => { cfg[id] = $(id).checked; });
  cfg.coinsPerDay = Number($('coinsPerDay').value) || 5;
  cfg.watchSource = $('watchSource').value === 'popular' ? 'popular' : 'fav';
  cfg.coinSource = $('coinSource').value === 'popular' ? 'popular' : 'fav';
  return cfg;
}

async function saveConfig() {
  const cfg = collectConfig();
  await chrome.runtime.sendMessage({ type: 'save-config', config: cfg });
  config = cfg;
  $('coinCountRow').style.display = cfg.coin ? 'flex' : 'none';
  $('watchSourceRow').style.display = cfg.watch ? 'flex' : 'none';
  $('coinSourceRow').style.display = cfg.coin ? 'flex' : 'none';
}

let expAutoRefreshing = false;

async function refresh() {
  const s = await chrome.runtime.sendMessage({ type: 'get-status' });
  if (s && s.config) applyConfigToUI(s.config);
  renderStatus(s);
  renderAccount(s);
  renderCookieHealth(s);
  renderLog(s && s.log);
  renderExp(s && s.expLog);
  renderExpTotal(s && s.expTotal);
  renderCoinBalance(s);

  // 已配置账号时，距上次检查超过 1 小时就静默验证一次 Cookie 是否有效（不弹通知）
  const cs = s && s.cookieStatus;
  const stale = !cs || !cs.lastCheck || (Date.now() - Number(cs.lastCheck) > 60 * 60 * 1000);
  if (s && s.hasCookie && stale && !cookieChecking) {
    cookieChecking = true;
    chrome.runtime.sendMessage({ type: 'check-cookie-status', announce: false })
      .then(() => chrome.runtime.sendMessage({ type: 'get-status' }))
      .then((s2) => { if (s2) renderCookieHealth(s2); })
      .catch(() => {})
      .finally(() => { cookieChecking = false; });
  }

  // 今天还没记录经验且已配置账号时，静默抓一次，保证每天都有对比数据
  if (s && s.hasCookie && !s.expRecordedToday && !expAutoRefreshing) {
    expAutoRefreshing = true;
    chrome.runtime.sendMessage({ type: 'refresh-exp' })
      .then((r) => { if (r && r.ok) return chrome.runtime.sendMessage({ type: 'get-status' }); })
      .then((s2) => { if (s2) { renderExp(s2.expLog); renderExpTotal(s2.expTotal); renderCoinBalance(s2); renderCookieHealth(s2); } })
      .catch(() => {})
      .finally(() => { expAutoRefreshing = false; });
  }
}

toggles.forEach((id) => $(id).addEventListener('change', saveConfig));
$('coinsPerDay').addEventListener('change', saveConfig);
$('watchSource').addEventListener('change', saveConfig);
$('coinSource').addEventListener('change', saveConfig);

async function chooseMode(silent) {
  try {
    await chrome.runtime.sendMessage({ type: 'save-config', config: { silentMode: silent } });
    config = { ...config, silentMode: silent };
    renderMode(config);
    $('modeMsg').innerHTML = silent
      ? '<span class="ok">✓ 已切换为真·无标签页模式，签到时标签栏不会出现</span>'
      : '<span class="ok">✓ 已切换为后台标签模式（安全隔离）</span>';
  } catch (e) {
    $('modeMsg').innerHTML = `<span class="bad">保存失败：${escapeHtml(String(e))}</span>`;
  }
}
$('modeTab').addEventListener('click', () => chooseMode(false));
$('modeSilent').addEventListener('click', () => chooseMode(true));

$('refreshExp').addEventListener('click', async () => {
  const btn = $('refreshExp');
  btn.disabled = true;
  btn.textContent = '刷新中…';
  try {
    const r = await chrome.runtime.sendMessage({ type: 'refresh-exp' });
    if (r && r.ok) {
      $('expBox').insertAdjacentHTML('afterbegin', '<div class="ok" style="margin-bottom:6px;">✓ 已更新今日经验值</div>');
    } else {
      $('expBox').insertAdjacentHTML('afterbegin', `<div class="bad" style="margin-bottom:6px;">${escapeHtml((r && r.error) || '刷新失败')}</div>`);
    }
  } catch (e) {
    $('expBox').insertAdjacentHTML('afterbegin', `<div class="bad" style="margin-bottom:6px;">${escapeHtml(String(e))}</div>`);
  } finally {
    btn.disabled = false;
    btn.textContent = '刷新经验值';
    await refresh();
  }
});

$('checkCookie').addEventListener('click', async () => {
  const btn = $('checkCookie');
  const msg = $('cookieMsg');
  btn.disabled = true;
  btn.textContent = '检查中…';
  msg.innerHTML = '';
  try {
    const r = await chrome.runtime.sendMessage({ type: 'check-cookie-status', announce: true });
    if (r && r.ok) {
      msg.innerHTML = `<span class="ok">✓ Cookie 有效${r.name ? `：${escapeHtml(r.name)}` : ''}</span>`;
    } else {
      msg.innerHTML = `<span class="bad">${escapeHtml((r && r.error) || 'Cookie 已失效')}</span>`;
    }
    await refresh();
  } catch (e) {
    msg.innerHTML = `<span class="bad">${escapeHtml(String(e))}</span>`;
  } finally {
    btn.disabled = false;
    btn.textContent = '检查 Cookie 是否有效';
  }
});

$('testCookie').addEventListener('click', async () => {
  const btn = $('testCookie');
  const msg = $('cookieMsg');
  const raw = $('cookieInput').value;
  btn.disabled = true;
  btn.textContent = '验证中…';
  msg.innerHTML = '';
  try {
    const r = await chrome.runtime.sendMessage({ type: 'test-cookie', cookie: raw });
    if (r && r.ok) {
      const who = `✓ 已保存：${escapeHtml(r.name)}（UID ${r.mid}）`;
      let note = '';
      if (r.switched) {
        note = r.restored
          ? '<br><span style="font-size:11px;">已切换到该账号，并恢复它之前保存的经验/硬币/投币记录</span>'
          : '<br><span style="font-size:11px;">已切换到新账号，经验/硬币记录从零开始</span>';
      }
      if (r.needSign) {
        note += '<br><span style="font-size:11px;">今日任务未完成，正在签到…</span>';
      } else {
        note += '<br><span style="font-size:11px;">今日任务均已完成，无需重复签到</span>';
      }
      msg.innerHTML = `<span class="ok">${who}</span>${note}`;

      // 今日任务未完成时，紧接着发起一次签到（保持消息通道活跃，签到不会被后台休眠中断）
      if (r.needSign) {
        $('status').innerHTML = '<span>签到中…（约 10～30 秒）</span>';
        try {
          const sr = await chrome.runtime.sendMessage({ type: 'run-now' });
          if (sr && sr.summary) {
            $('status').innerHTML = `<span class="${sr.ok ? 'ok' : 'bad'}">${escapeHtml(sr.summary)}</span>`;
          }
        } catch (_) { /* 签到失败由通知与记录体现 */ }
      }
    } else {
      msg.innerHTML = `<span class="bad">${escapeHtml((r && r.error) || '验证失败')}</span>`;
    }
  } catch (e) {
    msg.innerHTML = `<span class="bad">${escapeHtml(String(e))}</span>`;
  } finally {
    btn.disabled = false;
    btn.textContent = '验证并保存';
    await refresh();
  }
});

$('clearCookie').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'clear-cookie' });
  $('cookieInput').value = '';
  $('cookieMsg').innerHTML = '';
  await refresh();
});

$('runNow').addEventListener('click', async () => {
  const btn = $('runNow');
  btn.disabled = true;
  btn.textContent = '签到中…（约 10 秒）';
  try {
    const r = await chrome.runtime.sendMessage({ type: 'run-now' });
    if (r && r.summary) {
      $('status').innerHTML = `<span class="${r.ok ? 'ok' : 'bad'}">${escapeHtml(r.summary)}</span>`;
    } else if (r && r.error) {
      $('status').innerHTML = `<span class="bad">${escapeHtml(r.error)}</span>`;
    }
  } catch (e) {
    $('status').innerHTML = `<span class="bad">${escapeHtml(String(e))}</span>`;
  } finally {
    btn.disabled = false;
    btn.textContent = '立即签到一次';
    await refresh();
  }
});

// 后台签到/换账号写入数据后，弹窗若仍开着就自动刷新显示（经验、硬币、签到状态、账号）
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  const keys = ['lastDate', 'expLog', 'expTotal', 'coinBalance', 'accountName', 'activeMid', 'cookieStatus', 'log'];
  if (keys.some((k) => k in changes)) refresh();
});

refresh();
