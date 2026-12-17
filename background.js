'use strict';

/* B站每日任务自动完成 — 后台服务
 * 支持：签到账号由用户在弹窗提供的 Cookie 指定（可与 Edge 当前登录账号不同）。
 * 实现方式：MV3 中 service worker 的 fetch 禁止手动设置 Cookie 头，因此用
 * declarativeNetRequest 的 session 规则，把指定 Cookie 注入到「本次签到临时标签页」
 * 发出的 api.bilibili.com 请求上；请求本身用 credentials:'omit' 避免带上主账号 Cookie。
 * 规则只对临时标签页生效、用完即删，主账号浏览不受影响。
 */

const BILI_HOME = 'https://www.bilibili.com/';
const ALARM_NAME = 'bili-daily-check';
const COOKIE_RULE_ID = 20261214;
const COOKIE_SILENT_RULE_ID = 20261216; // 静默模式：仅匹配 service worker 自身请求（tabId -1）
const EXP_REWARD_URL = 'https://api.bilibili.com/x/member/web/exp/reward'; // 每日任务完成状态复查（service worker 上下文用，有延迟）
// 注：今日投币经验用 api 域的 x/web-interface/coin/today/exp（见 pageTasks 内局部常量），
// 该域名已被 COOKIE_RULE_ID 覆盖，无需额外的 www 域注入规则。
let silentUnsupported = false; // 当前浏览器若不支持“给自身请求注入Cookie”，记住并回退到标签模式
let silentFallbackNotified = ''; // 每个账号只提醒一次已回退

/* 注入到 api.bilibili.com 请求的头。
 * cookie = 用户粘贴的目标账号 Cookie；
 * origin/referer = B站 POST 接口(heartbeat/share/add/coin/add)的风控校验必需。
 * 在标签模式下请求来自 bilibili 页面，浏览器会自动带这两个头；但静默模式在
 * service worker(tabId -1)里发请求，没有页面来源，JS 又禁止手动设置 Referer/Origin
 * (forbidden header)，所以必须靠 DNR 的 modifyHeaders 在网络层补上，否则 POST
 * 接口会返回 HTML 风控页，导致 res.json() 抛 "Unexpected token '<'"。 */
function biliInjectHeaders(cookieValue) {
  return [
    { header: 'cookie', operation: 'set', value: cookieValue },
    { header: 'origin', operation: 'set', value: 'https://www.bilibili.com' },
    { header: 'referer', operation: 'set', value: 'https://www.bilibili.com/' },
  ];
}

const DEFAULT_CONFIG = {
  enabled: true,
  watch: true,
  share: true,
  coin: true,
  vipExp: true,
  coinsPerDay: 5,
  watchSource: 'fav', // 观看/分享视频来源：fav=收藏夹优先（默认），popular=热门视频优先
  coinSource: 'fav',  // 投币视频来源：fav=收藏夹优先（默认），popular=热门视频优先
  silentMode: false, // false=后台标签模式（安全隔离，默认）；true=真·无标签页模式（更静默）
  notify: true, // 完成任务/异常时是否发系统通知
};

const STORAGE_KEYS = ['config', 'lastDate', 'log', 'coinedBvids', 'coinCounts', 'coinDay', 'coinUsedToday', 'accountCookie', 'accountName', 'expLog', 'expTotal', 'cookieStatus', 'coinBalance', 'activeMid', 'accounts', 'dataOwner', 'lastWatchBvid'];

// 按账号隔离：accountCookie 以外的这些字段都是“账号专属数据”，换账号时要整体切换。
// 顶层仍保存“当前账号”的工作副本（现有读写逻辑不动），accounts[mid] 作为各账号的归档仓库。
const ACCOUNT_DATA_KEYS = ['lastDate', 'log', 'coinedBvids', 'coinCounts', 'coinDay', 'coinUsedToday', 'accountName', 'expLog', 'expTotal', 'cookieStatus', 'coinBalance'];

function todayKey() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

async function getState() {
  const s = await chrome.storage.local.get(STORAGE_KEYS);
  return {
    config: { ...DEFAULT_CONFIG, ...(s.config || {}) },
    lastDate: s.lastDate || '',
    log: Array.isArray(s.log) ? s.log : [],
    coinedBvids: Array.isArray(s.coinedBvids) ? s.coinedBvids : [],
    // coinCounts: { bvid: 已投枚数 }，优先用；旧的 coinedBvids 视为每视频已投 2 枚（兼容）
    coinCounts: (s.coinCounts && typeof s.coinCounts === 'object' && !Array.isArray(s.coinCounts))
      ? s.coinCounts
      : Object.fromEntries((s.coinedBvids || []).map((b) => [b, 2])),
    // 当天已投币总额：跨多次执行硬性封顶，防止重复签到时超额
    coinDay: s.coinDay || '',
    coinUsedToday: Number(s.coinUsedToday) || 0,
    accountCookie: s.accountCookie || '',
    accountName: s.accountName || '',
    expLog: Array.isArray(s.expLog) ? s.expLog : [],
    // 累计经验：从首次记录的经验作为基线，之后每天的 gained 累加进来
    expTotal: (s.expTotal && typeof s.expTotal === 'object') ? s.expTotal : null,
    // Cookie 健康状态：{ state:'ok'|'expired'|'unknown', lastOk, lastCheck, failReason, notifiedDate }
    cookieStatus: (s.cookieStatus && typeof s.cookieStatus === 'object') ? s.cookieStatus : { state: 'unknown' },
    // 硬币余额：{ value: 数字, time: 时间戳, date: 日期 }，在任务全部完成后读取
    coinBalance: (s.coinBalance && typeof s.coinBalance === 'object') ? s.coinBalance : null,
    // 按账号隔离：当前账号 UID 与各账号归档仓库
    activeMid: s.activeMid ? String(s.activeMid) : '',
    accounts: (s.accounts && typeof s.accounts === 'object' && !Array.isArray(s.accounts)) ? s.accounts : {},
    // 当前顶层数据实际归属的账号 { mid, name }。与 accountCookie 解耦：
    // cookie 可能被用户直接换掉，但数据归属要靠这个标记判断，避免误判为"同账号"导致数据不切换。
    dataOwner: (s.dataOwner && typeof s.dataOwner === 'object') ? s.dataOwner : null,
    // 上次自动观看的 bvid：用于真随机抽取时避开，保证"每次不一样"
    lastWatchBvid: s.lastWatchBvid || '',
  };
}

/* ---------- 触发入口 ---------- */

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get(STORAGE_KEYS).then((s) => {
    if (!s.config) chrome.storage.local.set({ config: DEFAULT_CONFIG, log: [], coinedBvids: [] });
  });
  setupAlarm();
  // 扩展更新/重装后立即检查一次（有 Cookie 才检查，避免首次安装就弹"未配置账号"）
  chrome.storage.local.get(['accountCookie']).then((s) => {
    if (s.accountCookie) runDaily(false);
  });
});

chrome.runtime.onStartup.addListener(() => {
  setupAlarm();
  runDaily(false);
});

// Edge 常见行为：关闭窗口但进程后台常驻，此时 onStartup 不触发。
// 每次新开窗口时补一次检查，确保"关掉重开"也能触发当天签到。
chrome.windows.onCreated.addListener(() => {
  setupAlarm();
  chrome.storage.local.get(['accountCookie']).then((s) => {
    if (s.accountCookie) runDaily(false);
  });
});

chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === ALARM_NAME) runDaily(false);
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return;
  switch (msg.type) {
    case 'run-now':
      runDaily(true).then((r) => sendResponse(r)).catch((e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    case 'get-status':
      getState().then((s) => sendResponse({
        config: s.config,
        lastDate: s.lastDate,
        today: todayKey(),
        log: s.log.slice(0, 20),
        hasCookie: !!s.accountCookie,
        accountName: s.accountName,
        activeMid: s.activeMid,
        savedAccounts: Object.keys(s.accounts || {}).length,
        cookieStatus: s.cookieStatus,
        expLog: s.expLog.slice(0, 15),
        expTotal: s.expTotal,
        coinBalance: s.coinBalance,
        // 只有“当天 && 属于当前账号”的记录才算已记录；旧账号残留或无 uid 的老记录都不算，
        // 确保换账号后弹窗会重新抓一次新账号的经验。
        expRecordedToday: s.expLog.some((x) => x && x.date === todayKey()
          && s.activeMid && x.uid && String(x.uid) === s.activeMid),
      })).catch((e) => sendResponse({ error: String(e) }));
      return true;
    case 'refresh-exp':
      // 单独刷新一次经验值（不改签到状态）
      refreshExp().then((r) => sendResponse(r)).catch((e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    case 'check-cookie-status':
      // 轻量验证当前保存的 Cookie 是否有效（不改签到状态），弹窗打开/手动检查时调用
      checkCookieStatus(!!msg.announce)
        .then((r) => sendResponse(r)).catch((e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    case 'save-config':
      getState().then(async (s) => {
        const config = { ...s.config, ...(msg.config || {}) };
        // 切换运行模式时重置静默探测标志，允许重新尝试
        if (msg.config && typeof msg.config.silentMode === 'boolean') silentUnsupported = false;
        await chrome.storage.local.set({ config });
        sendResponse({ ok: true, config });
      }).catch((e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    case 'save-cookie':
      saveCookie(msg.cookie).then((r) => sendResponse(r)).catch((e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    case 'test-cookie':
      testCookie(msg.cookie).then((r) => sendResponse(r)).catch((e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    case 'clear-cookie':
      // 清空当前账号的 Cookie 与工作副本；同时清 activeMid，避免下次配置新账号被误判为换账号。
      // accounts 归档仓库保留，用户以后用同一账号重新验证时可自动恢复历史数据。
      chrome.storage.local.set({
        accountCookie: '', accountName: '', activeMid: '',
        lastDate: '', log: [], coinedBvids: [], coinCounts: {}, coinDay: '', coinUsedToday: 0,
        expLog: [], expTotal: null, cookieStatus: { state: 'unknown' }, coinBalance: null,
      })
        .then(() => sendResponse({ ok: true }))
        .catch((e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    default:
      return false;
  }
});

async function setupAlarm() {
  const existing = await chrome.alarms.get(ALARM_NAME);
  // 每 15 分钟检查一次当天是否签到；若已有旧周期（如 60 分钟）的规则则先清除再重建
  if (existing && existing.periodInMinutes !== 15) {
    await chrome.alarms.clear(ALARM_NAME);
  }
  const cur = await chrome.alarms.get(ALARM_NAME);
  if (!cur) chrome.alarms.create(ALARM_NAME, { periodInMinutes: 15, delayInMinutes: 1 });
}

/* ---------- Cookie 管理 ---------- */

function normalizeCookie(raw) {
  return String(raw || '')
    .replace(/^\s*cookie\s*:\s*/i, '')
    .replace(/[\r\n]+/g, '; ')
    .split(';')
    .map((x) => x.trim())
    .filter(Boolean)
    .join('; ');
}

function parseCookieValue(cookieStr, name) {
  const parts = String(cookieStr || '').split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return '';
}

/* ================= 按账号隔离存储 =================
 * B站 Cookie 的 DedeUserID 即账号 UID。顶层存“当前账号”的工作副本，
 * accounts[uid] 存每个账号各自的归档。换账号时：归档旧的 → 恢复新的（若无则清空）。
 * 这样切回旧账号时，经验曲线/硬币/投币记录/签到日期都能原样恢复。 */

// 从 Cookie 里取 UID（DedeUserID），用作账号仓库的键
function uidFromCookie(cookieStr) {
  return parseCookieValue(cookieStr, 'DedeUserID') || '';
}

// 从当前顶层状态里摘出账号专属数据快照
function snapshotAccount(state) {
  const snap = {};
  for (const k of ACCOUNT_DATA_KEYS) snap[k] = state[k];
  return snap;
}

// 账号专属数据的空初始值（新账号第一次使用时用，避免沿用旧账号数据）
function blankAccountData(name) {
  return {
    lastDate: '', log: [], coinedBvids: [], coinCounts: {}, coinDay: '', coinUsedToday: 0,
    accountName: name || '', expLog: [], expTotal: null,
    cookieStatus: { state: 'unknown' }, coinBalance: null,
  };
}

// 归档当前账号：把顶层账号数据写入 accounts[uid]，并记下这次切换涉及的 uid
async function archiveCurrentAccount(state, uid) {
  if (!uid) return;
  const accounts = { ...(state.accounts || {}) };
  accounts[uid] = snapshotAccount(state);
  await chrome.storage.local.set({ accounts });
}

// 切换账号主流程：uid 变化时，归档旧账号、恢复新账号（无归档则清空）。
// realName 来自服务端 nav，用作新账号显示名；返回是否真的发生了切换。
async function switchAccountIfNeeded(newCookie, newUid, realName) {
  const state = await getState();
  const cookieUid = newUid || uidFromCookie(newCookie);
  const uid = String(cookieUid || '');
  // 旧数据归属优先用 dataOwner（与 cookie 解耦）；老版本升级无 dataOwner 时，
  // 回退到 activeMid → cookie 反推。但注意：若用户已把 cookie 换成新账号，cookie 反推会误判，
  // 此时用昵称对比兜底（存储的旧昵称 != 服务端新昵称 → 说明数据是旧账号的）。
  let oldUid = state.dataOwner && state.dataOwner.mid
    ? String(state.dataOwner.mid)
    : (state.activeMid || '');
  let oldName = state.dataOwner && state.dataOwner.name ? state.dataOwner.name : (state.accountName || '');
  if (!oldUid) oldUid = uidFromCookie(state.accountCookie || '');

  // 没有可用 UID 时不切换（避免误清空数据），只更新当前账号名
  if (!uid) {
    if (realName) await chrome.storage.local.set({ accountName: realName });
    return { switched: false, uid: '' };
  }

  // 判断是否同一账号：昵称是强信号（同平台昵称几乎不会重复），变了就一定是换号。
  // 尤其老版本升级时 uid 是从已被换掉的 cookie 反推的，不可信，必须让昵称优先。
  const nameChanged = oldName && realName && oldName !== realName;
  // uid 是否来自可信标记（dataOwner/activeMid），而非 cookie 反推
  const uidTrusted = !!(state.dataOwner && state.dataOwner.mid) || !!state.activeMid;
  const sameByUid = uidTrusted && oldUid && oldUid === uid && !nameChanged;
  if (sameByUid || (!oldUid && !nameChanged) || (oldUid === uid && !nameChanged)) {
    // 同一账号：仅同步昵称与数据归属标记，不动任何数据
    const patch = { activeMid: uid };
    if (realName && realName !== state.accountName) patch.accountName = realName;
    // 补齐/纠正归属标记，供下次换号正确识别
    if (!state.dataOwner || String(state.dataOwner.mid) !== uid) {
      patch.dataOwner = { mid: uid, name: realName || state.accountName || '' };
    }
    await chrome.storage.local.set(patch);
    return { switched: false, uid };
  }

  // 真正换账号：先归档旧账号（用 uid 或昵称作键），再恢复新账号
  const archiveKey = oldUid || (oldName ? `name:${oldName}` : '');
  if (archiveKey) await archiveCurrentAccount(state, archiveKey);
  const accounts = { ...(state.accounts || {}) };
  const restored = accounts[uid];
  const patch = restored && typeof restored === 'object'
    ? { ...restored }
    : blankAccountData(realName);
  // 关键：移除当天经验记录，强制弹窗/签到用新账号 Cookie 重新抓一次经验。
  // 否则残留的旧账号当天记录会让 expRecordedToday=true 而不刷新，且“只增不减”会挡住新值。
  const today = todayKey();
  if (Array.isArray(patch.expLog) && patch.expLog.some((x) => x && x.date === today)) {
    patch.expLog = patch.expLog.filter((x) => !(x && x.date === today));
    // 累计经验里当天的贡献也一并撤销，避免换号后累计值算进旧账号的经验
    if (patch.expTotal && typeof patch.expTotal === 'object' && patch.expTotal.lastGainedDate === today) {
      const t = { ...patch.expTotal };
      t.totalGained = (Number(t.totalGained) || 0) - (Number(t.lastGained) || 0);
      t.lastGainedDate = '';
      t.lastGained = 0;
      patch.expTotal = t;
    }
  }
  // 显示名以服务端为准（归档里即使有旧昵称也覆盖掉）
  if (realName) patch.accountName = realName;
  patch.activeMid = uid;
  patch.dataOwner = { mid: uid, name: realName || state.accountName || '' };
  await chrome.storage.local.set(patch);
  // 重置静默探测标志：换账号后允许重新探测（不同账号的回退状态不应继承）
  silentUnsupported = false;
  silentFallbackNotified = '';
  return { switched: true, uid, restored: !!(restored && typeof restored === 'object') };
}

// 签到前的轻量一致性检查：若当前 Cookie 的 UID 与 activeMid 不符，自动切换账号。
// 用 Cookie 里的 DedeUserID 做判断，覆盖“用户直接改了 Cookie 没走验证”的情况。
async function ensureAccountSynced() {
  const state = await getState();
  if (!state.accountCookie) return false;
  const uid = uidFromCookie(state.accountCookie);
  if (!uid) return false;
  // 老版本升级：activeMid/dataOwner 为空时，视为当前 cookie 账号的数据，补齐标记即可。
  // 真正的数据切换由 testCookie（带服务端昵称）完成，这里不擅自清空数据。
  if (!state.activeMid && !state.dataOwner) {
    await chrome.storage.local.set({
      activeMid: uid,
      dataOwner: { mid: uid, name: state.accountName || '' },
    });
    return false;
  }
  if (state.activeMid === uid) return false;
  return (await switchAccountIfNeeded(state.accountCookie, uid, state.accountName)).switched;
}

async function saveCookie(raw) {
  const cookie = normalizeCookie(raw);
  if (!cookie) return { ok: false, error: 'Cookie 不能为空' };
  await chrome.storage.local.set({ accountCookie: cookie });
  return { ok: true, length: cookie.length };
}

/* 把复查结果整理成今日任务完成状态（与 account home 页面一致）。
 * coinExp 优先用实时接口的值（无延迟），避免 exp/reward.coins 延迟误判投币未完成。 */
function taskCompletion(reward, todayCoinExp) {
  if (!reward || reward.code !== 0 || !reward.data) return null;
  const d = reward.data;
  return {
    login: !!d.login,
    watch: !!d.watch,
    share: !!d.share,
    coinExp: (typeof todayCoinExp === 'number') ? todayCoinExp : (Number(d.coins) || 0),
  };
}

/* 结合用户开启的任务和复查状态，判断今天是否还需要签到。
 * 读不到复查结果时保守地跑一次，宁可多做不可漏做。 */
function needSignIn(completion, config) {
  if (!completion) return true;
  if (config.watch && !completion.watch) return true;
  if (config.share && !completion.share) return true;
  if (config.coin && completion.coinExp <= 0) return true;
  return false;
}

/* 验证 Cookie 是否登录、是哪个账号。复用临时标签页 + DNR 注入，不碰主账号。
 * 换账号时会切换账号数据、刷新经验/硬币，并按今日任务完成情况决定是否自动签到。 */
async function testCookie(raw) {
  const cookie = normalizeCookie(raw);
  if (!cookie) return { ok: false, error: 'Cookie 不能为空' };
  try {
    const data = await withInjectedCookie(cookie, async () => {
      const navRes = await fetch('https://api.bilibili.com/x/web-interface/nav', { credentials: 'omit' });
      const nav = await navRes.json();
      let reward = null;
      let todayCoinExp = null;
      if (nav && nav.code === 0 && nav.data && nav.data.isLogin) {
        try {
          const rwRes = await fetch('https://api.bilibili.com/x/member/web/exp/reward', { credentials: 'omit' });
          reward = await rwRes.json();
        } catch (_) { /* 复查失败不影响登录判定 */ }
        // 硬币流水（精确、无延迟）：统计今天日期的投币支出，换算成经验(每币10)
        try {
          const d = new Date();
          const p = (n) => String(n).padStart(2, '0');
          const today = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
          const lgRes = await fetch('https://api.bilibili.com/x/member/web/coin/log', { credentials: 'omit' });
          const lg = await lgRes.json();
          if (lg && lg.code === 0 && lg.data && Array.isArray(lg.data.list)) {
            let coins = 0;
            for (const it of lg.data.list) {
              if (!it || typeof it.time !== 'string' || typeof it.delta !== 'number') continue;
              if (it.time.slice(0, 10) !== today || it.delta >= 0) continue;
              if (!/打赏|投币/.test(it.reason || '')) continue;
              coins += Math.round(-it.delta);
            }
            todayCoinExp = Math.max(0, coins) * 10;
          }
        } catch (_) { /* 流水失败则用 reward.coins */ }
      }
      return { nav, reward, todayCoinExp };
    });
    const nav = data && data.nav;
    if (!nav || nav.code !== 0 || !nav.data || !nav.data.isLogin) {
      return { ok: false, error: 'Cookie 无效或已过期，请在目标账号重新获取' };
    }
    const name = nav.data.uname || '';
    const mid = String(nav.data.mid || '');

    // 账号切换：归档旧账号 → 恢复新账号（无归档则新建空数据）
    const sw = await switchAccountIfNeeded(cookie, mid, name);

    // 切换后写入本次验证的 Cookie 与健康状态（用新账号的 notifiedDate）
    const prev = (await getState()).cookieStatus || {};
    await chrome.storage.local.set({
      accountCookie: cookie,
      cookieStatus: { state: 'ok', lastOk: Date.now(), lastCheck: Date.now(), failReason: '', notifiedDate: prev.notifiedDate || '' },
    });

    // 刷新新账号的经验/硬币显示（用刚保存的 Cookie）
    let refreshed = false;
    try { const r = await refreshExp(); refreshed = !!(r && r.ok); } catch (_) { /* 忽略 */ }

    // 按今日任务完成情况决定是否需要自动签到（由弹窗紧接着发起 run-now，
    // 避免在消息响应后 fire-and-forget 被 MV3 service worker 休眠中断）
    const cfg = (await getState()).config;
    const completion = taskCompletion(data.reward, data.todayCoinExp);
    const needSign = needSignIn(completion, cfg);

    return {
      ok: true, name, mid,
      switched: sw.switched, restored: sw.restored,
      needSign, completion, refreshed,
    };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

/* ---------- 主流程 ---------- */

let running = false;

/* 统一加锁入口：必须在第一个 await 之前抢锁。
 * 启动 / 开新窗口 / 定时器等多个触发入口可能同时调用 runDaily，
 * 若锁设置太晚，并发流程会各开一个标签页，且共用同一 DNR 规则 ID 互相覆盖/删除，
 * 导致 Cookie 注入失效、任务失败（表现为弹多个窗口、任务没做但经验/硬币却更新）。 */
async function runDaily(force) {
  if (running) return { ok: false, error: '签到正在进行中' };
  running = true;
  try {
    return await doRunDaily(force);
  } finally {
    running = false;
  }
}

async function doRunDaily(force) {
  // 签到前先确认当前 Cookie 与账号数据一致（防止绕过验证直接换 Cookie 导致数据串号）
  const switched = await ensureAccountSynced();
  if (switched) await notify('已切换到新账号', '检测到签到账号变更，已加载该账号的经验/硬币/投币记录。');
  let state = await getState();
  if (!state.config.enabled && !force) return { ok: false, skipped: '自动签到已关闭' };

  const today = todayKey();
  if (!force && state.lastDate === today) return { ok: true, skipped: '今天已经签到过了' };

  // 一次性迁移：老版本今天已签到但没有"当日投币额度"记录时，视为今天已投满，
  // 防止本次升级后手动签到把当天的币又投一遍。仅在新字段从未记录过(coinDay 为空)时执行。
  if (!state.coinDay && state.lastDate === today) {
    const dailyTarget = Math.max(1, Math.min(5, Number(state.config.coinsPerDay) || 5));
    await chrome.storage.local.set({ coinDay: today, coinUsedToday: dailyTarget });
    state.coinDay = today;
    state.coinUsedToday = dailyTarget;
  }

  if (!state.accountCookie) {
    const reason = '还没有配置签到账号的 Cookie，请在扩展弹窗里粘贴并验证';
    await appendLog({ time: Date.now(), ok: false, message: reason });
    await notify('B站签到：未配置账号', reason);
    return { ok: false, error: reason };
  }
  const csrf = parseCookieValue(state.accountCookie, 'bili_jct');
  if (!csrf) {
    const reason = 'Cookie 中缺少 bili_jct（CSRF），请粘贴完整 Cookie 串';
    await appendLog({ time: Date.now(), ok: false, message: reason });
    await notify('B站签到：Cookie 不完整', reason);
    return { ok: false, error: reason };
  }

  try {
    const result = await withInjectedCookie(
      state.accountCookie,
      pageTasks,
      [{ config: state.config, csrf, buvid3: parseCookieValue(state.accountCookie, 'buvid3') || '', coinCounts: state.coinCounts, coinDay: state.coinDay, coinUsedToday: state.coinUsedToday, lastWatchBvid: state.lastWatchBvid }]
    );
    if (!result) throw new Error('页面脚本未返回结果');

    // 合并投币枚数记录（{bvid: 已投枚数}），并同步维护旧的 coinedBvids 兼容字段
    const updatedCounts = (result.coinCounts && typeof result.coinCounts === 'object') ? result.coinCounts : state.coinCounts;
    const coinCounts = { ...state.coinCounts, ...updatedCounts };
    const coinedBvids = Array.from(new Set([
      ...state.coinedBvids,
      ...Object.keys(coinCounts).filter((b) => coinCounts[b] >= 2),
    ]));
    // 当日已投币总额：跨多次执行累计，硬性封顶
    let coinDay = state.coinDay;
    let coinUsedToday = state.coinUsedToday;
    if (typeof result.coinUsed === 'number') {
      coinDay = today;
      coinUsedToday = result.coinUsed;
    }
    await chrome.storage.local.set({ coinDay, coinUsedToday });
    // 记住本次观看的视频，下次真随机抽时避开它，保证"每次不一样"
    if (result.watchBvid) {
      try { await chrome.storage.local.set({ lastWatchBvid: result.watchBvid }); } catch (_) { /* 忽略 */ }
    }
    const entries = (result.results || []).map((r) => ({
      time: Date.now(),
      task: r.task,
      ok: !!r.ok,
      message: r.message || '',
      bvid: r.bvid || '',
    }));
    await commit(state, today, coinedBvids, coinCounts, entries);

    // 记录今天的经验值（签到后读取，含当日增长），带上账号 UID 防止被别的账号记录挡住
    if (result.levelInfo) {
      try { await recordExp(result.levelInfo, state.activeMid); } catch (_) { /* 经验记录失败不影响签到结果 */ }
    }
    // 记录任务全部完成后的硬币余额
    if (typeof result.coinBalance === 'number') {
      try { await recordCoinBalance(result.coinBalance); } catch (_) { /* 余额记录失败不影响签到结果 */ }
    }

    if (result.accountName && result.accountName !== state.accountName) {
      await chrome.storage.local.set({ accountName: result.accountName });
    }

    // 同步 Cookie 健康状态：签到里已做过 nav 检测，直接复用结果，不再额外请求
    {
      const prev = state.cookieStatus || {};
      const now = Date.now();
      if (result.needLogin) {
        const today = todayKey();
        const status = {
          state: 'expired', lastCheck: now, lastOk: prev.lastOk || 0,
          failReason: 'Cookie 已失效，签到未能登录', notifiedDate: prev.notifiedDate || '',
        };
        if (prev.notifiedDate !== today) {
          status.notifiedDate = today;
          await notify('B站 Cookie 已过期', '签到时发现 Cookie 已失效，请打开扩展弹窗重新粘贴并验证。');
        }
        await chrome.storage.local.set({ cookieStatus: status });
      } else {
        await chrome.storage.local.set({
          cookieStatus: { state: 'ok', lastOk: now, lastCheck: now, failReason: '', notifiedDate: prev.notifiedDate || '' },
        });
      }
    }

    // 成功判定：登录检测("login")不算实际任务，否则它几乎总成功、会把全失败的签到误报为"完成"。
    // 以服务端复查(review)为准；无复查时回退到"观看/分享/投币/大会员经验"任一成功。
    const realTasks = entries.filter((e) => ['watch', 'share', 'coin', 'vipExp'].includes(e.task));
    const realOk = realTasks.some((e) => e.ok);
    let ok;
    if (result.review) {
      const rv = result.review;
      ok = !result.risk && !result.needLogin && (rv.login || rv.watch || rv.share || rv.coinExp > 0);
    } else {
      ok = !result.risk && !result.needLogin && realOk;
    }
    const summary = buildSummary(result);
    const allRealOk = realTasks.length > 0 && realTasks.every((e) => e.ok);
    const title = ok ? (allRealOk ? 'B站签到完成' : 'B站签到部分完成') : 'B站签到未成功';
    await notify(title, summary);
    return { ok, summary, result };
  } catch (e) {
    const msg = String((e && e.message) || e);
    await appendLog({ time: Date.now(), ok: false, message: msg });
    await notify('B站签到出错', msg);
    return { ok: false, error: msg };
  } finally {
    running = false;
  }
}

/* 统一入口：根据 silentMode 选择“真·无标签页”或“后台标签”模式。
 * 静默模式若在当前浏览器不可用（自身请求不被 DNR 注入），探测失败会自动回退到标签模式，
 * 保证签到不中断；回退只提醒一次。 */
let cookieQueue = Promise.resolve(); // Cookie 注入操作的全局串行队列

async function withInjectedCookie(cookieValue, func, args = []) {
  // 全局串行锁：所有注入操作（签到/刷经验/查Cookie/验证）必须排队执行。
  // 它们共用同一个 DNR 规则 ID，若并发会互相覆盖/删除注入规则，导致 Cookie 注入失效、
  // 任务失败、弹出多个窗口。用 promise 链把它们串成队列，前一个彻底结束后才开始下一个。
  const run = async () => {
    let silent = false;
    try { silent = !!(await getState()).config.silentMode; } catch (_) { /* 默认标签模式 */ }
    if (silent && !silentUnsupported) {
      const ok = await probeSilent(cookieValue);
      if (ok) {
        try {
          return await withInjectedCookieSilent(cookieValue, func, args);
        } catch (e) {
          // 静默执行途中出错，兜底回退标签模式
          silentUnsupported = true;
        }
      } else {
        silentUnsupported = true;
      }
      // 全局只提醒一次（按账号粒度）
      if (silentUnsupported && silentFallbackNotified !== cookieValue) {
        silentFallbackNotified = cookieValue;
        await notify('静默模式不可用，已自动回退', '当前浏览器不允许后台无标签请求，仍用后台标签完成签到（不影响结果）。');
      }
    }
    return await withInjectedCookieTab(cookieValue, func, args);
  };

  // 接到队列尾部：等待前一个完成（无论成功失败），再执行本次
  const result = cookieQueue.then(run, run);
  // 让队列继续，但不受本次结果影响（本次结果仍由 result 返回）
  cookieQueue = result.catch(() => {});
  return await result;
}

/* 静默模式探测：在 service worker 自身请求上注入 Cookie，调 nav 看是否识别为目标账号。
 * 成功返回 true；失败返回 false（说明该浏览器不允许 DNR 作用于扩展自身请求）。 */
async function probeSilent(cookieValue) {
  let ruleAdded = false;
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [COOKIE_SILENT_RULE_ID],
      addRules: [{
        id: COOKIE_SILENT_RULE_ID,
        priority: 1,
        action: {
          type: 'modifyHeaders',
          requestHeaders: biliInjectHeaders(cookieValue),
        },
        condition: {
          urlFilter: '||api.bilibili.com/',
          resourceTypes: ['xmlhttprequest'],
          tabIds: [-1], // chrome.tabs.TAB_ID_NONE：仅匹配非标签页（service worker 自身）请求
        },
      }],
    });
    ruleAdded = true;
    const res = await fetch('https://api.bilibili.com/x/web-interface/nav', { credentials: 'omit' });
    const nav = await res.json();
    return !!(nav && nav.code === 0 && nav.data && nav.data.isLogin);
  } catch (_) {
    return false;
  } finally {
    if (ruleAdded) {
      try { await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [COOKIE_SILENT_RULE_ID] }); }
      catch (_) { /* 忽略清理失败 */ }
    }
  }
}

/* 静默模式：不开任何标签页，直接在 service worker 上下文执行函数。
 * DNR 规则用 tabIds:[-1] 把 Cookie 只注入到扩展自身发出的 api.bilibili.com 请求，
 * 用户正常浏览的标签页（tabId >= 0）不受影响。 */
async function withInjectedCookieSilent(cookieValue, func, args = []) {
  let ruleAdded = false;
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [COOKIE_SILENT_RULE_ID],
      addRules: [{
        id: COOKIE_SILENT_RULE_ID,
        priority: 1,
        action: {
          type: 'modifyHeaders',
          requestHeaders: biliInjectHeaders(cookieValue),
        },
        condition: {
          urlFilter: '||api.bilibili.com/',
          resourceTypes: ['xmlhttprequest'],
          tabIds: [-1],
        },
      }],
    });
    ruleAdded = true;
    // 直接在 service worker 上下文执行；pageTasks 只用 fetch/sleep，不依赖 document
    return await func(...args);
  } finally {
    if (ruleAdded) {
      try { await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [COOKIE_SILENT_RULE_ID] }); }
      catch (_) { /* 忽略清理失败 */ }
    }
  }
}

/* 标签模式（原实现）：在临时后台标签页里注入 Cookie 并执行函数，规则限定 tabIds 只用一次。 */
async function withInjectedCookieTab(cookieValue, func, args = []) {
  let tabId = null;
  let ruleAdded = false;
  try {
    tabId = await createBackgroundTab();
    await waitForTabLoaded(tabId, 20000);

    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [COOKIE_RULE_ID],
      addRules: [{
        id: COOKIE_RULE_ID,
        priority: 1,
        action: {
          type: 'modifyHeaders',
          requestHeaders: biliInjectHeaders(cookieValue),
        },
        condition: {
          urlFilter: '||api.bilibili.com/',
          resourceTypes: ['xmlhttprequest'],
          tabIds: [tabId],
        },
      }],
    });
    ruleAdded = true;

    const injected = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func,
      args,
    });
    return injected && injected[0] ? injected[0].result : null;
  } finally {
    if (ruleAdded) {
      try { await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [COOKIE_RULE_ID] }); }
      catch (_) { /* 忽略清理失败 */ }
    }
    if (tabId != null) {
      try { await chrome.tabs.remove(tabId); } catch (_) { /* 标签可能已关闭 */ }
    }
  }
}

