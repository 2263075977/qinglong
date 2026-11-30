#!/usr/bin/env node
/**
 * cron: 5 8 * * *
 * new Env('AnyRouter 签到');
 *
 * 环境变量:
 *   ANYROUTER_TOKEN      必需。控制台 → 个人设置 → 安全 → 访问令牌，勾选
 *                        profile:read / wallet:read / wallet:write，形如 nap_xxxxxxxx
 *                        （站点 2026-11-29 升级新版 new-api 后已不再接受 session cookie）
 *   ANYROUTER_BASE_URL   可选。主域被 DNS 污染时改 https://c.cspok.cn
 *   ANYROUTER_TURNSTILE  可选。站点开启 turnstile 时签到需携带的 token
 *   ANYROUTER_TIMEOUT_MS 可选。单请求超时(毫秒)，默认 15000
 *
 * 说明:
 *   - 鉴权走 Authorization: Bearer，不再用 Cookie（新版只认 Authorization 头）
 *   - acw_sc__v2 防护校验自动解算
 *   - 站点未开启签到时按「无需签到」正常退出，不误报异常
 *   - 本地自检: node anyrouter.js --selfcheck（不联网、不发通知）
 */

const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const SITE_URL = (process.env.ANYROUTER_BASE_URL?.trim() || 'https://anyrouter.top').replace(/\/+$/, '');
// 旧版 new-api 需要 New-Api-User/Veloera-User/User-id 三个头，新版只认 Authorization，
// 实测（2026-11-30）不带这三个头同样 200；故不再内置任何账号 id
const QUOTA_PER_UNIT = 500000;
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_CHALLENGE_RETRIES = 2;
const TASK_TITLE = 'AnyRouter 自动签到';
const LOG_PREFIX = '[anyrouter]';
const TURNSTILE_TOKEN = process.env.ANYROUTER_TURNSTILE?.trim() || '';

// 实测（2026-11-30）新版 new-api 返回的鉴权失败业务码；判凭证失效只认这组稳定字段，
// 不匹配 message 文案（文案是自由文本、自带 invalid，会污染分流关键词）
const AUTH_CODES = new Set([
  'AUTH_UNAUTHORIZED',
  'AUTH_TOKEN_EXPIRED',
  'AUTH_SESSION_REVOKED',
  'AUTH_USER_DISABLED',
  'AUTH_USER_INVALID',
  'ACCESS_TOKEN_EXPIRED',
  'ACCESS_TOKEN_LEGACY_RETIRED',
]);

// 与青龙 Node-RED 侧「双TG Bot 分流」节点一致
const ALERT_KEYWORDS = '已失效,无效用户,失效,cookie失效,ck失效,登录失效,账号失效,账号过期,重新登录,发生异常,invalid,expired';
// 收口占位文案自身必须不含任何分流关键词
const NOTICE_PLACEHOLDER = '步骤失败(详情见面板日志)';

const TOKEN_SCOPES_HINT = 'profile:read / wallet:read / wallet:write';

class AnyRouterError extends Error {
  constructor(type, message) {
    super(message);
    this.name = 'AnyRouterError';
    this.type = type;
  }
}

// ---------------------------------------------------------------- 文本与脱敏

function matchesAlertRouting(text) {
  const lower = String(text ?? '').toLowerCase();
  const compact = lower.replace(/\s+/g, '');
  return ALERT_KEYWORDS
    .split(',')
    .map(keyword => keyword.trim())
    .filter(Boolean)
    .some(keyword => lower.includes(keyword) || compact.includes(keyword.replace(/\s+/g, '')));
}

// 参照仓库约定：保留前 12 字符 + *** + 末 4 字符；太短只给 ***
function maskToken(value) {
  const text = String(value ?? '').trim();
  if (!text) {
    return '***';
  }
  if (text.length <= 20) {
    return '***';
  }
  return `${text.slice(0, 12)}***${text.slice(-4)}`;
}

