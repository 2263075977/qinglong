#!/usr/bin/env node
'use strict';
/**
 * cron: 25 8 * * *
 * new Env('RunAnytime 签到');
 *
 * 必填环境变量:
 *   RUNANYTIME_ACCOUNTS="完整 Cookie 字符串（须包含 refresh 凭证 cookie，可含 cf_clearance）"
 *
 * 可选环境变量:
 *   RUNANYTIME_USER_AGENT="获取 Cookie 时浏览器的 User-Agent"（cf_clearance 与 UA 绑定，建议一并配置）
 *   RUNANYTIME_POW_TIMEOUT_MS=60000
 *   RUNANYTIME_TRACE=false
 *   RUNANYTIME_RATE_LIMIT_WAIT_SEC=1260   429 限流时本轮累计最多等待秒数，0 = 不等待直接失败
 *   RUNANYTIME_RATE_LIMIT_MAX_WAIT_SEC=1260 单次等待硬上限秒数（必须 ≥ 定窗时长）
 *                                        以上两个预算变量上限均为 3600，超过则 warn 并回落默认值
 *                                        （误填 999999999999 不得变成近乎永久重试）
 *
 * 关于限流等待的默认值（2026-12-13 实测）:
 *   refresh 接口挂 new-api 的 CriticalRateLimit，按「出口 IP」**定窗 1200s**
 *   （new-api 默认 CRITICAL_RATE_LIMIT_DURATION=1200、额度 20 次/窗），
 *   拒绝时带 Retry-After = 窗口**剩余** TTL，实测出现过 573 与 1156。
 *   因此默认预算取 1260s = 覆盖一整轮 1200s 定窗 + 余量（单次上限同值，否则满窗等待会被先砍掉）。
 *   ⚠️ 该默认值的前提是「青龙面板/调度器对该任务没有超时限制」；若面板会中断长任务，
 *   请调小 RUNANYTIME_RATE_LIMIT_WAIT_SEC 并配合补跑，否则等待会被腰斩。
 *
 * 说明:
 *   站点（New API 分支）已从 gorilla session 迁移到 JWT Bearer 认证：
 *     1. POST /api/user/auth/refresh  凭 HttpOnly refresh cookie 换取 access token（15 分钟有效）
 *     2. GET  /api/user/checkin?month=YYYY-MM  查询今日是否已签到
 *     3. GET  /api/user/pow/challenge?action=checkin  取 {challenge_id, prefix, difficulty}
 *     4. 本地计算 SHA-256(prefix + nonce) 满足 difficulty 个前导零 bit 的 nonce
 *     5. POST /api/user/checkin?pow_challenge=..&pow_nonce=..  （Bearer 认证）
 *   PoW 模式为 replace，纯 HTTP 即可完成，无需浏览器。
 *   refresh cookie（new_api_refresh，HttpOnly）每次刷新都会轮换，脚本会自动
 *   合并新值；青龙环境下通过 QLAPI 写回环境变量，本地运行则打印新值提醒。
 */

const { createHash } = require('node:crypto');

const LOG_PREFIX = '[RunAnytime]';
const TASK_TITLE = 'RunAnytime 签到';
const SITE_URL = 'https://runanytime.hxi.me';
const COOKIE_ENV = 'RUNANYTIME_ACCOUNTS';
const DEFAULT_POW_TIMEOUT_MS = 60000;
const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36';

// ---- 429 限流退避 -------------------------------------------------------------
// 2026-12-13 实测: POST /api/user/auth/refresh 的 429 来自 new-api 的 CriticalRateLimit
//   • key = rateLimit:v2:ip:CT:<clientIP> —— 按「出口 IP」定窗，定窗实测 1200s（20 次/窗）
//   • 该 IP 的计数由所有 critical 端点（login/register/reset/refresh…）共用，
//     所以我们这边日频只 1 次 refresh 也照样会被同出口 IP 的其他流量顶爆
//   • 拒绝时 writeRateLimited() 带 Retry-After = 窗口**剩余** TTL（逐秒递减），响应体为空
//     ⚠️ 因为是「剩余」TTL 而非固定半窗，窗口早期可能接近 1200s（实测见过 573 与 1156 两个值），
//     所以等待预算必须 ≥ 定窗时长，不能按半窗去猜。
// 旧实现是 15s/30s/45s 递增（合计 90s），永远等不到窗口过期，必然报「持续被限流」——
// 把一次本可自愈的上游限流误报成任务失败。现在按 Retry-After 等满窗口，
// 整轮共享一个等待预算，预算不够就如实上报（绝不无限等，否则会挂死 cron）。
const DEFAULT_RATE_LIMIT_WAIT_SEC = 1260;     // 覆盖一次 1200s 定窗 + 余量（前提: 面板无任务超时限制）
const DEFAULT_RATE_LIMIT_MAX_WAIT_SEC = 1260; // 单次等待硬上限，覆盖一次 1200s 定窗 + 余量
// 两个预算类变量的夹取上界: 误填 999999999999 等于「近乎永久重试」，会把 cron 挂死。
// 3600s 只作为「误填」的安全网，正常运维不需要超过 1200s 定窗太多。
const MAX_RATE_LIMIT_WAIT_SEC = 3600;
const RATE_LIMIT_BACKOFF_BASE_MS = 15000;    // Retry-After 拿不到时的退避基数
const RATE_LIMIT_BACKOFF_MAX_MS = 45000;
const RATE_LIMIT_JITTER_MAX_MS = 5000;       // 抖动上限，避免多实例同秒撞窗口

// 青龙 Node-RED 侧的双 Bot 分流关键词表（人工同步自 logging-and-notify.md）。
// 本文件用它做两件事: ① 进通知前确认文案分流正确（只读，不改文案） ② --selfcheck 断言。
const ALERT_KEYWORDS = '已失效,无效用户,失效,cookie失效,ck失效,登录失效,账号失效,账号过期,重新登录,发生异常,invalid,expired';

class RunAnytimeError extends Error {
  constructor(type, message, extra = {}) {
    super(message);
    this.name = 'RunAnytimeError';
    this.type = type; // auth_failed | rate_limited | network_error | schema_changed | config_error | error
    Object.assign(this, extra);
  }
}

function matchesAlertRouting(text) {
  const lower = String(text ?? '').toLowerCase();
  const compact = lower.replace(/\s+/g, '');
  return ALERT_KEYWORDS.split(',').map(key => key.trim()).filter(Boolean)
    .some(key => lower.includes(key) || compact.includes(key.replace(/\s+/g, '')));
}

/**
 * 解析 Retry-After。两种格式都要支持（Cloudflare / new-api 都会出现）:
 *   • delta-seconds: "591"
 *   • HTTP-date:     "Wed, 21 Oct 2026 07:28:00 GMT"
 * 拿不到或解析失败返回 null（调用方回落到退避值），绝不抛。
 */