async function createBackgroundTab() {
  const tab = await chrome.tabs.create({ url: BILI_HOME, active: false });
  return tab.id;
}

function waitForTabLoaded(tabId, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      reject(new Error('B站页面加载超时'));
    }, timeoutMs);

    function onUpdated(id, info) {
      if (id !== tabId) return;
      if (info.status === 'complete') {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        resolve();
      }
    }
    chrome.tabs.onUpdated.addListener(onUpdated);
  });
}

async function commit(state, today, coinedBvids, coinCounts, entries) {
  const log = [...entries, ...state.log].slice(0, 60);
  await chrome.storage.local.set({ lastDate: today, coinedBvids, coinCounts, log });
}

async function appendLog(entry) {
  const s = await getState();
  await chrome.storage.local.set({ log: [entry, ...s.log].slice(0, 60) });
}

/* 记录账号硬币余额快照（任务全部完成后读取）。只保留最新一次的值与查询时间。 */
async function recordCoinBalance(money) {
  if (typeof money !== 'number' || !isFinite(money)) return null;
  const entry = { value: money, time: Date.now(), date: todayKey() };
  await chrome.storage.local.set({ coinBalance: entry });
  return entry;
}

/* 记录某一天的经验值快照：同一天覆盖，保留最近 60 天。
 * 同时计算“相对上一次记录”的经验增量（gained），方便对比。
 * uid 用于区分账号：换账号后当天若残留别的账号记录，直接覆盖，不被“只增不减”挡住。 */