function redactSecrets(value) {
  let text = String(value ?? '');
  // {20,} 是刻意的：真实 PAT 令牌体 39 个字符以上；已脱敏形态（前 12 + *** + 末 4）
  // 在 nap_ 之后只剩 15 个字符，不会再被二次脱敏成 ******
  text = text.replace(/\bnap_[A-Za-z0-9_-]{20,}/g, match => maskToken(match));
  text = text.replace(/\beyJ[A-Za-z0-9_-]{8}\.[A-Za-z0-9_.-]{8,}/g, match => `${match.slice(0, 12)}***`);
  text = text.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1***');
  // turnstile token 会随查询串进入错误消息，属用户提供的凭证，同样只留占位
  text = text.replace(/([?&]turnstile=)[^&\s)"']+/gi, '$1***');
  return text;
}

// 外部文本进通知前统一收口：先脱敏，命中分流关键词就换中性占位
function noticeSafe(value) {
  const clean = redactSecrets(value);
  return matchesAlertRouting(clean) ? NOTICE_PLACEHOLDER : clean;
}

function log(message) {
  console.log(`${LOG_PREFIX} ${redactSecrets(message)}`);
}

function logWarn(message) {
  console.warn(`${LOG_PREFIX} ⚠️ ${redactSecrets(message)}`);
}

// ---------------------------------------------------------------- 通知

let sendNotifyWarned = false;

function loadSendNotify() {
  const candidates = [
    path.join(__dirname, 'sendNotify.js'),
    path.join(__dirname, 'notify.js'),
    path.join(process.cwd(), 'sendNotify.js'),
    path.join(process.cwd(), 'function', 'sendNotify.js'),
    path.join('/ql', 'data', 'scripts', 'sendNotify.js'),
    path.join('/ql', 'scripts', 'sendNotify.js'),
  ];
  const tried = [...new Set(candidates)].filter((file) => {
    // 自引用保护：候选里若含脚本自身则跳过
    if (path.resolve(file) === path.resolve(__filename)) {
      return false;
    }
    try {
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  });

  for (const file of tried) {
    try {
      const mod = require(file);
      const fn = typeof mod === 'function'
        ? mod
        : typeof mod?.sendNotify === 'function'
          ? mod.sendNotify
          : typeof mod?.default === 'function'
            ? mod.default
            : null;
      if (fn) {
        return fn;
      }
    } catch (error) {
      logWarn(`加载通知模块失败 ${file}: ${error.message}`);
    }
  }

  if (!sendNotifyWarned) {
    sendNotifyWarned = true;
    logWarn(`未找到青龙通知模块（已尝试 ${new Set(candidates).size} 个候选路径），本次仅输出到面板日志；`
      + '请把 sendNotify.js 放到脚本同目录或 /ql/data/scripts/');
  }
  return null;
}

// 无论发送成功与否，正文都必须进面板日志（旧版只在降级时打印，导致失败原因被静默吃掉）
async function notify(title, content) {
  console.log(`\n${LOG_PREFIX} ─── 通知正文 ───\n${title}\n${redactSecrets(content)}\n${LOG_PREFIX} ────────────────`);
  try {
    const sendNotify = loadSendNotify();
    if (sendNotify) {
      return await Promise.resolve(sendNotify(title, content));
    }
  } catch (error) {
    console.error(`${LOG_PREFIX} ❌ 青龙通知发送失败: ${redactSecrets(error.message)}`);
  }
  return false;
}

// ---------------------------------------------------------------- 数值

function quotaToUsd(quota) {
  const value = Number(quota);
  if (!Number.isFinite(value)) {
    return null;
  }
  return value / QUOTA_PER_UNIT;
}

function formatUsd(amount) {
  if (!Number.isFinite(amount)) {
    return null;
  }
  // 小额度保留 4 位，避免 $0.00 丢精度
  return `$${Math.abs(amount) < 1 ? amount.toFixed(4) : amount.toFixed(2)}`;
}

// 只接受真数字，字符串形态（如 "invalid"）一律拒绝，防止污染通知
function pickReward(data) {
  const raw = data?.data?.quota_awarded ?? data?.data?.reward;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : null;
}

// ---------------------------------------------------------------- HTTP 层

function parseJsonSafe(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function extractMessage(data) {
  return typeof data?.message === 'string' && data.message.trim()
    ? data.message.trim()
    : typeof data?.msg === 'string' && data.msg.trim()
      ? data.msg.trim()
      : typeof data?.error?.message === 'string' && data.error.message.trim()
        ? data.error.message.trim()
        : '';
}

function authCodeOf(data) {
  return typeof data?.code === 'string' ? data.code : '';
}

// 凭证类失败只认 401/403 与稳定业务码；404/422/429 等一律归接口异常
function isAuthFailure(status, data) {
  const code = authCodeOf(data);
  if (code && AUTH_CODES.has(code)) {
    return true;
  }
  return status === 401 || status === 403;
}

function splitSetCookieHeader(header) {
  if (!header) {
    return [];
  }
  return String(header).split(/,(?=\s*[^;,]+=)/).map(value => value.trim()).filter(Boolean);
}

function getSetCookieHeaders(headers) {
  if (typeof headers.getSetCookie === 'function') {
    return headers.getSetCookie();
  }
  return splitSetCookieHeader(headers.get('set-cookie'));
}

function upsertCookie(cookie, name, value) {
  const items = cookie.split(';').map(item => item.trim()).filter(Boolean);
  let found = false;
  const nextItems = items.map((item) => {
    const index = item.indexOf('=');
    if (index <= 0 || item.slice(0, index).trim() !== name) {
      return item;
    }
    found = true;
    return `${name}=${value}`;
  });
  if (!found) {
    nextItems.push(`${name}=${value}`);
  }
  return nextItems.join('; ');
}

function mergeSetCookies(cookie, setCookieHeaders) {
  return setCookieHeaders.reduce((current, header) => {
    const pair = String(header).split(';')[0]?.trim();
    if (!pair) {
      return current;
    }
    const index = pair.indexOf('=');
    if (index <= 0) {
      return current;
    }
    return upsertCookie(current, pair.slice(0, index).trim(), pair.slice(index + 1));
  }, cookie);
}

function isChallengeResponse(response, text) {
  const contentType = response.headers.get('content-type') || '';
  const edgeError = response.headers.get('x-tengine-error') || '';
  return contentType.toLowerCase().includes('text/html')
    && (/var\s+arg1\s*=|acw_sc__v2|cdn_sec_tc|<script/i.test(text) || Boolean(edgeError));
}

function extractScript(html) {
  const match = html.match(/<script[^>]*>([\s\S]*?)<\/script>/i);
  return match ? match[1] : html;
}

function solveAcwScV2Challenge(html) {
  const cookies = [];
  const sandbox = {
    Date,
    RegExp,
    parseInt,
    decodeURIComponent,
    String,
    Math,
    Boolean,
    console: { log() {}, error() {}, warn() {} },
    document: {
      location: { reload() {} },
      set cookie(value) {
        cookies.push(String(value));
      },
      get cookie() {
        return cookies.join('; ');
      },
    },
    window: {},
  };

  sandbox.window = sandbox;
  vm.createContext(sandbox, { codeGeneration: { strings: true, wasm: false } });
  vm.runInContext(extractScript(html), sandbox, { timeout: 3000 });

  const acwPair = cookies
    .map(value => value.split(';')[0])
    .find(value => value.startsWith('acw_sc__v2='));

  return acwPair ? acwPair.slice('acw_sc__v2='.length) : null;
}

function resolveTimeoutMs() {
  const raw = Number(process.env.ANYROUTER_TIMEOUT_MS?.trim());
  if (!Number.isFinite(raw) || raw < 1000) {
    return DEFAULT_TIMEOUT_MS;
  }
  return Math.floor(raw);
}

function buildHeaders(state, extraHeaders = {}) {
  const headers = {
    'Authorization': `Bearer ${state.token}`,
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    'Accept': 'application/json, text/plain, */*',
    'Origin': SITE_URL,
    'Referer': `${SITE_URL}/console/personal`,
    'X-Requested-With': 'XMLHttpRequest',
    ...extraHeaders,
  };

  // cookie 罐只装 acw 防护系列，不再承载鉴权
  if (state.cookie) {
    headers.Cookie = state.cookie;
  }

  return headers;
}

async function requestText(state, requestPath, options = {}) {
  const url = `${SITE_URL}${requestPath}`;
  const timeoutMs = resolveTimeoutMs();
  let lastChallengeError = null;

  for (let attempt = 0; attempt <= MAX_CHALLENGE_RETRIES; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(url, {
        method: options.method || 'GET',
        body: options.body,
        headers: buildHeaders(state, options.headers),
        signal: controller.signal,
      });
      const text = await response.text();
      state.cookie = mergeSetCookies(state.cookie, getSetCookieHeaders(response.headers));

      if (!isChallengeResponse(response, text)) {
        return { response, text };
      }

      try {
        const acwScV2 = solveAcwScV2Challenge(text);
        if (!acwScV2) {
          throw new Error('未生成 acw_sc__v2');
        }
        state.cookie = upsertCookie(state.cookie, 'acw_sc__v2', acwScV2);
        log(`🛡️ 已通过 acw_sc__v2 防护校验(第 ${attempt + 1} 次尝试)`);
        lastChallengeError = null;
      } catch (error) {
        lastChallengeError = error;
        break;
      }
    } catch (error) {
      if (error.name === 'AbortError') {
        throw new AnyRouterError('error', `请求超时: ${requestPath}`);
      }
      if (error instanceof AnyRouterError) {
        throw error;
      }
      throw new AnyRouterError('error', `网络请求失败: ${requestPath} (${error.message})`);
    } finally {
      clearTimeout(timer);
    }
  }

  const reason = lastChallengeError ? `: ${lastChallengeError.message}` : '';
  throw new AnyRouterError('challenge_failed', `站点返回防护验证，自动刷新 acw_sc__v2 失败${reason}`);
}

async function requestJson(state, requestPath, options = {}) {
  const { response, text } = await requestText(state, requestPath, options);
  return { status: response.status, data: parseJsonSafe(text), text };
}

// ---------------------------------------------------------------- 业务

async function fetchStatus(state) {
  const { status, data } = await requestJson(state, '/api/status');
  if (!data) {
    throw new AnyRouterError('error', `站点状态接口返回非 JSON(HTTP ${status})`);
  }
  const info = data.data && typeof data.data === 'object' ? data.data : {};
  const checkinState = info.checkin_enabled === true
    ? '已开启'
    : info.checkin_enabled === false ? '未开启' : '未返回该字段(仍会尝试签到)';
  log(`📋 站点签到开关: ${checkinState}`
    + `，turnstile: ${info.turnstile_check === true ? '开启' : '关闭'}`);
  return info;
}

async function fetchUserSelf(state) {
  const { status, data } = await requestJson(state, '/api/user/self');

  if (isAuthFailure(status, data)) {
    const code = authCodeOf(data);
    const reason = extractMessage(data) || `HTTP ${status}`;
    // 服务端文案自带 invalid，只进面板日志、不进通知正文
    log(`❌ 鉴权失败: HTTP ${status}${code ? ` code=${code}` : ''} ${reason}`);
    throw new AnyRouterError('auth_failed', code ? `HTTP ${status} ${code}` : `HTTP ${status}`);
  }

  if (!data) {
    throw new AnyRouterError('error', `账号接口返回非 JSON(HTTP ${status})`);
  }

  if (data.success !== true || !data.data || typeof data.data !== 'object') {
    const message = extractMessage(data);
    throw new AnyRouterError('error', `账号接口返回异常(HTTP ${status})`
      + `${authCodeOf(data) ? ` code=${authCodeOf(data)}` : ''}${message ? ` ${message}` : ''}`);
  }

  return data.data;
}

// 纯函数：只吃 HTTP 状态码 + 响应体，便于离线自检
function classifyCheckin(status, data) {
  if (isAuthFailure(status, data)) {
    return { type: 'auth_failed', detail: `HTTP ${status}${authCodeOf(data) ? ` ${authCodeOf(data)}` : ''}` };
  }

  if (data?.success === true) {
    return { type: 'success', reward: pickReward(data) };
  }

  const message = extractMessage(data);

  if (/not\s*(enabled|open)|未开启|未启用|未开放/i.test(message)) {
    return { type: 'not_enabled', detail: message };
  }

  if (/already|已签到|重复签到/i.test(message)) {
    return { type: 'already_checked', detail: message };
  }

  if (/turnstile/i.test(message)) {
    return { type: 'turnstile_required', detail: message };
  }

  return {
    type: 'error',
    detail: `HTTP ${status}${authCodeOf(data) ? ` code=${authCodeOf(data)}` : ''}${message ? ` ${message}` : ''}`,
  };
}

// 站点开关闸门：只在服务端**明确指出**未开启时跳过写请求（省一次 POST）。
// 字段缺失时仍照常发请求，由业务文案二次分类 —— 否则上游改字段名会让脚本
// 永久静默不签到，还天天回「未开启签到 / exit 0」这种假成功。
function gateCheckin(siteStatus) {
  if (siteStatus?.checkin_enabled === false) {
    return { type: 'not_enabled' };
  }
  if (siteStatus?.turnstile_check === true && !TURNSTILE_TOKEN) {
    return { type: 'turnstile_required' };
  }
  return null;
}

async function doCheckin(state) {
  const query = TURNSTILE_TOKEN ? `?turnstile=${encodeURIComponent(TURNSTILE_TOKEN)}` : '';
  const { status, data, text } = await requestJson(state, `/api/user/checkin${query}`, {
    method: 'POST',
    body: '{}',
    headers: { 'Content-Type': 'application/json' },
  });

  if (!data) {
    log(`⚠️ 签到接口返回非 JSON(HTTP ${status}): ${String(text).slice(0, 120)}`);
    return { type: 'error', detail: `HTTP ${status} 响应非 JSON` };
  }

  const result = classifyCheckin(status, data);
  log(`📝 签到接口判定: ${result.type}${result.detail ? ` (${result.detail})` : ''}`);
  return result;
}

// ---------------------------------------------------------------- 通知渲染

function formatBalance(userData) {
  const balance = quotaToUsd(userData?.quota);
  if (balance === null) {
    return '';
  }
  const text = formatUsd(balance);
  return text ? `\n\n余额: ${text}` : '';
}

// 每个 verdict 的正文模板。非凭证类文案必须自证不含分流关键词
function renderBody(verdict, userData) {
  const balance = formatBalance(userData);

  switch (verdict.type) {
    case 'success': {
      const reward = verdict.reward !== null && verdict.reward !== undefined
        ? formatUsd(quotaToUsd(verdict.reward))
        : null;
      return `✅ 签到成功${reward ? `，获得 ${reward}` : ''}${balance}`;
    }
    case 'already_checked':
      return `✅ 今日已签到${balance}`;
    case 'not_enabled':
      return `ℹ️ 站点当前未开启签到(checkin_enabled=false)，本次无需签到；站点恢复后会自动接回${balance}`;
    case 'turnstile_required':
      return '⚠️ 站点签到要求 Turnstile 校验，本次未执行签到。请从浏览器完成一次签到抓取 turnstile token 后填入 ANYROUTER_TURNSTILE';
    case 'auth_failed':
      // 凭证类自有文案，不过 noticeSafe
      return '❌ 访问令牌已失效，请重新登录 https://anyrouter.top → 个人设置 → 安全 → 访问令牌，'
        + `重新创建并更新环境变量 ANYROUTER_TOKEN\n\n`
        + `（令牌需勾选 ${TOKEN_SCOPES_HINT}）${balance}`;
    case 'config_missing':
      return '❌ 未配置环境变量 ANYROUTER_TOKEN\n\n'
        + '站点已升级新版后端，旧的 Cookie 方式不再可用，请改用访问令牌：\n'
        + '1. 浏览器登录 https://anyrouter.top\n'
        + '2. 个人设置 → 安全 → 访问令牌 → 新建\n'
        + `3. 勾选 ${TOKEN_SCOPES_HINT}（签到需要 wallet:write）\n`
        + '4. 复制生成的 nap_ 开头令牌，填入青龙环境变量 ANYROUTER_TOKEN';
    case 'challenge_failed':
      return `⚠️ 站点防护校验未通过：${noticeSafe(verdict.detail || '')}`;
    default:
      return `⚠️ 签到未完成：${noticeSafe(verdict.detail || '未知原因')}`;
  }
}

// ---------------------------------------------------------------- 主流程

function resolveToken() {
  const raw = process.env.ANYROUTER_TOKEN?.trim() || '';
  return raw.replace(/^Bearer\s+/i, '').trim();
}

async function main() {
  const token = resolveToken();

  if (!token) {
    const legacyCookie = Boolean(process.env.ANYROUTER_COOKIE?.trim());
    const detail = legacyCookie
      ? '检测到 ANYROUTER_COOKIE，但站点新版后端已不再接受 Cookie 鉴权，请改用 ANYROUTER_TOKEN'
      : '';
    log(`❌ 未配置 ANYROUTER_TOKEN${detail ? `：${detail}` : ''}`);
    await notify(TASK_TITLE, `${renderBody({ type: 'config_missing' })}${detail ? `\n\n${detail}` : ''}`);
    process.exitCode = 1;
    return;
  }

  log(`🔑 访问令牌: ${maskToken(token)}，站点: ${SITE_URL}`);
  const state = { cookie: '', token };

  try {
    const siteStatus = await fetchStatus(state);
    const userBefore = await fetchUserSelf(state);
    log(`✅ 鉴权通过，账号 id=${userBefore.id ?? '未知'}，余额 ${formatUsd(quotaToUsd(userBefore.quota)) ?? '未知'}`);

    const gate = gateCheckin(siteStatus);
    let verdict;

    if (gate?.type === 'not_enabled') {
      log('ℹ️ 站点签到开关为关闭(checkin_enabled=false)，跳过签到请求');
      verdict = gate;
    } else if (gate?.type === 'turnstile_required') {
      logWarn('站点开启 turnstile 但未配置 ANYROUTER_TURNSTILE，签到必然失败，已跳过');
      verdict = gate;
    } else {
      verdict = await doCheckin(state);
    }

    // 余额刷新失败只降级展示，不改 verdict（verdict 在全部步骤跑完后才定稿）
    let userAfter = userBefore;
    try {
      userAfter = await fetchUserSelf(state);
    } catch (error) {
      logWarn(`余额刷新未成功(${error.type || 'error'})，本轮回落到签到前的余额`);
    }

    if (verdict.type === 'success' || verdict.type === 'already_checked') {
      log(`📊 余额: ${formatUsd(quotaToUsd(userAfter.quota)) ?? '未知'}`);
    }

    await notify(TASK_TITLE, renderBody(verdict, userAfter));

    const ok = verdict.type === 'success'
      || verdict.type === 'already_checked'
      || verdict.type === 'not_enabled';
    process.exitCode = ok ? 0 : 1;
  } catch (error) {
    const type = error instanceof AnyRouterError ? error.type : 'error';
    const detail = error instanceof AnyRouterError ? error.message : `执行异常: ${error.message}`;

    if (type === 'auth_failed') {
      log(`❌ 访问令牌鉴权失败(${detail})`);
    } else if (type === 'challenge_failed') {
      logWarn(`防护校验未通过(${detail})`);
    } else {
      log(`❌ 执行失败(${detail})`);
    }

    await notify(TASK_TITLE, renderBody({ type, detail }));
    process.exitCode = 1;
  }
}

// ---------------------------------------------------------------- 自检

function runSelfCheck() {
  let total = 0;
  let failed = 0;

  const check = (name, actual, expected) => {
    total += 1;
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    if (!ok) {
      failed += 1;
    }
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` | expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`}`);
  };

  // 1. 分类器夹具（含「失败回 HTTP 200」这一等一形态）
  check('分类: 成功', classifyCheckin(200, { success: true, data: { quota_awarded: 12500000 } }).type, 'success');
  check('分类: 成功取奖励', classifyCheckin(200, { success: true, data: { quota_awarded: 12500000 } }).reward, 12500000);
  check('分类: 今日已签到', classifyCheckin(200, { success: false, message: 'Already checked in today' }).type, 'already_checked');
  check('分类: 未开启签到', classifyCheckin(200, { success: false, message: 'Check-in feature is not enabled' }).type, 'not_enabled');
  check('分类: turnstile', classifyCheckin(200, { success: false, message: 'Turnstile token is empty' }).type, 'turnstile_required');
  check('分类: 200+AUTH_UNAUTHORIZED', classifyCheckin(200, { success: false, code: 'AUTH_UNAUTHORIZED', message: 'Unauthorized, invalid access token' }).type, 'auth_failed');
  check('分类: 401 空 body', classifyCheckin(401, null).type, 'auth_failed');
  check('分类: 403 scope 不足', classifyCheckin(403, { success: false, code: 'ACCESS_TOKEN_SCOPE_DENIED' }).type, 'auth_failed');
  check('分类: 404 Invalid URL 不算凭证', classifyCheckin(404, { error: { message: 'Invalid URL (POST /api/user/checkin)' } }).type, 'error');
  check('分类: 500 非 JSON 不算凭证', classifyCheckin(500, null).type, 'error');
  check('分类: 未知业务失败', classifyCheckin(200, { success: false, message: 'Check-in failed, please try again later' }).type, 'error');
  check('分类: 字符串奖励被拒', classifyCheckin(200, { success: true, data: { quota_awarded: 'invalid' } }).reward, null);

  // 2. 通知文案的关键词属性（分流靠标题+正文整体匹配）
  const renderFor = type => renderBody({ type, detail: '' }, null);
  check('文案: auth_failed 命中失效分流', matchesAlertRouting(`${TASK_TITLE}\n${renderFor('auth_failed')}`), true);
  check('文案: success 不命中', matchesAlertRouting(`${TASK_TITLE}\n${renderBody({ type: 'success', reward: 12500000 }, { quota: 1771839044 })}`), false);
  check('文案: already_checked 不命中', matchesAlertRouting(`${TASK_TITLE}\n${renderFor('already_checked')}`), false);
  check('文案: not_enabled 不命中', matchesAlertRouting(`${TASK_TITLE}\n${renderFor('not_enabled')}`), false);
  check('文案: config_missing 不命中', matchesAlertRouting(`${TASK_TITLE}\n${renderFor('config_missing')}`), false);
  check('文案: turnstile 不命中', matchesAlertRouting(`${TASK_TITLE}\n${renderFor('turnstile_required')}`), false);
  check('文案: challenge_failed 不命中', matchesAlertRouting(`${TASK_TITLE}\n${renderBody({ type: 'challenge_failed', detail: '未生成 acw_sc__v2' }, null)}`), false);
  // 有牙齿：空转的实现（文案里混进关键词）必须被抓到
  check('文案: 阴性对照能识别关键词', matchesAlertRouting(`${TASK_TITLE}\n❌ 发生异常: 访问令牌已失效`), true);
  // 渲染路径本身必须过 noticeSafe（变异测试：删掉 renderBody 里的 noticeSafe，这两条必须转红）
  check('文案: 渲染时收口服务端 invalid 文案', matchesAlertRouting(`${TASK_TITLE}\n${renderBody({ type: 'error', detail: 'HTTP 404 Invalid URL (POST /api/user/checkin)' }, null)}`), false);
  check('文案: 渲染时收口 challenge 外部文案', matchesAlertRouting(`${TASK_TITLE}\n${renderBody({ type: 'challenge_failed', detail: 'token expired' }, null)}`), false);
  // 凭证类文案必须三项齐全（只命中一个关键词不够，用户按文案里的变量名才能修）
  const authBody = renderFor('auth_failed');
  check('文案: auth_failed 含已失效', authBody.includes('已失效'), true);
  check('文案: auth_failed 含重新登录', authBody.includes('重新登录'), true);
  check('文案: auth_failed 含变量名', authBody.includes('ANYROUTER_TOKEN'), true);

  // 2b. 签到闸门（字段缺失不得当成「未开启」）
  check('闸门: 明确关闭才跳过', gateCheckin({ checkin_enabled: false }), { type: 'not_enabled' });
  check('闸门: 开启时继续签到', gateCheckin({ checkin_enabled: true }), null);
  check('闸门: 字段缺失仍尝试签到', gateCheckin({}), null);

  // 3. 外部文本收口
  check('收口: 命中关键词换占位', noticeSafe('Unauthorized, invalid access token'), NOTICE_PLACEHOLDER);
  check('收口: 普通文本原样保留', noticeSafe('Check-in feature is not enabled'), 'Check-in feature is not enabled');
  check('收口: 占位自身无关键词', matchesAlertRouting(NOTICE_PLACEHOLDER), false);

  // 4. 脱敏（夹具用假值，不得出现真实凭证）
  check('脱敏: 长令牌', maskToken('nap_selftest_dummy_value_0000000000'), 'nap_selftest***0000');
  check('脱敏: 短令牌', maskToken('short-token'), '***');
  check('脱敏: 空令牌', maskToken(''), '***');
  check('脱敏: 日志替换令牌', redactSecrets('token=nap_selftest_dummy_value_0000000000').includes('selftest_dummy'), false);
  check('脱敏: 幂等不再二次脱敏', redactSecrets(maskToken('nap_selftest_dummy_value_0000000000')), maskToken('nap_selftest_dummy_value_0000000000'));
  check('脱敏: Bearer 头', redactSecrets('Authorization: Bearer abcdefghijklmn'), 'Authorization: Bearer ***');
  check('脱敏: turnstile 查询串',
    redactSecrets('/api/user/checkin?turnstile=selftest-turnstile-dummy (socket hang up)'),
    '/api/user/checkin?turnstile=*** (socket hang up)');

  // 5. 额度换算
  check('换算: 12500000 额度 = 25 美元', quotaToUsd(12500000), 25);
  check('换算: 非法输入', quotaToUsd('invalid'), null);
  check('格式化: 25 美元', formatUsd(25), '$25.00');
  check('格式化: 小额保留 4 位', formatUsd(0.002), '$0.0020');

  console.log(`\n${LOG_PREFIX} 自检 ${total - failed}/${total} 通过${failed ? `，${failed} 项失败` : ''}`);
  process.exitCode = failed ? 1 : 0;
}

if (process.argv.includes('--selfcheck')) {
  runSelfCheck();
} else {
  main().catch(async (error) => {
    console.error(`${LOG_PREFIX} ❌ 顶层异常: ${redactSecrets(error.message)}`);
    await notify(TASK_TITLE, `⚠️ 签到未完成：${noticeSafe(error.message)}`);
    process.exitCode = 1;
  });
}