function parseRetryAfterMs(value, now = Date.now()) {
  if (value == null) return null;
  const text = String(value).trim();
  if (!text) return null;
  if (/^\d+(\.\d+)?$/.test(text)) {
    const seconds = Number(text);
    if (!Number.isFinite(seconds)) return null;
    return Math.max(0, Math.round(seconds * 1000));
  }
  const timestamp = Date.parse(text);
  if (!Number.isFinite(timestamp)) return null;
  return Math.max(0, timestamp - now);
}

/**
 * 计算下一次限流等待。ok=false 时调用方必须放弃且不得睡。
 * 检查顺序: 预算已关闭 → 剩余预算不足 → 单次上限（保证「预算」是主约束）。
 */
function planRateLimitWait({
  attempt,
  retryAfterMs = null,
  waitedMs = 0,
  budgetMs,
  maxSingleWaitMs = DEFAULT_RATE_LIMIT_MAX_WAIT_SEC * 1000,
  random = Math.random,
}) {
  const backoffMs = Math.min(
    RATE_LIMIT_BACKOFF_BASE_MS * 2 ** Math.max(0, attempt - 1),
    RATE_LIMIT_BACKOFF_MAX_MS,
  );
  const hasRetryAfter = Number.isFinite(retryAfterMs);
  const reportedMs = hasRetryAfter && retryAfterMs > 0 ? retryAfterMs : 0;
  // 取退避与 Retry-After 的较大值: 尊重服务端窗口，同时避免 Retry-After 很小（或为 0）时变成高频轮询
  const baseMs = Math.max(backoffMs, reportedMs);
  const randomValue = Number(random());
  const jitterMs = Number.isFinite(randomValue)
    ? Math.floor(Math.min(Math.max(randomValue, 0), 1) * RATE_LIMIT_JITTER_MAX_MS)
    : 0;
  const delayMs = baseMs + jitterMs;
  const remainingMs = Math.max(0, budgetMs - waitedMs);
  const plan = {
    attempt, hasRetryAfter, retryAfterMs, baseMs, jitterMs, delayMs,
    waitedMs, budgetMs, remainingMs, maxSingleWaitMs, ok: true, reason: 'wait',
  };
  if (!(budgetMs > 0)) return { ...plan, ok: false, reason: 'disabled' };
  if (delayMs > remainingMs) return { ...plan, ok: false, reason: 'budget_exhausted' };
  if (delayMs > maxSingleWaitMs) return { ...plan, ok: false, reason: 'single_wait_cap' };
  return plan;
}

function formatRetryAfterLabel(plan) {
  if (!plan.hasRetryAfter) return '缺失，回落退避值';
  const reported = formatSeconds(plan.retryAfterMs);
  if (plan.baseMs > plan.retryAfterMs) {
    return `${reported}s，不足退避基数，按 ${formatSeconds(plan.baseMs)}s`;
  }
  return `${reported}s`;
}

/** 限流耗尽后的通知文案: 必须说清「同出口 IP 的上游限流」+ 已等多久，且不含失效分流关键词 */
function describeRateLimitFailure(plan) {
  const sec = ms => `${formatSeconds(ms)}s`;
  const head = '刷新 access token 被上游限流（HTTP 429）：这是同出口 IP 的限流'
    + '（new-api CriticalRateLimit 按出口 IP 定窗，本站定窗 1200s，同 IP 的其他流量也会占用额度），'
    + '不是凭证问题，Cookie 无需更新。';
  const retryAfter = `Retry-After=${formatRetryAfterLabel(plan)}`;
  if (plan.reason === 'disabled') {
    return `${head}${retryAfter}；RUNANYTIME_RATE_LIMIT_WAIT_SEC=0 已关闭限流等待，`
      + '本轮已等待 0s / 等待预算 0s，未做任何等待即放弃，本次签到未完成。等窗口过期后重跑即可。';
  }
  const jitterNote = plan.jitterMs > 0 ? `，含抖动 ${sec(plan.jitterMs)}` : '';
  const waited = `已等待 ${sec(plan.waitedMs)} / 本轮等待预算 ${sec(plan.budgetMs)}`;
  const needWait = `本次需要等 ${sec(plan.delayMs)}（Retry-After 与退避取大${jitterNote}）`;
  if (plan.reason === 'single_wait_cap') {
    // 单次上限被拒时预算往往还有剩（budget 3600 / maxSingle 900），此时若说「预算已用完」
    // 会把用户引去调 WAIT_SEC（无效动作）。文案必须指向真正要动的那个变量。
    return `${head}${retryAfter}，${waited}；${needWait}，超过单次等待上限 ${sec(plan.maxSingleWaitMs)}，`
      + '本次签到未完成。等窗口过期后重跑即可；确需单次等满窗口请调大 RUNANYTIME_RATE_LIMIT_MAX_WAIT_SEC。';
  }
  return `${head}${retryAfter}，${waited}；${needWait}，超过剩余等待预算 ${sec(plan.remainingMs)}，`
    + '本轮等待预算已用完，本次签到未完成。等窗口过期后重跑即可。';
}

function normalizeCookie(cookie) {
  return String(cookie || '')
    .trim()
    .replace(/^cookie\s*:\s*/i, '')
    .replace(/[\r\n]+/g, '')
    .replace(/;\s*/g, '; ');
}

function parseBoolean(value, fallback) {
  if (value == null || String(value).trim() === '') return fallback;
  const text = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(text)) return true;
  if (['0', 'false', 'no', 'off'].includes(text)) return false;
  // 不要把用户填的原始值回显进文案: 它会随配置类通知发给用户，而任意字符串可能自带
  // invalid/expired 这类失效分流关键词（把「面板填错」误送进失效 Bot）。
  throw new RunAnytimeError('config_error', '无效布尔值，仅接受 true/false/1/0/yes/no/on/off');
}