async function recordExp(levelInfo, uid) {
  if (!levelInfo || !levelInfo.currentExp) return null;
  const s = await getState();
  const date = todayKey();
  const log = Array.isArray(s.expLog) ? s.expLog.slice() : [];
  const ownerMid = uid ? String(uid) : (s.activeMid || '');

  // 找到最近一条早于今天、且属于同一账号的记录，用来算增量
  const sameOwner = (x) => !ownerMid || !x.uid || String(x.uid) === ownerMid;
  const prev = log
    .filter((x) => x && x.date && x.date < date && x.currentExp && sameOwner(x))
    .sort((a, b) => (a.date < b.date ? 1 : -1))[0];
  const gained = prev ? levelInfo.currentExp - prev.currentExp : 0;

  const entry = {
    date,
    time: Date.now(),
    level: levelInfo.level,
    currentExp: levelInfo.currentExp,
    nextExp: levelInfo.nextExp,
    gained,
    uid: ownerMid || undefined,
  };
  // 当天记录：属于别的账号、或没有 uid 归属（老数据），都直接覆盖。
  // 只有“确认是当前同账号”的记录才应用“只增不减”（防结算延迟读到偏小值）。
  const idx = log.findIndex((x) => x && x.date === date);
  const existing = idx >= 0 ? log[idx] : null;
  const existingBelongsToMe = existing && ownerMid && existing.uid && String(existing.uid) === ownerMid;
  if (existingBelongsToMe && Number(existing.currentExp) > Number(entry.currentExp)) {
    return existing;
  }
  if (idx >= 0) log[idx] = entry; else log.unshift(entry);
  log.sort((a, b) => (a.date < b.date ? 1 : -1));

  // 累计经验：直接复用上面算出的 gained，不重新做差分计算
  const total = buildExpTotal(s.expTotal, date, gained, levelInfo.currentExp, log);
  await chrome.storage.local.set({ expLog: log.slice(0, 60), expTotal: total });
  return entry;
}