function parsePositiveInteger(value, fallback) {
  const number = Number.parseInt(String(value || ''), 10);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

/** 允许取 0 的整数解析（RUNANYTIME_RATE_LIMIT_WAIT_SEC=0 表示「不重试」；不能复用 parsePositiveInteger） */
function parseNonNegativeInteger(value, fallback) {
  const text = String(value ?? '').trim();
  if (!/^\d+$/.test(text)) return fallback;
  const number = Number.parseInt(text, 10);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

/**
 * 解析「秒」类限流预算变量并夹取上界（RUNANYTIME_RATE_LIMIT_WAIT_SEC / _MAX_WAIT_SEC）。
 * 超界一律 warn + 回落默认值，不抛错中断（参数取值问题不该让整个任务失败）。
 * 不夹取的话 999999999999 就等于「近乎永久重试」，会挂死 cron。
 */
function parseRateLimitSeconds(value, {
  fallback,
  allowZero = false,
  envName = '限流等待预算',
  warn = console.warn,
} = {}) {
  const parsed = allowZero
    ? parseNonNegativeInteger(value, fallback)
    : parsePositiveInteger(value, fallback);
  if (parsed > MAX_RATE_LIMIT_WAIT_SEC) {
    warn(`${LOG_PREFIX} ⚠️ ${envName}=${parsed}s 超过上限 ${MAX_RATE_LIMIT_WAIT_SEC}s，已回落默认 ${fallback}s`);
    return fallback;
  }
  return parsed;
}

/** 秒数一律取整，日志与通知里都不出现 593.946s 这种值 */
function formatSeconds(ms) {
  const value = Number(ms);
  return Number.isFinite(value) ? Math.round(value / 1000) : 0;
}

function formatShanghaiMonth(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}`;
}

function formatReward(rawQuota) {
  const quota = Number(rawQuota);
  if (!Number.isFinite(quota) || quota <= 0) return '';
  return quota.toLocaleString('en-US');
}

function getNotify() {
  try {
    const mod = require('./sendNotify');
    return typeof mod === 'function' ? mod : mod?.sendNotify || mod?.default || null;
  } catch {
    return null;
  }
}

async function sendResult(title, content) {
  const notify = getNotify();
  if (typeof notify === 'function') {
    try {
      await notify(title, content);
      return;
    } catch {}
  }
  console.log(`\n${title}\n${content}`);
}

function formatResult(result) {
  const lines = [];
  if (result.type === 'success') {
    lines.push(result.reward ? `✅ 签到成功，获得 ${result.reward} 额度` : '✅ 签到成功');
  } else if (result.type === 'already_checked') {
    lines.push('⏭️ 今日已签到');
  } else {
    // rate_limited（限流耗尽）/ auth_failed / network_error … 都是「本次任务没完成」= 真失败。
    // 统一用「❌ 发生异常：」开头以进入青龙告警 Bot；rate_limited 的正文里不得出现
    // 「已失效/重新登录」这类失效分流关键词——凭证没坏，用户不需要重新登录。
    lines.push(`❌ 发生异常：${result.message}`);
  }
  if (result.cookieRotated) {
    if (result.cookiePersisted) {
      lines.push('🔄 登录凭证已轮换，已自动写回环境变量');
    } else {
      lines.push(`⚠️ 登录凭证已轮换但未能自动保存，请用日志中的新 Cookie 更新 ${COOKIE_ENV}，否则下次运行将掉登录`);
    }
  }
  return lines.join('\n');
}

/** 替换或追加 Cookie 串中的某一项 */
function mergeCookie(cookie, name, value) {
  const items = cookie.split(';').map(item => item.trim()).filter(Boolean);
  const index = items.findIndex(item => item.slice(0, item.indexOf('=')).trim() === name);
  if (index >= 0) items[index] = `${name}=${value}`;
  else items.push(`${name}=${value}`);
  return items.join('; ');
}

/** 青龙环境下通过 QLAPI 将轮换后的 Cookie 写回环境变量 */
async function persistCookie(newCookie) {
  if (typeof QLAPI === 'undefined' || typeof QLAPI.getEnvs !== 'function') return false;
  try {
    const envs = await QLAPI.getEnvs({ searchValue: COOKIE_ENV });
    const item = (envs?.data || []).find(env => env.name === COOKIE_ENV);
    if (!item) return false;
    await QLAPI.updateEnv({ env: { ...item, value: newCookie } });
    return true;
  } catch (error) {
    console.warn(`[RunAnytime] 写回环境变量失败: ${error?.message || error}`);
    return false;
  }
}

function hasLeadingZeroBits(bytes, bits) {
  if (bits <= 0) return true;
  const fullBytes = Math.floor(bits / 8);
  const remainder = bits % 8;
  for (let i = 0; i < fullBytes; i++) {
    if (bytes[i] !== 0) return false;
  }
  return remainder === 0 || (bytes[fullBytes] & (255 << (8 - remainder))) === 0;
}

/** 复刻站点 worker：求满足 difficulty 个前导零 bit 的 8 位十六进制 nonce */
function solvePow(prefix, difficulty, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (let counter = 0; counter <= 0xffffffff; counter++) {
    const nonce = counter.toString(16).padStart(8, '0');
    const digest = createHash('sha256').update(prefix + nonce).digest();
    if (hasLeadingZeroBits(digest, difficulty)) return nonce;
    if ((counter & 0x3fff) === 0 && Date.now() > deadline) {
      throw new RunAnytimeError('error', `PoW 求解超时（difficulty=${difficulty}）`);
    }
  }
  throw new RunAnytimeError('error', 'PoW 求解耗尽计数仍无解');
}

class RunAnytimeClient {
  constructor(config) {
    this.cookie = config.cookie;
    this.userAgent = config.userAgent;
    this.trace = config.trace;
    this.rateLimitBudgetMs = config.rateLimitBudgetMs ?? DEFAULT_RATE_LIMIT_WAIT_SEC * 1000;
    this.rateLimitMaxSingleWaitMs = config.rateLimitMaxSingleWaitMs ?? DEFAULT_RATE_LIMIT_MAX_WAIT_SEC * 1000;
    this.rateLimitWaitedMs = 0;
    this.accessToken = '';
    this.sessionId = '';
    this.cookieRotated = false;
    this.cookiePersisted = false;

    // 可注入依赖（默认走真实实现，生产路径不变）；--selfcheck 用它们保证完全离线、不真睡。
    // fetch 用「调用时再取 globalThis.fetch」的包层，方便测试直接换掉网络层。
    const deps = config.deps || {};
    this.fetchImpl = typeof deps.fetch === 'function'
      ? deps.fetch
      : (url, init) => globalThis.fetch(url, init);
    this.sleep = typeof deps.sleep === 'function'
      ? deps.sleep
      : ms => new Promise(resolve => setTimeout(resolve, ms));
    this.random = typeof deps.random === 'function' ? deps.random : Math.random;
    this.logger = typeof deps.log === 'function' ? deps.log : null;
  }

  log(message) {
    if (this.logger) this.logger(message);
    else console.log(`${LOG_PREFIX} ${message}`);
  }

  async request(method, apiPath, { auth = true } = {}) {
    const headers = {
      Accept: 'application/json',
      Cookie: this.cookie,
      Referer: `${SITE_URL}/console/personal`,
      'User-Agent': this.userAgent,
    };
    if (auth && this.accessToken) headers.Authorization = `Bearer ${this.accessToken}`;
    if (!auth && this.sessionId) headers['X-Auth-Session'] = this.sessionId;

    let response;
    try {
      response = await this.fetchImpl(`${SITE_URL}${apiPath}`, { method, headers });
    } catch (error) {
      throw new RunAnytimeError('network_error', `请求 ${apiPath} 失败: ${error?.message || error}`);
    }
    const payload = await response.json().catch(() => null);
    if (this.trace) {
      this.log(`${method} ${apiPath.replace(/\?.*$/, '')} -> HTTP ${response.status}`);
    }
    // 429 必须单独分类（不能退化成「返回非 JSON，HTTP 429」再靠文案正则识别）:
    // 站点实测回的是空响应体 + Retry-After，只有状态码能可靠识别。把 retryAfterMs 一并带回调用方。
    if (response.status === 429) {
      const retryAfterRaw = typeof response.headers?.get === 'function'
        ? response.headers.get('retry-after')
        : null;
      const retryAfterMs = parseRetryAfterMs(retryAfterRaw);
      throw new RunAnytimeError(
        'rate_limited',
        `${apiPath} 返回 HTTP 429（上游按出口 IP 限流，Retry-After=${retryAfterRaw ?? '缺失'}），本次未完成`,
        { status: 429, retryAfterMs, retryAfterRaw },
      );
    }
    if (payload == null) {
      const hint = response.status === 403 ? '（疑似 Cloudflare 拦截，请更新 cf_clearance）' : '';
      throw new RunAnytimeError('network_error', `${apiPath} 返回非 JSON，HTTP ${response.status}${hint}`);
    }
    return { status: response.status, payload, headers: response.headers };
  }

  /**
   * 凭 refresh cookie 换取短期 access token。
   * 429 走「有预算的退避」: 按 Retry-After 等（不是拍递增秒数）+ 小抖动，整轮共享一个等待预算，
   * 预算不够就立刻放弃并如实上报（不睡、不挂死 cron）。
   * 其他错误（401/403/409/5xx/网络）不进限流分支，原样抛出。
   *
   * 文案里的秒数必须取整（formatSeconds），日志里不出现 593.946s。
   */
  async refresh() {
    let status;
    let payload;
    let headers;
    for (let attempt = 1; ; attempt += 1) {
      try {
        ({ status, payload, headers } = await this.request('POST', '/api/user/auth/refresh', { auth: false }));
        break;
      } catch (error) {
        if (!(error instanceof RunAnytimeError) || error.type !== 'rate_limited') throw error;
        const plan = planRateLimitWait({
          attempt,
          retryAfterMs: error.retryAfterMs ?? null,
          waitedMs: this.rateLimitWaitedMs,
          budgetMs: this.rateLimitBudgetMs,
          maxSingleWaitMs: this.rateLimitMaxSingleWaitMs,
          random: this.random,
        });
        if (!plan.ok) {
          this.log(`限流放弃：Retry-After=${formatRetryAfterLabel(plan)}，已等待 ${formatSeconds(plan.waitedMs)}s`
            + ` / 等待预算 ${formatSeconds(plan.budgetMs)}s，本次需要 ${formatSeconds(plan.delayMs)}s（${plan.reason}）`
            + '——不是没等，是等不起了');
          throw new RunAnytimeError('rate_limited', describeRateLimitFailure(plan), {
            status: 429,
            retryAfterMs: plan.retryAfterMs,
            waitedMs: plan.waitedMs,
            budgetMs: plan.budgetMs,
          });
        }
        this.rateLimitWaitedMs += plan.delayMs;
        this.log(`限流 Retry-After=${formatRetryAfterLabel(plan)}，累计等待 ${formatSeconds(this.rateLimitWaitedMs)}s`
          + ` / 预算 ${formatSeconds(plan.budgetMs)}s，${formatSeconds(plan.delayMs)}s 后重试（第 ${attempt} 次）`);
        await this.sleep(plan.delayMs);
      }
    }
    if (!payload.success || !payload.data) {
      if ([401, 403, 409].includes(status)) {
        const code = payload.code || '';
        if (code === 'AUTH_SESSION_REVOKED') {
          throw new RunAnytimeError(
            'auth_failed',
            '登录凭证已失效（会话被服务端吊销：旧 refresh token 被重放触发盗用检测）。'
              + '请用无痕窗口重新登录获取专用 Cookie，复制后直接关闭无痕窗口，'
              + `不要在浏览器里继续使用该会话，再更新 ${COOKIE_ENV}`
          );
        }
        throw new RunAnytimeError(
          'auth_failed',
          `登录凭证已失效（HTTP ${status} ${code || payload.message || ''}），请重新登录并更新 ${COOKIE_ENV}`
        );
      }
      throw new RunAnytimeError('network_error', `刷新 access token 失败：HTTP ${status} ${payload.message || ''}`);
    }

    const data = payload.data;
    this.accessToken = data.access_token || data.accessToken || data.token || '';
    this.sessionId = data.session?.sid || data.sid || '';
    if (!this.accessToken) {
      throw new RunAnytimeError('schema_changed', '刷新接口未返回 access token，站点接口可能已变更');
    }

    const setCookie = typeof headers.getSetCookie === 'function'
      ? headers.getSetCookie()
      : [headers.get('set-cookie')].filter(Boolean);
    for (const item of setCookie) {
      const [pair] = item.split(';');
      const separator = pair.indexOf('=');
      if (separator <= 0) continue;
      const name = pair.slice(0, separator).trim();
      if (/^cf_/i.test(name)) continue;
      this.cookieRotated = true;
      this.cookie = mergeCookie(this.cookie, name, pair.slice(separator + 1).trim());
      this.log(`🔄 站点轮换了凭证 Cookie: ${name}`);
    }

    // 轮换后立即持久化：旧 secret 的宽限窗口很短，若等流程结束才保存，
    // 中途一旦崩溃，下次运行重放旧值会触发盗用检测、吊销整个会话
    if (this.cookieRotated) {
      this.cookiePersisted = await persistCookie(this.cookie);
      if (!this.cookiePersisted) {
        this.log(`请立即更新 ${COOKIE_ENV} 为：\n${this.cookie}`);
      }
    }
  }
}

async function runCheckin(config) {
  const client = new RunAnytimeClient(config);
  const withRotation = result => ({
    ...result,
    cookieRotated: client.cookieRotated,
    cookiePersisted: client.cookiePersisted,
    updatedCookie: client.cookieRotated ? client.cookie : '',
  });

  try {
    await client.refresh();

    // 确认今日签到状态
    const month = formatShanghaiMonth();
    const status = await client.request('GET', `/api/user/checkin?month=${encodeURIComponent(month)}`);
    if (!status.payload.success) {
      if ([401, 403].includes(status.status)) {
        throw new RunAnytimeError('auth_failed', 'access token 未被接受，请更新 Cookie 后重试');
      }
      throw new RunAnytimeError('network_error', `查询签到状态失败：HTTP ${status.status} ${status.payload.message || ''}`);
    }
    if (status.payload.data?.enabled === false) {
      return withRotation({ type: 'error', message: '站点已关闭签到功能' });
    }
    if (status.payload.data?.stats?.checked_in_today === true) {
      return withRotation({ type: 'already_checked', message: '今日已签到' });
    }

    // 获取并求解 PoW challenge
    const challenge = await client.request('GET', '/api/user/pow/challenge?action=checkin');
    if (!challenge.payload.success || !challenge.payload.data) {
      throw new RunAnytimeError(
        'network_error',
        `获取 PoW challenge 失败：HTTP ${challenge.status} ${challenge.payload.message || ''}`
      );
    }
    const { challenge_id: challengeId, prefix, difficulty } = challenge.payload.data;
    if (!challengeId || !prefix || typeof difficulty !== 'number') {
      throw new RunAnytimeError('schema_changed', 'PoW challenge 参数异常，站点接口可能已变更');
    }
    const nonce = solvePow(prefix, difficulty, config.powTimeoutMs);
    if (config.trace) console.log(`[RunAnytime] PoW 求解完成 difficulty=${difficulty}`);

    // 提交签到
    const params = new URLSearchParams({ pow_challenge: challengeId, pow_nonce: nonce });
    const submit = await client.request('POST', `/api/user/checkin?${params.toString()}`);
    if (submit.payload.success) {
      return withRotation({
        type: 'success',
        message: '签到成功',
        reward: formatReward(submit.payload.data?.quota_awarded),
      });
    }

    const message = submit.payload.message || `HTTP ${submit.status}`;
    if ([401, 403].includes(submit.status)) {
      return withRotation({ type: 'auth_failed', message: `签到提交被拒：${message}` });
    }
    if (/已签到|already/i.test(message)) {
      return withRotation({ type: 'already_checked', message: '今日已签到' });
    }
    if (/turnstile|人机验证/i.test(message)) {
      return withRotation({
        type: 'challenge_required',
        message: `站点要求 Turnstile：${message}，签到机制已变更，请人工确认`,
      });
    }
    return withRotation({ type: 'error', message: `签到失败：${message}` });
  } catch (error) {
    if (error instanceof RunAnytimeError) {
      return withRotation({ type: error.type, message: error.message });
    }
    return withRotation({ type: 'error', message: `执行失败: ${error?.message || String(error)}` });
  }
}

function printHelp() {
  console.log(`${TASK_TITLE}

用法:
  node gongyizhan/runanytime-browser.js

必填环境变量:
  ${COOKIE_ENV}              完整 Cookie 字符串（须包含 refresh 凭证 cookie）

可选环境变量:
  RUNANYTIME_USER_AGENT      获取 Cookie 时浏览器的完整 User-Agent
  RUNANYTIME_POW_TIMEOUT_MS  PoW 求解超时毫秒数，默认 ${DEFAULT_POW_TIMEOUT_MS}
  RUNANYTIME_TRACE           true/false，输出请求路径与响应状态，默认 false
  RUNANYTIME_RATE_LIMIT_WAIT_SEC
                             429 限流时本轮累计最多等待秒数，默认 ${DEFAULT_RATE_LIMIT_WAIT_SEC}（覆盖一次 1200s 定窗 + 余量）
                             设为 0 = 不等待直接失败；前提是面板对任务无超时限制
                             上限 ${MAX_RATE_LIMIT_WAIT_SEC}，超过即 warn 并回落默认值
  RUNANYTIME_RATE_LIMIT_MAX_WAIT_SEC
                             单次等待硬上限秒数，默认 ${DEFAULT_RATE_LIMIT_MAX_WAIT_SEC}，超过即视为预算不足并放弃
                             上限 ${MAX_RATE_LIMIT_WAIT_SEC}，超过即 warn 并回落默认值

说明:
  站点已迁移到 JWT Bearer 认证：脚本先用 refresh cookie 换取 15 分钟有效的
  access token，再完成 PoW 求解与签到提交，纯 HTTP 无需浏览器。
  refresh cookie 为 HttpOnly，需从浏览器 DevTools -> Application -> Cookies
  复制站点全部 Cookie 填入 ${COOKIE_ENV}。

  自检（离线，不联网、不真睡）:
  node gongyizhan/runanytime-browser.js --selfcheck`);
}

/**
 * 配置类失败的通知文案（R6）。
 * 配置缺失 / 配置写错只需去面板改一个变量，不是凭证失效 —— 文案不得含
 * 「发生异常 / 已失效 / 重新登录」，否则会被青龙 Node-RED 分流进失效（告警）Bot，
 * 把「变量没填」误报成「账号掉登录」。--selfcheck 对此有断言。
 */
const MISSING_COOKIE_NOTICE = `❌ 未配置环境变量 ${COOKIE_ENV}\n`
  + `请在青龙面板「环境变量」新增 ${COOKIE_ENV}，值为浏览器 DevTools -> Application -> Cookies 里\n`
  + `${SITE_URL} 的完整 Cookie 串（须包含 refresh 凭证 cookie），保存后重跑本任务`;

function describeConfigError(message) {
  return `❌ 配置错误：${message}`;
}

/**
 * 把环境变量装配成配置对象。抽成函数是为了让 --selfcheck 能断言**真实的生产装配路径**:
 * 只测 planRateLimitWait / parseRateLimitSeconds 测不到「WAIT_SEC=0 在这里被 allowZero
 * 关掉」这类改坏（实测过: 把 allowZero 改成 false，自检照样全绿）。
 */
function buildConfig(env = process.env) {
  return {
    cookie: normalizeCookie(env[COOKIE_ENV]),
    userAgent: env.RUNANYTIME_USER_AGENT?.trim() || DEFAULT_USER_AGENT,
    trace: parseBoolean(env.RUNANYTIME_TRACE, false),
    powTimeoutMs: parsePositiveInteger(env.RUNANYTIME_POW_TIMEOUT_MS, DEFAULT_POW_TIMEOUT_MS),
    // 这里必须用接受 0 的解析: 0 = 不重试（保持「快速失败」选项），parsePositiveInteger 会把 0 吃掉
    rateLimitBudgetMs: parseRateLimitSeconds(env.RUNANYTIME_RATE_LIMIT_WAIT_SEC, {
      fallback: DEFAULT_RATE_LIMIT_WAIT_SEC,
      allowZero: true,
      envName: 'RUNANYTIME_RATE_LIMIT_WAIT_SEC',
    }) * 1000,
    rateLimitMaxSingleWaitMs: parseRateLimitSeconds(env.RUNANYTIME_RATE_LIMIT_MAX_WAIT_SEC, {
      fallback: DEFAULT_RATE_LIMIT_MAX_WAIT_SEC,
      envName: 'RUNANYTIME_RATE_LIMIT_MAX_WAIT_SEC',
    }) * 1000,
  };
}

async function main() {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    printHelp();
    return;
  }

  const rawCookie = process.env[COOKIE_ENV];
  if (!rawCookie?.trim()) {
    await sendResult(TASK_TITLE, MISSING_COOKIE_NOTICE);
    process.exitCode = 1;
    return;
  }

  let config;
  try {
    config = buildConfig(process.env);
  } catch (error) {
    // 配置写错（如 RUNANYTIME_TRACE=maybe）同样属配置类，不得走「发生异常」文案
    await sendResult(TASK_TITLE, describeConfigError(error.message));
    process.exitCode = 1;
    return;
  }

  const result = await runCheckin(config);
  if (result.cookieRotated && !result.cookiePersisted && result.updatedCookie) {
    // 轮换时刻的写回失败后在此重试一次
    result.cookiePersisted = await persistCookie(result.updatedCookie);
  }
  await sendResult(TASK_TITLE, formatResult(result));
  if (!['success', 'already_checked'].includes(result.type)) process.exitCode = 1;
}

/* ---------------------------------------------------------------------------- */
/* 离线自检: node gongyizhan/runanytime-browser.js --selfcheck                    */
/*                                                                              */
/* 全程不联网、不真睡（deps.fetch / sleep / random 全为桩）。                      */
/* 验证「真的离线」的办法: 把 globalThis.fetch 换成必抛桩后仍应全绿。              */
/* 验证「断言有牙」的办法: 改坏 Retry-After 解析或预算判断，必须有 FAIL。           */
/* ---------------------------------------------------------------------------- */

function fakeResponse(status, body, headers = {}) {
  const map = new Map(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]));
  return {
    status,
    headers: {
      get: name => (map.has(String(name).toLowerCase()) ? map.get(String(name).toLowerCase()) : null),
      getSetCookie: () => [],
    },
    // body 为 undefined 模拟站点实测的空响应体（json() 抛错 → payload = null）
    json: async () => {
      if (body === undefined) throw new SyntaxError('Unexpected end of JSON input');
      return body;
    },
  };
}

/* 自检桩的调用次数上限: 删掉「预算不足」判断时旧表现是 --selfcheck 无限重试挂死到 timeout
 * （exit 124），走不到打印 FAIL 的位置。加硬上限后超限即抛出，由 selfcheck 转成干净的 FAIL。
 * 正常用例最多 5 次请求，25 留足余量。 */
const MAX_SELFCHECK_FETCH_CALLS = 25;

class SelfcheckOverflowError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SelfcheckOverflowError';
  }
}

function fakeFetch(script) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push(`${init.method || 'GET'} ${String(url).replace(SITE_URL, '').replace(/\?.*$/, '')}`);
    if (calls.length > MAX_SELFCHECK_FETCH_CALLS) {
      fn.overflowed = true;
      throw new Error(`自检桩调用超限（>${MAX_SELFCHECK_FETCH_CALLS} 次），疑似无限重试`);
    }
    const handler = script(calls.length, url, init);
    return typeof handler === 'function' ? handler() : handler;
  };
  fn.calls = calls;
  fn.overflowed = false;
  return fn;
}

/** 用桩驱动完整的 runCheckin（refresh → 状态 → PoW challenge → 提交） */
async function runSelfcheckHarness({ responses, budgetSec, maxSingleWaitSec = DEFAULT_RATE_LIMIT_MAX_WAIT_SEC, random }) {
  const sleeps = [];
  const logs = [];
  const fetchImpl = fakeFetch(count => responses[count - 1] ?? responses[responses.length - 1]);
  const result = await runCheckin({
    cookie: 'selfcheck_refresh=FAKE_VALUE_FOR_SELFCHECK',
    userAgent: 'selfcheck-agent',
    trace: false,
    powTimeoutMs: 5000,
    rateLimitBudgetMs: budgetSec * 1000,
    rateLimitMaxSingleWaitMs: maxSingleWaitSec * 1000,
    deps: {
      fetch: fetchImpl,
      sleep: async ms => { sleeps.push(ms); },
      random: random || (() => 0),
      log: message => { logs.push(message); },
    },
  });
  // 桩超限（删掉「预算不足」判断的典型后果）必须干净地 FAIL，而不是输出一串假结果
  if (fetchImpl.overflowed) {
    throw new SelfcheckOverflowError(
      `自检桩调用超限（>${MAX_SELFCHECK_FETCH_CALLS} 次）: 疑似无限重试（预算/单次上限判断失效？）`,
    );
  }
  return { result, sleeps, logs, calls: fetchImpl.calls };
}

async function selfcheck() {
  console.log('runanytime 离线自检（不联网、不真睡）');
  let total = 0;
  let failed = 0;
  const check = (name, actual, expected) => {
    total += 1;
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    if (ok) {
      console.log(`PASS  ${name}`);
      return true;
    }
    failed += 1;
    console.error(`FAIL  ${name}: got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);
    process.exitCode = 1;
    return false;
  };
  const checkMatch = (name, text, regex, expected = true) => check(name, regex.test(String(text ?? '')), expected);

  const refreshOk = fakeResponse(200, { success: true, data: { access_token: 'fake-access-token' } });
  const successTail = () => [
    fakeResponse(200, { success: true, data: { enabled: true, stats: { checked_in_today: false } } }),
    fakeResponse(200, { success: true, data: { challenge_id: 'fake-challenge', prefix: 'selfcheck-prefix', difficulty: 4 } }),
    fakeResponse(200, { success: true, data: { quota_awarded: 1234 } }),
  ];

  // A) 验收核心: 429 + Retry-After=590 + 预算 660 → 等 590s（不是 15s）→ 重试成功 → 整体 success
  const a = await runSelfcheckHarness({
    responses: [fakeResponse(429, undefined, { 'retry-after': '590' }), refreshOk, ...successTail()],
    budgetSec: 660,
  });
  check('A1 Retry-After=590 → 按它等待而不是 15s', a.sleeps, [590000]);
  check('A2 第 2 次刷新成功 → 整体 success', a.result.type, 'success');
  check('A3 全程请求次数(429/refresh/状态/challenge/提交)', a.calls.length, 5);
  checkMatch(
    'A4 日志格式含累计等待与预算',
    a.logs.join('\n'),
    /限流 Retry-After=590s，累计等待 590s \/ 预算 660s，590s 后重试（第 1 次）/,
  );

  // B) Retry-After 超过剩余预算 → 立即放弃，不睡，文案含「预算」
  const b = await runSelfcheckHarness({
    responses: [fakeResponse(429, undefined, { 'retry-after': '590' })],
    budgetSec: 100,
  });
  check('B1 预算不足 → sleep 未被调用', b.sleeps, []);
  check('B2 类型', b.result.type, 'rate_limited');
  checkMatch('B3 文案含「等待预算」', b.result.message, /等待预算/);
  checkMatch('B4 文案含已等秒数', b.result.message, /已等待 0s/);
  check('B5 只发了 1 次请求（不睡也不重试）', b.calls.length, 1);
  checkMatch('B6 文案说明是上游限流、非凭证问题', b.result.message, /按出口 IP 定窗[\s\S]*不是凭证问题/);

  // C) RUNANYTIME_RATE_LIMIT_WAIT_SEC=0 → 与旧行为一致: 不重试、直接 rate_limited
  const c = await runSelfcheckHarness({
    responses: [fakeResponse(429, undefined, { 'retry-after': '590' })],
    budgetSec: 0,
  });
  check('C1 预算 0 → 不睡不重试', c.sleeps, []);
  check('C2 类型', c.result.type, 'rate_limited');
  checkMatch('C3 文案点明已关闭等待', c.result.message, /RUNANYTIME_RATE_LIMIT_WAIT_SEC=0/);
  check('C4 只发 1 次请求', c.calls.length, 1);

  // D) Retry-After 解析: 秒数 / HTTP 日期 / 非法值回退
  const dateNow = Date.parse('Wed, 21 Oct 2026 07:27:00 GMT');
  check('D1 HTTP 日期解析为正数', parseRetryAfterMs('Wed, 21 Oct 2026 07:28:00 GMT', dateNow), 60000);
  check('D2 纯秒数解析', parseRetryAfterMs('591', dateNow), 591000);
  check('D3 非法值 → null（不抛）', parseRetryAfterMs('not-a-date', dateNow), null);
  check('D4 缺失 → null', parseRetryAfterMs(undefined, dateNow), null);
  check('D5 已过去的日期 → 0', parseRetryAfterMs('Wed, 21 Oct 2026 07:00:00 GMT', dateNow), 0);
  const d = await runSelfcheckHarness({
    responses: [fakeResponse(429, undefined, { 'retry-after': 'garbage' }), refreshOk, ...successTail()],
    budgetSec: 100,
  });
  check('D6 解析失败回落退避值', d.sleeps, [15000]);
  check('D7 解析失败不崩且继续成功', d.result.type, 'success');

  // E) 401/403/409 → auth_failed，不得被吞进 rate_limited
  //    ⚠️ 文案断言必须用「真实代码路径跑出来的 result」驱动，不能把文案手抄进夹具：
  //    手抄的字符串不随 refresh() 改变，改坏真实文案时断言仍全绿（假绿）。
  const authCases = [
    ['401', 401, { success: false, code: 'INVALID_ACCESS_TOKEN', message: 'unauthorized' }],
    ['403', 403, { success: false, code: 'FORBIDDEN', message: 'forbidden' }],
    ['409', 409, { success: false, code: 'AUTH_SESSION_REVOKED', message: 'session revoked' }],
  ];
  const authResults = {};
  for (const [label, status, body] of authCases) {
    const run = await runSelfcheckHarness({ responses: [fakeResponse(status, body)], budgetSec: 660 });
    authResults[label] = run.result;
    check(`E${label}-1 → auth_failed`, run.result.type, 'auth_failed');
    check(`E${label}-2 未进入限流退避（不睡）`, run.sleeps, []);
    check(`E${label}-3 文案不提限流/预算（不进 rate_limited 口径）`,
      /限流|等待预算|Retry-After/.test(run.result.message), false);
  }

  // F) 空体 429（站点实测形态）→ 不得再产生「返回非 JSON」文案
  const f = await runSelfcheckHarness({ responses: [fakeResponse(429, undefined, {})], budgetSec: 0 });
  check('F1 空体 429 → rate_limited', f.result.type, 'rate_limited');
  checkMatch('F2 不再出现「返回非 JSON」', f.result.message, /返回非 JSON/, false);
  checkMatch('F3 文案说明 429 上游限流', f.result.message, /HTTP 429/);

  // H) R1 回归: 429 靠类型而不是文案正则；网络错误里恰好含「HTTP 429」不得被当成限流重试
  const h = await runSelfcheckHarness({
    responses: [() => { throw new Error('socket hang up HTTP 429'); }],
    budgetSec: 660,
  });
  check('H1 网络错误含「HTTP 429」字样也不再重试', h.sleeps, []);
  check('H2 → network_error', h.result.type, 'network_error');
  const h2 = await runSelfcheckHarness({
    responses: [fakeResponse(502, { success: false, message: 'bad gateway' })],
    budgetSec: 660,
  });
  check('H3 5xx 不进入限流退避', h2.sleeps, []);
  check('H4 5xx → network_error', h2.result.type, 'network_error');

  // I) 预算整轮共享（不是每请求各自 100s）: 30s + 30s 后剩余 40s，
  //    第三次的退避已涨到 45s > 40s → 放弃。若预算误写成「每请求重置」，这里会无限睡下去。
  const i = await runSelfcheckHarness({
    responses: [fakeResponse(429, undefined, { 'retry-after': '30' })],
    budgetSec: 100,
  });
  check('I1 累计等待受整轮预算约束', i.sleeps, [30000, 30000]);
  check('I2 预算不足后不再睡', i.sleeps.length, 2);
  check('I3 类型', i.result.type, 'rate_limited');
  checkMatch('I4 文案报出累计已等', i.result.message, /已等待 60s/);

  // J) 单次等待硬上限: 预算够但一次等 1000s 超过上限（此处显式用 900，不隐式依赖默认值）→ 放弃不睡
  const j = await runSelfcheckHarness({
    responses: [fakeResponse(429, undefined, { 'retry-after': '1000' })],
    budgetSec: 3600,
    maxSingleWaitSec: 900,
  });
  check('J1 超单次上限 → 不睡', j.sleeps, []);
  checkMatch('J2 文案点名单次等待上限', j.result.message, /单次等待上限/);
  // J3: 单次上限被拒时预算还剩 3600s，文案不得说「预算已用完」（那会把用户引去改 WAIT_SEC）
  checkMatch('J3 超单次上限不谎称预算用完', j.result.message, /本轮等待预算已用完/, false);
  checkMatch('J4 文案指向真正该调的变量', j.result.message, /RUNANYTIME_RATE_LIMIT_MAX_WAIT_SEC/);

  // K) 抖动: 加在 Retry-After 之上（random=1 时取满 5s），且不因抖动越界
  const k = await runSelfcheckHarness({
    responses: [fakeResponse(429, undefined, { 'retry-after': '590' }), refreshOk, ...successTail()],
    budgetSec: 660,
    random: () => 1,
  });
  check('K1 抖动加在 Retry-After 之上', k.sleeps, [595000]);
  check('K2 抖动后仍成功', k.result.type, 'success');

  // L) 默认预算必须能跨过「接近满窗」的 Retry-After（定窗 1200s，拒绝时 Retry-After 是窗口剩余 TTL）
  //    L1/L2 用默认预算 1260s 跑 Retry-After=1180s: 旧默认 660/900 会在这里直接放弃
  const l = await runSelfcheckHarness({
    responses: [fakeResponse(429, undefined, { 'retry-after': '1180' }), refreshOk, ...successTail()],
    budgetSec: DEFAULT_RATE_LIMIT_WAIT_SEC,
  });
  check('L1 默认预算等满 1180s（不被单次上限砍掉）', l.sleeps, [1180000]);
  check('L2 等完后重试成功 → 整体 success', l.result.type, 'success');

  //    L3/L4: 用户把预算调回旧默认 660s 时，接近满窗的 Retry-After 必须立即放弃（不睡，如实上报）
  const l2 = await runSelfcheckHarness({
    responses: [fakeResponse(429, undefined, { 'retry-after': '1190' })],
    budgetSec: 660,
  });
  check('L3 预算 660s < Retry-After=1190s → 不睡', l2.sleeps, []);
  checkMatch('L4 文案含「等待预算」', l2.result.message, /等待预算/);

  // G) 通知分流: 全部用真实代码路径产出的 result 驱动（手抄文案 = 假绿，见 quality-guidelines）
  const rateText = formatResult(b.result);
  check('G1 rate_limited 文案进告警 Bot', matchesAlertRouting(rateText), true);
  checkMatch('G2 rate_limited 不含失效关键词', rateText, /已失效|重新登录|invalid|expired/i, false);
  checkMatch('G3 rate_limited 以「❌ 发生异常：」开头', rateText, /^❌ 发生异常：/);

  // G4/G5: 文案直接来自 E401 那次真实跑（不许另写一份字符串）
  const authText401 = formatResult(authResults['401']);
  check('G4 auth_failed 进失效 Bot', matchesAlertRouting(authText401), true);
  checkMatch('G5 auth_failed 含已失效 + 重新登录 + 变量名',
    authText401, /已失效[\s\S]*重新登录[\s\S]*RUNANYTIME_ACCOUNTS/);
  // 409 吊销分支同样必须给出「已失效 + 重新登录 + 变量名」的指引
  const authText409 = formatResult(authResults['409']);
  check('G6 409 吊销文案进失效 Bot', matchesAlertRouting(authText409), true);
  checkMatch('G7 409 吊销文案含已失效 + 重新登录 + 变量名',
    authText409, /已失效[\s\S]*重新登录[\s\S]*RUNANYTIME_ACCOUNTS/);

  check('G8 success 不进告警', matchesAlertRouting(formatResult({ type: 'success', reward: '1,234' })), false);
  check('G9 already_checked 不进告警', matchesAlertRouting(formatResult({ type: 'already_checked' })), false);

  // N) R6: 配置类文案（未配置变量 / 配置写错）不得命中失效/告警分流关键词
  check('N1 未配置变量文案不进告警 Bot', matchesAlertRouting(MISSING_COOKIE_NOTICE), false);
  checkMatch('N2 未配置变量文案不含分流关键词', MISSING_COOKIE_NOTICE, /发生异常|已失效|重新登录|invalid|expired/i, false);
  checkMatch('N3 未配置变量文案点名变量与退出码前提', MISSING_COOKIE_NOTICE, /未配置环境变量 RUNANYTIME_ACCOUNTS/);
  // 配置写错（parseBoolean 抛 config_error）走同一个中性开头，真实文案取自被测函数
  let configErrorText = '';
  try {
    parseBoolean('maybe-not-a-boolean', false);
  } catch (error) {
    configErrorText = describeConfigError(error.message);
  }
  check('N4 配置写错文案非空（确实走了抛出路径）', configErrorText.length > 0, true);
  check('N5 配置写错文案不进告警 Bot', matchesAlertRouting(configErrorText), false);
  checkMatch('N6 配置写错文案不含分流关键词', configErrorText, /发生异常|已失效|重新登录|invalid|expired/i, false);

  // M) 预算变量夹取上界: 误填巨值必须回落默认值，不得变成近乎永久重试
  const noWarn = () => {};
  check('M1 WAIT_SEC=999999999999 → 回落默认',
    parseRateLimitSeconds('999999999999', { fallback: DEFAULT_RATE_LIMIT_WAIT_SEC, allowZero: true, warn: noWarn }),
    DEFAULT_RATE_LIMIT_WAIT_SEC);
  check('M2 WAIT_SEC=3600（恰好上限）→ 保留',
    parseRateLimitSeconds('3600', { fallback: DEFAULT_RATE_LIMIT_WAIT_SEC, allowZero: true, warn: noWarn }), 3600);
  check('M3 WAIT_SEC=0 仍表示不重试',
    parseRateLimitSeconds('0', { fallback: DEFAULT_RATE_LIMIT_WAIT_SEC, allowZero: true, warn: noWarn }), 0);
  check('M4 MAX_WAIT_SEC=999999999999 → 回落默认',
    parseRateLimitSeconds('999999999999', { fallback: DEFAULT_RATE_LIMIT_MAX_WAIT_SEC, warn: noWarn }),
    DEFAULT_RATE_LIMIT_MAX_WAIT_SEC);
  check('M5 MAX_WAIT_SEC=0 → 回落默认（单次上限不接受 0）',
    parseRateLimitSeconds('0', { fallback: DEFAULT_RATE_LIMIT_MAX_WAIT_SEC, warn: noWarn }), DEFAULT_RATE_LIMIT_MAX_WAIT_SEC);

  // P) 生产装配路径（buildConfig）: 「WAIT_SEC=0 = 不重试」必须在 env → config 这一跳成立。
  //    把 call site 的 allowZero 改成 false 时，P2 必须转红（实测: 未加这组断言前该变异全绿）。
  const pDefault = buildConfig({ [COOKIE_ENV]: 'selfcheck=1' });
  check('P1 默认装配: 预算与单次上限取默认常量',
    [pDefault.rateLimitBudgetMs, pDefault.rateLimitMaxSingleWaitMs],
    [DEFAULT_RATE_LIMIT_WAIT_SEC * 1000, DEFAULT_RATE_LIMIT_MAX_WAIT_SEC * 1000]);
  const pZero = buildConfig({ [COOKIE_ENV]: 'selfcheck=1', RUNANYTIME_RATE_LIMIT_WAIT_SEC: '0' });
  check('P2 WAIT_SEC=0 装配后预算为 0（=关闭等待）', pZero.rateLimitBudgetMs, 0);
  const pCustom = buildConfig({
    [COOKIE_ENV]: 'selfcheck=1',
    RUNANYTIME_RATE_LIMIT_WAIT_SEC: '300',
    RUNANYTIME_RATE_LIMIT_MAX_WAIT_SEC: '120',
  });
  check('P3 自定义值按秒装配成毫秒',
    [pCustom.rateLimitBudgetMs, pCustom.rateLimitMaxSingleWaitMs], [300000, 120000]);
  check('P4 环境变量名拼错(未知变量)不改变默认装配',
    buildConfig({ [COOKIE_ENV]: 'selfcheck=1', RUNANYTIME_RATE_LIMIT_WAIT: '0' }).rateLimitBudgetMs,
    DEFAULT_RATE_LIMIT_WAIT_SEC * 1000);

  console.log(`自检结果: ${total - failed}/${total} 通过`);
  if (failed > 0) process.exitCode = 1;
}