/* 累计经验：从首次记录的经验作为基线，把每天的 gained 累加。
 * 同一天多次刷新（覆盖记录）时用差值替换当天贡献，避免重复累加。
 * 首次初始化时若已有 expLog 历史，用最早一条做基线并累加历史 gained，便于老用户追溯。 */
function buildExpTotal(prevTotal, date, gained, currentExp, log) {
  if (prevTotal && typeof prevTotal === 'object') {
    const t = { ...prevTotal };
    const tg = Number(t.totalGained) || 0;
    const lg = Number(t.lastGained) || 0;
    t.totalGained = t.lastGainedDate === date ? tg - lg + gained : tg + gained;
    t.lastGainedDate = date;
    t.lastGained = gained;
    return t;
  }
  const sorted = (log || []).slice().sort((a, b) => (a.date < b.date ? -1 : 1));
  const earliest = sorted[0];
  const startExp = earliest && earliest.currentExp ? Number(earliest.currentExp) : Number(currentExp);
  const totalGained = sorted.reduce((sum, x) => sum + (Number(x && x.gained) || 0), 0);
  return {
    startExp,
    startDate: earliest ? earliest.date : date,
    totalGained,
    lastGainedDate: date,
    lastGained: gained,
  };
}

/* 单独刷新经验值：用已保存的 Cookie 调 nav，取 level_info 记录（不改签到状态） */
async function refreshExp() {
  const s = await getState();
  if (!s.accountCookie) return { ok: false, error: '尚未配置签到账号 Cookie' };
  try {
    const nav = await withInjectedCookie(s.accountCookie, async () => {
      const res = await fetch('https://api.bilibili.com/x/web-interface/nav', { credentials: 'omit' });
      return await res.json();
    });
    if (!nav || nav.code !== 0 || !nav.data || !nav.data.isLogin) {
      return { ok: false, error: 'Cookie 已失效，请重新粘贴验证' };
    }
    const li = nav.data.level_info || {};
    const entry = await recordExp({
      level: li.current_level || 0,
      currentExp: li.current_exp || 0,
      nextExp: li.next_exp || 0,
    }, nav.data.mid);
    // 硬币余额与经验值同步刷新
    if (typeof nav.data.money === 'number') {
      try { await recordCoinBalance(nav.data.money); } catch (_) { /* 忽略 */ }
    }
    return { ok: true, entry };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

/* 轻量验证当前 Cookie 是否有效，更新 cookieStatus，并在首次发现失效时提醒一次。
 * announce=true 时才允许弹系统通知（弹窗手动检查会传 true）；弹窗打开时的静默检查传 false。 */
async function checkCookieStatus(announce) {
  const s = await getState();
  if (!s.accountCookie) {
    await chrome.storage.local.set({ cookieStatus: { state: 'unknown', lastCheck: Date.now() } });
    return { ok: false, state: 'unknown', error: '尚未配置签到账号 Cookie' };
  }
  let nav;
  try {
    nav = await withInjectedCookie(s.accountCookie, async () => {
      const res = await fetch('https://api.bilibili.com/x/web-interface/nav', { credentials: 'omit' });
      return await res.json();
    });
  } catch (e) {
    return { ok: false, state: s.cookieStatus.state || 'unknown', error: `检查失败：${String(e)}` };
  }
  const loggedIn = !!(nav && nav.code === 0 && nav.data && nav.data.isLogin);
  const now = Date.now();
  const today = todayKey();
  const prev = s.cookieStatus || {};

  if (loggedIn) {
    const status = {
      state: 'ok',
      lastOk: now,
      lastCheck: now,
      failReason: '',
      notifiedDate: prev.notifiedDate || '',
    };
    await chrome.storage.local.set({ cookieStatus: status });
    return { ok: true, state: 'ok', name: nav.data.uname || '' };
  }

  // 失效：判定具体原因，便于用户知道该怎么办
  let failReason = 'Cookie 已失效或已过期';
  if (!nav) failReason = '无法连接 B站，请检查网络';
  else if (nav.code === -101 || nav.code === -400) failReason = '未登录（Cookie 已失效），请重新获取';

  const status = {
    state: 'expired',
    lastCheck: now,
    lastOk: prev.lastOk || 0,
    failReason,
    notifiedDate: prev.notifiedDate || '',
  };
  // 首次发现失效当天提醒一次，避免反复通知轰炸
  if (announce && prev.notifiedDate !== today) {
    status.notifiedDate = today;
    await notify('B站 Cookie 已过期', `${failReason}。打开扩展弹窗重新粘贴并验证即可恢复签到。`);
  }
  await chrome.storage.local.set({ cookieStatus: status });
  return { ok: false, state: 'expired', error: failReason };
}

function buildSummary(result) {
  const parts = [];
  if (result.accountName) parts.push(`账号：${result.accountName}`);
  if (result.needLogin) parts.push('Cookie 已失效，请重新获取');
  for (const r of (result.results || [])) {
    parts.push(`${r.label || r.task}：${r.ok ? '成功' : (r.message || '失败')}`);
  }
  if (result.risk) parts.push('触发风控，请稍后手动重试');
  if (!parts.length) parts.push('没有可执行的任务');
  return parts.join('；');
}

async function notify(title, message) {
  // 用户可在弹窗里关闭通知；关闭后所有签到提醒都不弹
  try {
    const cfg = (await getState()).config;
    if (cfg.notify === false) return;
  } catch (_) { /* 读配置失败时按默认（开启）处理 */ }
  try {
    await chrome.notifications.create({
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icon.png'),
      title,
      message: String(message).slice(0, 200),
    });
  } catch (_) { /* 通知权限被拒时忽略 */ }
}

/* ==================================================================
   以下函数会被序列化后注入到 bilibili.com 页面主世界执行。
   必须自包含，不能引用外部变量；参数通过 args 传入。
   注意：fetch 一律用 credentials:'omit'，避免带上浏览器主账号 Cookie；
   签到身份完全由 DNR 注入的指定 Cookie 决定。
   ================================================================== */
async function pageTasks({ config, csrf, buvid3, coinCounts, coinDay, coinUsedToday, lastWatchBvid }) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const results = [];
  const coinCountsUpdate = {}; // 本次投币后的最新枚数，返回给后台持久化
  const todayKeyLocal = (() => { const d = new Date(); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; })();
  // 当日已投额度：跨多次执行累计，硬性封顶，杜绝重复签到超额
  let usedToday = coinDay === todayKeyLocal ? (Number(coinUsedToday) || 0) : 0;
  let needLogin = false;
  let risk = false;
  let accountName = '';
  let levelInfo = null;
  let coinBalance = null; // 任务全部完成后的账号硬币余额
  let watchBvid = ''; // 本次自动观看的视频，投币时优先照顾

  const VIDEO_VIEW = 'https://api.bilibili.com/x/web-interface/view';
  const HEARTBEAT = 'https://api.bilibili.com/x/click-interface/web/heartbeat';
  const COIN_ADD = 'https://api.bilibili.com/x/web-interface/coin/add';
  const COIN_STATUS = 'https://api.bilibili.com/x/web-interface/archive/coins';
  const FAV_FOLDERS = 'https://api.bilibili.com/x/v3/fav/folder/created/list-all';
  const FAV_RESOURCE = 'https://api.bilibili.com/x/v3/fav/resource/list';
  const POPULAR = 'https://api.bilibili.com/x/web-interface/popular';
  const VIP_EXP_ADD = 'https://api.bilibili.com/x/vip/experience/add';
  const SHARE_ADD = 'https://api.bilibili.com/x/web-interface/share/add';
  const EXP_REWARD = 'https://api.bilibili.com/x/member/web/exp/reward';
  // 今日投币“流水”：逐笔硬币收支，含 time/reason/delta，可精确数出今天投了几枚、投给谁。
  // 这是最可信来源（账号精确、无延迟、能区分视频），优先于任何“经验换算”接口。
  const COIN_LOG = 'https://api.bilibili.com/x/member/web/coin/log';
  // 经验换算接口仅作流水读取失败时的兜底。
  const COIN_EXP_REALTIME = 'https://api.bilibili.com/x/web-interface/coin/today/exp';

  /* 读取“今天已投币数”，返回 { coins, source }。
   * 优先用 coin/log 流水（精确统计今天日期的投币支出），coin/log 成功时它就是真相，
   * 不被经验接口或本地残留抬高。失败才回退经验换算。 */
  async function readTodayCoins() {
    // 来源1：硬币流水（最可信）
    try {
      const r = await getJson(COIN_LOG);
      if (r && r.code === 0 && r.data && Array.isArray(r.data.list)) {
        let coins = 0;
        for (const it of r.data.list) {
          if (!it || typeof it.time !== 'string' || typeof it.delta !== 'number') continue;
          // 只要今天的、投币/打赏造成的支出（delta 为负），累加其绝对值
          if (it.time.slice(0, 10) !== todayKeyLocal) continue;
          if (it.delta >= 0) continue;
          if (!/打赏|投币/.test(it.reason || '')) continue;
          coins += Math.round(-it.delta);
        }
        return { coins: Math.max(0, coins), source: 'log' };
      }
    } catch (_) { /* 流水读取失败，回退经验接口 */ }
    // 来源2：经验换算（每币 10 经验）
    try {
      const r = await getJson(COIN_EXP_REALTIME);
      if (r && r.code === 0 && typeof r.data === 'number') {
        return { coins: Math.floor(r.data / 10), source: 'exp' };
      }
    } catch (_) { /* 忽略 */ }
    try {
      const rw = await getJson(EXP_REWARD);
      if (rw && rw.code === 0 && rw.data && typeof rw.data.coins === 'number') {
        return { coins: Math.floor(rw.data.coins / 10), source: 'reward' };
      }
    } catch (_) { /* 忽略 */ }
    // 全部失败：返回 null，调用方改用本地记录兜底（视为“未知”，不擅自清零）
    return { coins: null, source: 'none' };
  }

  /* 大会员每日 10 经验领取。返回同时携带「展示用结果」与「接口原始返回」。
   * 判定要点：code=0 还需 is_grant=true 且 type=0 才是真到账；69198 为今日已领。
   * 无大会员等权限不足会返回其它 code/message，原样保留便于核对。 */
  async function claimVipExp(csrf, buvid3) {
    try {
      const params = { csrf };
      if (buvid3) params.buvid = buvid3;
      const j = await postForm(VIP_EXP_ADD, params);
      const code = j && j.code;
      const message = (j && j.message) || '';
      const data = (j && j.data) || {};
      const raw = { code, message, is_grant: data.is_grant, type: data.type };

      let ok = false;
      let detail;
      if (code === 0 && data.is_grant === true) {
        ok = true;
        detail = data.type === 0 ? '已领取 +10 经验' : `已受理，经验稍后发放（type ${data.type}）`;
      } else if (code === 69198) {
        ok = true;
        detail = '今日已领取';
      } else {
        detail = `${message || '领取失败'}（code ${code}）`;
      }
      return { result: { task: 'vipExp', label: '大会员领经验', ok, message: detail, raw }, raw };
    } catch (e) {
      const raw = { error: String(e) };
      return { result: { task: 'vipExp', label: '大会员领经验', ok: false, message: String(e), raw }, raw };
    }
  }

  // 解析响应：B站风控拦截时返回 HTML 页面（<!DOCTYPE...），直接 res.json() 会报
  // "Unexpected token '<'"，看不出真实原因。这里先识别并给出明确提示。
  async function parseBiliJson(res) {
    const ct = (res.headers && res.headers.get) ? (res.headers.get('content-type') || '') : '';
    if (!/json/i.test(ct)) {
      const text = await res.text();
      throw new Error(`接口返回非JSON（HTTP ${res.status}，可能触发风控或缺少来源头）：${text.slice(0, 60).replace(/\s+/g, ' ')}`);
    }
    return await res.json();
  }

  async function getJson(url) {
    const res = await fetch(url, { credentials: 'omit' });
    return await parseBiliJson(res);
  }

  async function postForm(url, params) {
    const body = new URLSearchParams();
    Object.keys(params).forEach((k) => body.append(k, params[k]));
    const res = await fetch(url, {
      method: 'POST',
      credentials: 'omit',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    return await parseBiliJson(res);
  }

  function check(j) {
    if (!j) return { ok: false, message: '接口无响应' };
    if (j.code === -352 || j.code === -509) {
      risk = true;
      return { ok: false, message: `触发风控（code ${j.code}）` };
    }
    if (j.code === 0) return { ok: true, message: j.message || '成功' };
    // 71000 = 今日已分享过（重复分享）。服务端明确表示任务已完成，按成功处理，
    // 避免日志显示成"重复分享（code 71000）"让人误以为分享失败。
    if (j.code === 71000) return { ok: true, message: '今日已分享过（完成）', code: j.code };
    const hints = {
      '-400': '请求错误（参数或Cookie异常）',
      '-403': '账号异常，请检查登录态',
      '-104': '硬币不足',
      '34002': '不能给自己的视频投币',
      '34003': '非法投币数量',
      '34004': '投币间隔太短，请稍后重试',
      '34005': '超过当日投币上限',
    };
    const detail = hints[j.code] ? `：${hints[j.code]}` : '';
    return { ok: false, message: `${j.message || '失败'}${detail}（code ${j.code}）`, code: j.code };
  }

  try {
    /* 1. 登录检测：确认注入的 Cookie 有效，并记录账号昵称 */
    const nav = await getJson('https://api.bilibili.com/x/web-interface/nav');
    if (!nav || nav.code !== 0 || !nav.data || !nav.data.isLogin) {
      needLogin = true;
      results.push({ task: 'login', label: '登录检测', ok: false, message: 'Cookie 无效或已过期，请重新获取' });
      return { results, needLogin: true, risk: false, coinCounts: {}, coinUsed: usedToday, accountName: '', levelInfo: null, coinBalance: null };
    }
    const mid = nav.data.mid;
    accountName = nav.data.uname || '';
    const li = nav.data.level_info || {};
    levelInfo = {
      level: li.current_level || 0,
      currentExp: li.current_exp || 0,
      nextExp: li.next_exp || 0,
    };
    results.push({ task: 'login', label: '账号', ok: true, message: accountName || `UID ${mid}` });

    /* 2. 分别收集「收藏夹视频」和「热门视频」两套池。
     * 收藏夹翻页拉全（上限 400）；热门按页拉取。观看/投币按各自配置选主池+另一池兜底。 */
    const MAX_FAV_VIDEOS = 400;
    const favVideos = [];
    const seenBvid = new Set();
    try {
      const folders = await getJson(`${FAV_FOLDERS}?up_mid=${mid}&jsonp=jsonp`);
      const list = (folders && folders.data && folders.data.list) || [];
      const fids = list.map((f) => f.id).filter(Boolean);
      for (const fid of fids) {
        if (favVideos.length >= MAX_FAV_VIDEOS) break;
        let pn = 1;
        const ps = 40;
        for (let page = 0; page < 30 && favVideos.length < MAX_FAV_VIDEOS; page++) {
          const r = await getJson(`${FAV_RESOURCE}?media_id=${fid}&pn=${pn}&ps=${ps}&platform=web&jsonp=jsonp`);
          const data = (r && r.data) || {};
          const medias = data.medias || [];
          if (!medias.length) break;
          medias.forEach((m) => {
            if (m && m.bvid && !seenBvid.has(m.bvid) && favVideos.length < MAX_FAV_VIDEOS) {
              seenBvid.add(m.bvid);
              favVideos.push({
                bvid: m.bvid, aid: m.id, cid: m.cid,
                duration: m.duration || 300, title: m.title || '', fromFav: true,
                ownerMid: (m.owner && m.owner.mid) ? String(m.owner.mid) : '',
              });
            }
          });
          const count = Number(data.count) || 0;
          if (!count || pn * ps >= count) break;
          pn++;
          await sleep(200);
        }
        await sleep(200);
      }
    } catch (_) { /* 收藏夹读取失败：用热门兜底 */ }

    // 热门视频池：默认拉两页(约40个)，足够轮换。热门每天更新，天然每次不同。
    const popularVideos = [];
    try {
      for (let pn = 1; pn <= 2; pn++) {
        const pop = await getJson(`${POPULAR}?ps=20&pn=${pn}`);
        const list = (pop && pop.data && pop.data.list) || [];
        for (const v of list) {
          if (!v.bvid || seenBvid.has(v.bvid)) continue;
          seenBvid.add(v.bvid);
          popularVideos.push({
            bvid: v.bvid, aid: v.aid, cid: v.cid || 0,
            duration: v.duration || 300, title: v.title || '', fromFav: false, ownerMid: '',
          });
        }
        if (!list.length) break;
      }
    } catch (_) { /* 热门读取失败：用收藏夹兜底 */ }

    // 真随机打乱一个视频池（原地），并把上次看过的挪到队尾保证"每次不一样"
    function shuffleVideos(list) {
      const a = list.slice();
      for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        const tmp = a[i]; a[i] = a[j]; a[j] = tmp;
      }
      if (lastWatchBvid && a.length > 1) {
        const idx = a.findIndex((v) => v.bvid === lastWatchBvid);
        if (idx >= 0) {
          const last = a[a.length - 1]; a[a.length - 1] = a[idx]; a[idx] = last;
        }
      }
      return a;
    }

    // 校验视频有效性（view 接口），补齐 aid/cid/ownerMid，过滤失效稿件。limit=0 表示全部。
    async function validateVideos(list, limit) {
      const src = limit > 0 ? list.slice(0, limit) : list.slice();
      const out = [];
      for (let i = 0; i < src.length; i += 6) {
        const batch = src.slice(i, i + 6);
        const res = await Promise.all(batch.map(async (v) => {
          try {
            const info = await getJson(`${VIDEO_VIEW}?bvid=${encodeURIComponent(v.bvid)}`);
            const okInfo = info && info.code === 0 && info.data && info.data.bvid;
            const stateOk = okInfo && (info.data.state === undefined || info.data.state === 0);
            const ownerMid = (info && info.data && info.data.owner && info.data.owner.mid)
              ? String(info.data.owner.mid) : (v.ownerMid || '');
            return stateOk ? { ...v, aid: v.aid || info.data.aid, cid: v.cid || info.data.cid, ownerMid } : null;
          } catch (_) { return null; }
        }));
        out.push(...res);
        await sleep(150);
      }
      return out.filter(Boolean);
    }

    // 观看池：按配置选主池，校验前一批；主池不可用则用另一池兜底。
    const watchPreferPopular = config.watchSource === 'popular';
    const primaryWatch = shuffleVideos(watchPreferPopular ? popularVideos : favVideos);
    const fallbackWatch = shuffleVideos(watchPreferPopular ? favVideos : popularVideos);
    let videos = await validateVideos(primaryWatch, 60);
    if (!videos.length) videos = await validateVideos(fallbackWatch, 60);

    if (!videos.length) {
      results.push({ task: 'videos', label: '获取视频', ok: false, message: '无法获取收藏夹或热门视频' });
      return { results, needLogin: false, risk: false, coinCounts: {}, coinUsed: usedToday, accountName, levelInfo, coinBalance };
    }

    // 投币池：按 coinSource 选主池，校验后取全部（不只前一批）。
    // 校验会过滤失效稿件并带回 ownerMid，从根上避免 34002(自己的视频)/10003(失效稿件)。
    const coinPreferPopular = config.coinSource === 'popular';
    const primaryCoin = shuffleVideos(coinPreferPopular ? popularVideos : favVideos);
    const fallbackCoin = shuffleVideos(coinPreferPopular ? favVideos : popularVideos);
    // 校验上限 120：投币最多 5 枚，120 个足够覆盖"前若干已投满"，也避免超大号请求过多。
    let allVideos = await validateVideos(primaryCoin, 120);
    if (!allVideos.length) allVideos = await validateVideos(fallbackCoin, 120);

    /* 3. 观看任务：heartbeat 需要「开始上报」+「进度上报」两次。
     * 优先用收藏夹第一个视频；收藏夹为空则回退到热门视频（videos 已在上面按顺序取好）。 */
    if (config.watch) {
      const v = videos[0];
      if (!v || !v.bvid) {
        results.push({ task: 'watch', label: '观看视频', ok: false, message: '没有可用的收藏视频，跳过观看' });
      } else {
      watchBvid = v.bvid;
      const title = v.title || v.bvid;
      const source = v.fromFav ? '收藏夹' : '热门';
      const startTs = Math.floor(Date.now() / 1000);
      const base = {
        bvid: v.bvid,
        cid: v.cid,
        mid: mid,
        csrf: csrf,
        start_ts: startTs,
        type: 3,
        dt: 2,
        play_type: 3,
      };
      // 若未取到 aid，补查一次
      let aid = v.aid;
      if (!aid) {
        try {
          const info = await getJson(`${VIDEO_VIEW}?bvid=${v.bvid}`);
          aid = info && info.data && info.data.aid;
        } catch (_) { /* 忽略 */ }
      }
      try {
        // 第一次：打开视频（进度 0）
        await postForm(HEARTBEAT, { ...base, aid, played_time: 0, realtime: 0, real_played_time: 0, play_type: 1 });
        await sleep(2000);
        // 第二次：上报观看进度（播放几秒，触发每日观看任务结算）
        const played = Math.max(1, Math.min(15, v.duration || 15));
        const j = await postForm(HEARTBEAT, {
          ...base,
          aid,
          played_time: played,
          realtime: played,
          real_played_time: played,
        });
        results.push({ task: 'watch', label: `观看${source}《${title}》`, bvid: v.bvid, ...check(j) });
      } catch (e) {
        results.push({ task: 'watch', label: '观看视频', ok: false, message: String(e) });
      }
      await sleep(1200);
      }
    }

    /* 3.5 大会员每日 10 经验（专属等级加速包）：观看后尝试领取。
     * 无大会员时接口会返回权限类提示，原样记录便于核对。 */
    if (config.vipExp) {
      const claimed = await claimVipExp(csrf, buvid3);
      results.push(claimed.result);
      await sleep(800);
    }

    /* 3.8 分享任务：按 BiliBiliToolPro 的实测参数，网页端 share/add 可拿 +5 经验。
     * 参数 aid/csrf/eab_x/ramval/source/ga 缺一不可（尤其 source=web_normal）。 */
    if (config.share) {
      // 分享取池子里另一个视频，避免和观看总是同一个；只有 1 个视频时才退回 videos[0]
      const v = videos.length > 1 ? videos[1] : videos[0];
      if (!v || !v.bvid) {
        results.push({ task: 'share', label: '分享视频', ok: false, message: '没有可用的收藏视频，跳过分享' });
        await sleep(200);
      } else {
      let aid = v.aid;
      if (!aid) {
        try {
          const info = await getJson(`${VIDEO_VIEW}?bvid=${v.bvid}`);
          aid = info && info.data && info.data.aid;
        } catch (_) { /* 忽略 */ }
      }
      if (aid) {
        try {
          const j = await postForm(SHARE_ADD, {
            aid,
            csrf,
            eab_x: 1,
            ramval: 14,
            source: 'web_normal',
            ga: 1,
          });
          results.push({ task: 'share', label: `分享《${v.title || v.bvid}》`, bvid: v.bvid, ...check(j) });
        } catch (e) {
          results.push({ task: 'share', label: '分享视频', ok: false, message: String(e) });
        }
        await sleep(1200);
      } else {
        results.push({ task: 'share', label: '分享视频', ok: false, message: '取不到视频 aid，跳过分享' });
      }
      }
    }

    /* 4. 投币任务
     * 规则：每个视频最多 2 枚；先补齐只投了 1 枚的，再看新视频。
     * 自动观看的视频若未投满 2 枚，优先给它投币。
     * 【关键】今日已投额度以服务端 exp/reward 的投币经验为准（每币 +10 经验），
     * 本地 coinUsedToday 仅兜底。换账号/升级导致本地记录丢失时，若只看本地会重复投满。 */
    if (config.coin) {
      const target = Math.max(1, Math.min(5, Number(config.coinsPerDay) || 5));

      // 读服务端今日已投币数。优先用硬币流水（精确、无延迟、账号准确）。
      // 流水成功时它就是真相：直接采用，不被可能错误的本地残留/经验接口抬高。
      const todayCoins = await readTodayCoins();
      let serverUsed = todayCoins.coins == null ? null : Math.min(target, todayCoins.coins);
      if (todayCoins.source === 'log') {
        usedToday = serverUsed; // 精确流水为准
      } else if (serverUsed != null) {
        usedToday = Math.max(usedToday, serverUsed); // 经验接口兜底：保守取大
      }
      // 若 serverUsed 为 null（全部接口失败），沿用本地 usedToday 兜底

      const remaining = Math.max(0, target - usedToday);
      // 投币诊断：明确显示今日已投来源、本次计划投几枚，方便核对"为什么只投了 N 枚"
      results.push({
        task: 'coin-diag', label: '投币诊断', ok: true,
        message: `目标${target} 今日已投${usedToday}(来源:${todayCoins.source} 流水${todayCoins.coins == null ? '读取失败' : todayCoins.coins}) 本轮计划投${remaining}`,
      });
      if (remaining <= 0) {
        results.push({
          task: 'coin', label: '投币', ok: true,
          message: `今日投币任务已完成（${todayCoins.source === 'log' ? '硬币流水' : '服务端记录'}显示已投 ${usedToday} 枚），本轮跳过`,
        });
      } else {
        const localCounts = coinCounts || {};
        // 投币候选来源 = 全部收藏视频(allVideos)，不只是校验过的前一批：
        // 前一批的若干个往往已投满2币，必须扩大范围才能找到还能投的视频。
        // 过滤掉自己上传的视频：B站禁止给自己投币（code 34002）。
        const myMid = String(mid || '');
        const others = allVideos.filter((v) => !v.ownerMid || (myMid && v.ownerMid !== myMid));
        // 观看视频优先：把本次观看的视频（若不是自己的）提到候选首位，确保先给它补全投币。
        const watchIdx = others.findIndex((v) => v.bvid === watchBvid);
        if (watchIdx > 0) {
          const wv = others.splice(watchIdx, 1)[0];
          others.unshift(wv);
        }
        // 用本地 coinCounts 预排序：本地未记满(<2)的优先查询，减少查询数的同时不漏掉可投视频。
        // 最多查 120 个，足够覆盖正常收藏规模，同时避免超大号请求过多。
        const candidates = others.slice(0, 120);
        candidates.sort((a, b) => (Number(localCounts[a.bvid]) || 0) - (Number(localCounts[b.bvid]) || 0));

        // 并发查询候选视频当前已投币数（分批并发，避免逐个查太慢）。
        // 以 B站实时 archive/coins 为准（历史累计值），本地 coinCounts 仅在查询失败时兜底。
        const enriched = [];
        for (let i = 0; i < candidates.length; i += 6) {
          const batch = candidates.slice(i, i + 6);
          const res = await Promise.all(batch.map(async (v) => {
            let already = null;
            try {
              const st = await getJson(`${COIN_STATUS}?bvid=${encodeURIComponent(v.bvid)}`);
              if (st && st.code === 0 && st.data) already = Number(st.data.multiply) || 0;
            } catch (_) { /* 查询失败用本地记录兜底 */ }
            if (already == null) already = Number(localCounts[v.bvid]) || 0;
            return { ...v, already };
          }));
          enriched.push(...res);
          await sleep(200);
        }

        // 计算待投数并排序：观看视频优先 > 已投1枚补齐 > 已投多的优先 > 未投
        const pending = enriched
          .map((v) => ({ ...v, need: Math.max(0, 2 - v.already) }))
          .filter((v) => v.need > 0);

        // 诊断：显示候选/待投数量，定位"计划投N枚却没投"是否因可投视频不足
        const dist = { 0: 0, 1: 0, 2: 0 };
        enriched.forEach((v) => { const k = Math.min(2, Math.max(0, v.already | 0)); dist[k] = (dist[k] || 0) + 1; });
        results.push({
          task: 'coin-diag', label: '投币候选诊断', ok: true,
          message: `候选${enriched.length} 已投分布[0枚:${dist[0]} 1枚:${dist[1]} 2枚:${dist[2]}] 待投${pending.length} 本轮额度${remaining}`,
        });
        pending.sort((a, b) => {
          if (a.bvid === watchBvid && b.bvid !== watchBvid) return -1;
          if (b.bvid === watchBvid && a.bvid !== watchBvid) return 1;
          // 已投1枚（需补1枚）优先于完全未投（需投2枚）
          if (a.already !== b.already) return b.already - a.already;
          return 0;
        });

        let left = remaining;
        for (const v of pending) {
          if (left <= 0) break;
          const coins = Math.min(v.need, left);
          try {
            // multiply = 本次投币数量（上限2）
            const j = await postForm(COIN_ADD, {
              bvid: v.bvid,
              multiply: coins,
              select_like: 0,
              csrf,
            });
            const c = check(j);
            const tag = v.bvid === watchBvid ? '观看视频' : (v.already === 1 ? '补齐' : '新投');
            results.push({ task: 'coin', label: `${tag}投币×${coins}`, bvid: v.bvid, ...c });
            if (c.ok) {
              left -= coins;
              usedToday += coins;
              coinCountsUpdate[v.bvid] = v.already + coins;
            } else if (c.code === 34002) {
              // 给自己的视频投币：记下 ownerMid，后续直接过滤，不写进 coinCounts
              // （coinCounts 表示"已投枚数"，把自己的视频记成 2 是错误标记，会污染判断）
              if (v.ownerMid) coinCountsUpdate[v.bvid] = v.already;
            } else if (c.code === -7 || c.code === 34005 || c.code === 34003) {
              // 重复/超上限/非法数量：按已投满处理，避免下次再试
              coinCountsUpdate[v.bvid] = 2;
            }
          } catch (e) {
            results.push({ task: 'coin', label: '投币', bvid: v.bvid, ok: false, message: String(e) });
          }
          await sleep(1300);
        }
      }
    }
  } catch (e) {
    results.push({ task: 'fatal', label: '执行异常', ok: false, message: String(e) });
  }

  // 经验值要在所有任务执行完成后再读一次：开头的 nav 是任务前的旧值，
  // 直接用它会少算当天新获得的经验（表现为"自动记的比我手动刷新的少"）。
  if (!needLogin) {
    await sleep(2500); // 给 B站 经验结算留一点时间
    try {
      const finalNav = await getJson('https://api.bilibili.com/x/web-interface/nav');
      if (finalNav && finalNav.code === 0 && finalNav.data) {
        // 硬币余额与经验值同一时机读取（任务全部完成后），取当前真实值
        if (typeof finalNav.data.money === 'number') coinBalance = finalNav.data.money;
        const fli = finalNav.data.level_info;
        if (fli) {
          const fresh = {
            level: fli.current_level || 0,
            currentExp: fli.current_exp || 0,
            nextExp: fli.next_exp || 0,
          };
          // 经验值只增不减：仅在读到更大（或相等）的值时更新，避免结算延迟反而把值改小
          if (fresh.currentExp >= (levelInfo ? levelInfo.currentExp : 0)) levelInfo = fresh;
        }
      }
    } catch (_) { /* 重读失败则沿用任务前读到的值 */ }
  }

  // 复查：参考 BiliBiliToolPro，全部任务后用 exp/reward 读服务端真实完成状态，
  // 让用户清楚知道登录/观看/分享/投币到底哪些结算了（避免"接口说成功但没经验"的困惑）。
  let review = null;
  if (!needLogin) {
    try {
      const rw = await getJson(EXP_REWARD);
      if (rw && rw.code === 0 && rw.data) {
        const d = rw.data;
        // exp/reward.coins 有较长结算延迟（可能停在 +20 不动），同时读一次硬币流水，
        // 把"真实今日投币枚数"一起显示出来，避免把延迟的复查值误认为实际只投了 2 枚。
        let realCoins = null;
        try {
          const tc = await readTodayCoins();
          if (tc && tc.coins != null) realCoins = tc.coins;
        } catch (_) { /* 流水读取失败则只显示复查值 */ }
        review = {
          login: !!d.login,
          watch: !!d.watch,
          share: !!d.share,
          coinExp: Number(d.coins) || 0,
          realCoins,
        };
        const mark = (v) => (v ? '✓' : '✗');
        const coinPart = realCoins != null
          ? `投币复查+${review.coinExp}/流水实投${realCoins}枚`
          : `投币经验+${review.coinExp}`;
        results.push({
          task: 'review',
          label: '复查结果',
          ok: true,
          message: `登录${mark(review.login)} 观看${mark(review.watch)} 分享${mark(review.share)} ${coinPart}`,
        });
      }
    } catch (_) { /* 复查失败不影响签到结果 */ }
  }

  return { results, needLogin, risk, coinCounts: coinCountsUpdate, coinUsed: usedToday, accountName, levelInfo, coinBalance, review, watchBvid };
}