if (require.main === module) {
  if (process.argv.includes('--selfcheck')) {
    selfcheck().catch((error) => {
      if (error instanceof SelfcheckOverflowError) {
        // 干净 FAIL: 不静默挂死到 timeout（旧表现是 exit 124）
        console.error(`FAIL  ${error.message}`);
        console.error('自检中断: 桩调用已超限，上方的 FAIL 即为根因');
      } else {
        console.error(`${LOG_PREFIX} 自检异常: ${error?.message || error}`);
      }
      process.exitCode = 1;
    });
  } else {
    main().catch(async (error) => {
      await sendResult(TASK_TITLE, `❌ 发生异常：执行异常: ${error.message || String(error)}`);
      process.exitCode = 1;
    });
  }
}

module.exports = {
  MAX_RATE_LIMIT_WAIT_SEC,
  MISSING_COOKIE_NOTICE,
  RunAnytimeClient,
  RunAnytimeError,
  buildConfig,
  describeConfigError,
  describeRateLimitFailure,
  formatResult,
  formatReward,
  formatSeconds,
  formatShanghaiMonth,
  hasLeadingZeroBits,
  matchesAlertRouting,
  mergeCookie,
  normalizeCookie,
  parseBoolean,
  parseNonNegativeInteger,
  parsePositiveInteger,
  parseRateLimitSeconds,
  parseRetryAfterMs,
  planRateLimitWait,
  runCheckin,
  selfcheck,
  solvePow,
};
