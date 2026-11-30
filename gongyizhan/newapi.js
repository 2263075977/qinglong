#!/usr/bin/env node
/**
 * cron: 20 8 * * *
 * new Env('New-API 签到');
 * description: New-API 生态多站点每日签到(new-api / one-api / one-hub / veloera),按站点分组执行
 *
 * 环境变量:
 *   METAPI_ACCOUNTS_JSON   账号数组,或 {"accounts":[...],"logDir":"..."} 形式的对象
 *   METAPI_CONFIG_PATH     配置文件路径(默认 /ql/data/config/metapi_accounts.json),
 *                          仅在 METAPI_ACCOUNTS_JSON 未设置时读取
 *
 * 账号字段:
 *   siteUrl         必填,站点根地址(不要带 /api 后缀)
 *   platform        必填,new-api | one-api | one-hub | veloera
 *   accessToken     必填,系统访问令牌(Bearer)
 *   siteName        可选,通知里显示的站名,缺省用 siteUrl
 *   username        可选,同站多账号时用于区分
 *   platformUserId  可选,站点要求 New-API-User 头时填;缺省时从访问令牌或 /api/user/self 推断
 *   extraCookies    可选,cookie 兜底路径额外拼接的 cookie 串
 *
 * 示例:
 *   METAPI_ACCOUNTS_JSON='[{"siteName":"某公益站","siteUrl":"https://example.com",
 *     "platform":"new-api","accessToken":"<token>","platformUserId":123}]'
 *
 * 运行要求: Node.js >= 18(依赖内置全局 fetch,本文件不再打包 undici)
 *
 * 说明: 本文件原先是从上游 metapi 打包出来的压缩产物(内含 undici),
 * 2026-11-30 重写为可读源码。对外契约(环境变量 / 输出格式 / 通知标题 / 日志路径)保持不变,
 * 仅修正错误分类 —— 详见 classifyError() 上方注释。
 */
'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

const TASK_TITLE = 'MetAPI 签到';
const TASK_TITLE_FAILED = 'MetAPI 签到发生异常';
const LOG_PREFIX = '[metapi]';

const DEFAULT_CONFIG_PATH = '/ql/data/config/metapi_accounts.json';
const DEFAULT_LOG_DIR = '/ql/data/log/metapi-checkin';

const SUPPORTED_PLATFORMS = new Set(['new-api', 'one-api', 'one-hub', 'veloera']);

// 主路径超时:站点常在签到请求里同步写库,30s 与上游打包版本一致
const REQUEST_TIMEOUT_MS = 30000;
// cookie 兜底是"试试看"性质的附加路径,给更短的超时,避免单个候选拖住整站
const COOKIE_REQUEST_TIMEOUT_MS = 10000;

// 分类文案里回显服务端原文的长度上限。R3 的目的:下次再误判时,原文就在通知里,
// 不用重新抓包猜。太长会撑爆通知,200 字符足够认出是哪一条服务端文案。
const RAW_MESSAGE_MAX_LEN = 200;

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/132.0.0.0 Safari/537.36';

const STATUS_TEXT = { success: '成功', skipped: '跳过', failed: '失败' };

// 青龙通知链路的失效提醒分流关键词表(与 Node-RED function node 维护的那份一致)。
// 进通知的外部文本必须过 noticeSafe(),否则服务端文案里的 invalid / expired
// 会把网络类、接口类失败灌进失效提醒 Bot(spec: logging-and-notify)。
const ALERT_KEYWORDS =
  '已失效,无效用户,失效,cookie失效,ck失效,登录失效,账号失效,账号过期,重新登录,发生异常,invalid,expired';

// 关键词收口后的中性占位。占位自身必须**不含**任何分流关键词,否则等于把刚剔掉的词塞回去
// (实测踩过: 写成「含失效分流关键词」时，占位自己带上了「失效」)。
const NOTICE_PLACEHOLDER = '原文已隐去（详见面板日志）';
const OTHER_PLACEHOLDER = '未识别的错误（原文已隐去，详见面板日志）';

// ---------------------------------------------------------------------------
// 错误类
//
// type 决定顶层/单账号如何翻译文案:
//   auth                 凭证确实不可用(401 / unauthorized / 令牌无效)
//   credential_not_seen  站点没看到凭证(多为域名变更、跨域 301 丢 Authorization 头)
//   challenge            站点要求人机校验,脚本不做破解,交人工
//   endpoint             接口地址不存在(站点未实现签到接口 / 路由写错)
//   network              网络层失败(超时 / DNS / 连接被重置)
//   config               本地配置问题(JSON 语法、字段缺失、Node 版本过低)
//   other                未能归类,原文透出
// ---------------------------------------------------------------------------

class MetapiError extends Error {
  constructor(type, message) {
    super(message);
    this.name = 'MetapiError';
    this.type = type;
  }
}

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

function trimOrUndefined(value) {
  if (typeof value !== 'string') return undefined;
  return value.trim() || undefined;
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error ?? 'Unknown error');
}

function truncate(text, max = RAW_MESSAGE_MAX_LEN) {
  const value = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

/**
 * 收集需要脱敏的凭证值:accessToken 本体,以及 extraCookies 里的每个 cookie 值。
 *
 * 为什么 extraCookies 也要脱:服务端可能把收到的 Cookie 头回显在错误体里,而错误体要进
 * 通知(R3 要求回显原始 message)。只脱 accessToken 会让 cookie 值原样进聊天窗口。
 */
function collectSecrets(accessToken, extraCookies) {
  const values = new Set();
  const token = trimOrUndefined(accessToken);
  if (token) {
    values.add(token);
    if (token.toLowerCase().startsWith('bearer ')) values.add(token.slice(7).trim());
  }
  const extra = trimOrUndefined(extraCookies);
  if (extra) {
    values.add(extra);
    for (const segment of extra.split(';')) {
      const index = segment.indexOf('=');
      if (index < 0) continue;
      const value = segment.slice(index + 1).trim();
      // 太短的值不脱:否则 "foo=1" 会把正文里所有 "1" 都换掉,得不偿失
      if (value.length >= 4) values.add(value);
    }
  }
  return Array.from(values).filter(Boolean);
}

/**
 * 抹掉文本里出现的完整凭证。
 *
 * 为什么需要:服务端偶尔把收到的 Authorization/cookie 回显在错误体里,而错误体要进通知
 * (R3 要求回显原始 message)。不打这一层,一次误判就会把 accessToken 推到聊天窗口。
 */
function redactSecrets(text, accessToken, extraCookies) {
  let out = String(text ?? '');
  for (const value of collectSecrets(accessToken, extraCookies)) {
    out = out.split(value).join('<token:***>');
  }
  return out;
}

/** 与青龙 Node-RED 侧等价的失效分流匹配(标题+正文拼接后整体判定) */
function matchesAlertRouting(text) {
  const lower = String(text ?? '').toLowerCase();
  const compact = lower.replace(/\s+/g, '');
  return ALERT_KEYWORDS.split(',')
    .map((keyword) => keyword.trim())
    .filter(Boolean)
    .some((keyword) => lower.includes(keyword) || compact.includes(keyword.replace(/\s+/g, '')));
}

/**
 * 进通知前对**外部文本**(服务端 message / 站点地址)做关键词收口。
 *
 * 非凭证类失败只要带上服务端原文,就可能因为原文里的 invalid / expired 被青龙灌进
 * 失效提醒 Bot(spec 明文禁止)。命中即换成中性占位,原文只进面板日志。
 */
function noticeSafe(text) {
  const value = String(text ?? '');
  return matchesAlertRouting(value) ? NOTICE_PLACEHOLDER : value;
}

/**
 * 把 JSON.parse 的原始消息压成「不含输入片段」的安全描述。
 *
 * 为什么不能直接拼 V8 的原文:实测 JSON.parse 会把出错位置附近的**原始输入**嵌进消息,
 * 坏配置里紧邻出错的 accessToken 前若干字符会因此进通知与面板日志:
 *   Unexpected token 's', ..."essToken":sk-LEAKCAN"... is not valid JSON
 * 这里只保留错误类别与位置,输入片段一个字都不留。
 */
function describeJsonParseError(error) {
  const raw = errorText(error);
  const lineColumn = raw.match(/line\s+(\d+)\s+column\s+(\d+)/i);
  const position = raw.match(/position\s+(\d+)/i)?.[1];
  let reason;
  if (/unexpected end of json input/i.test(raw)) {
    reason = '内容不完整（括号或字符串未闭合）';
  } else {
    const expected = raw.match(/^(expected\s+.+?)(?:\s+in json|\s+at position|$)/i);
    const token = raw.match(/unexpected token '((?:[^'\\]|\\.){1,2})/i)?.[1];
    if (expected) reason = expected[1];
    else if (token) reason = `出现意外字符 '${token}'`;
    else reason = '语法不合法';
  }
  const where = lineColumn
    ? `（第 ${lineColumn[1]} 行第 ${lineColumn[2]} 列）`
    : position
      ? `（字节位置 ${position}）`
      : '';
  return `${reason}${where}`;
}

function toFiniteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text) return null;
  const num = Number(text);
  return Number.isFinite(num) ? num : null;
}

/** 服务端金额字段只接受真数字,其余一律按 0 计(避免 "invalid" 之类字符串污染换算) */
function toAmount(value) {
  const num = toFiniteNumber(value);
  return num == null ? 0 : num;
}

/** 奖励字段:数字或 "1,000 积分" 这类带修饰的字符串都见过,取其中第一个数字 */
function parseReward(value) {
  const direct = toFiniteNumber(value);
  if (direct != null) return direct > 0 ? direct : 0;
  if (typeof value !== 'string') return 0;
  const match = value.trim().replace(/,/g, '').match(/[-+]?\d+(?:\.\d+)?/);
  if (!match) return 0;
  const num = Number(match[0]);
  return !Number.isFinite(num) || num <= 0 ? 0 : num;
}

/** 奖励优先用「余额差」,拿不到或差值非正时才退回响应里的 reward 字段 */
function computeReward(balanceBefore, balanceAfter, declaredReward) {
  if (Number.isFinite(balanceBefore) && Number.isFinite(balanceAfter)) {
    const diff = Number(balanceAfter) - Number(balanceBefore);
    if (Number.isFinite(diff) && diff > 0) return Math.round(diff * 1e6) / 1e6;
  }
  return declaredReward;
}

function formatDateStamp(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}${month}${day}`;
}

// ---------------------------------------------------------------------------
// 错误分类器
//
// 历史教训(2026-11-30):压缩产物的判定是「message 里含 'access token' 就算凭据失效」。
// 站点在**没收到凭证头**时回的是「无权进行此操作,未登录且未提供 access token」,
// 于是被报成「凭据已过期或无效,请手动更新 accessToken」,把用户引向换 token 的无效操作。
// 真因是 siteUrl 域名已变更 → 301 到新域名 → Node fetch 跟随跨域重定向会丢弃 Authorization 头。
//
// 所以判定拆成四档,顺序**不可交换**:
//   ① 服务端明说"没收到凭证"  → credential_not_seen(要抢在 ① 的 HTTP 401 之前,理由见下)
//   ② auth                 凭证真的不可用(401 / unauthorized / 令牌无效)
//   ③ credential_not_seen  其余"站点没看到凭证"的迹象(未登录/无权/缺 user id 头)
//   ④ challenge            人机校验
//
// 为什么① 反而要抢在 ② 之前:2026-11-30 实测旧域名 wzw.pp.ua(301 → wzw.de5.net,
// fetch 跟随跨域重定向丢掉 Authorization 头)回的是
//   HTTP 401: {"success":false,"message":"无权进行此操作，未登录且未提供 access token"}
// 直接不带凭证请求 de5.net 也是这条。也就是说**同一个 401 状态码**,
// 「文案说没收到」和「文案说收到了但不认」是两种完全不同的成因,必须按文案分流:
//   - 401 + 未提供/未登录      → 站点没看到凭证(域名/重定向问题)
//   - 401 + unauthorized/无效 → 凭证真的不能用(换 token)
// 若一律判 auth,2026-11-30 那次误判会原样复发。
// 例外之外,auth 仍然优先:单纯的 401 不会被下面几条"网页文案"抢走。
// ---------------------------------------------------------------------------

function isAuthFailure(message) {
  const text = String(message ?? '');
  if (!text) return false;
  const lower = text.toLowerCase();
  // fetchJson 把非 200 抛成 `HTTP 401: <body>`,这是最硬的鉴权信号
  if (/http\s+401\b/.test(lower)) return true;
  if (lower.includes('unauthorized')) return true;
  if (lower.includes('invalid token')) return true;
  if (lower.includes('token invalid')) return true;
  if (lower.includes('access token invalid')) return true;
  if (lower.includes('access token expired')) return true;
  if (lower.includes('token expired')) return true;
  // 2026-11-30 实测 wzw.de5.net 对**无效**令牌回的是 HTTP 200 + "无权进行此操作，access token 无效"，
  // 中文失败文案不会命中上面那几条英文模式，必须单独覆盖，否则会被下面的
  // "无权进行此操作" 误归到 credential_not_seen。
  // 「失效」必须显式列出:只写「无效/已过期」时，「令牌已失效」「凭证已失效」「访问令牌已失效」
  // 会落到 other 档、把服务端原文直接透出去(trellis-check 实测)。
  if (/token\s*(无效|已失效|失效|已过期|过期)/i.test(text)) return true;
  if (/(令牌|访问令牌|凭证)\s*(无效|已失效|失效|已过期|过期)/.test(text)) return true;
  return false;
}

/**
 * 服务端**明说"没有收到凭证"**的那几条文案。
 *
 * 这一组必须抢在 isAuthFailure 之前判,因为它会和 `HTTP 401` 同时出现:
 * 2026-11-30 实测旧域名 wzw.pp.ua(301 → wzw.de5.net,跨域重定向丢弃 Authorization 头)
 * 回的就是 `HTTP 401: {"success":false,"message":"无权进行此操作,未登录且未提供 access token"}`。
 * 若按"401 一律判 auth",这条会被报成"凭据已过期",用户又会去换一个本来有效的 token ——
 * 正是本任务要修的那个误判。
 *
 * 判据是文案在说"没收到"("未提供/未登录"),而不是"收到了但不认"(invalid/unauthorized)。
 * 后者不在这组里,仍然走 auth。
 */
function isExplicitCredentialNotSeen(message) {
  const text = String(message ?? '');
  if (!text) return false;
  const lower = text.toLowerCase();
  if (text.includes('未提供 access token') || text.includes('未提供access token')) return true;
  if (lower.includes('no access token')) return true;
  if (lower.includes('access token missing')) return true;
  if (lower.includes('access token is required')) return true;
  if (text.includes('未登录')) return true;
  if (lower.includes('not login') || lower.includes('not logged')) return true;
  return false;
}

function isCredentialNotSeen(message) {
  // 先复用"服务端明说没收到"的那一组,避免两处规则各自漂移
  if (isExplicitCredentialNotSeen(message)) return true;
  const text = String(message ?? '');
  if (!text) return false;
  const lower = text.toLowerCase();
  if (text.includes('无权进行此操作') || text.includes('未授权')) return true;
  // 站点抱怨缺少用户 ID 头,同样属于"凭证没被识别全",指向 siteUrl / platformUserId
  if (lower.includes('new-api-user')) return true;
  if (lower.includes('user id')) return true;
  return false;
}

function isChallengeRequired(message) {
  const text = String(message ?? '');
  if (!text) return false;
  const lower = text.toLowerCase();
  if (lower.includes('turnstile')) return true;
  if (lower.includes('challenge')) return true;
  if (lower.includes('acw_sc__v2')) return true;
  if (lower.includes('cdn_sec_tc')) return true;
  return /var\s+arg1\s*=/.test(text);
}

function isEndpointMissing(message) {
  const lower = String(message ?? '').toLowerCase();
  if (!lower) return false;
  if (lower.includes('invalid url (post /api/user/checkin)')) return true;
  if (lower.includes('http 404') && lower.includes('/api/user/checkin')) return true;
  if (lower.includes('checkin endpoint not found')) return true;
  if (lower.includes('checkin is not supported') || lower.includes('check-in is not supported')) return true;
  if (lower.includes('does not support checkin') || lower.includes('not support checkin')) return true;
  return false;
}

function isNetworkFailure(message) {
  const lower = String(message ?? '').toLowerCase();
  if (!lower) return false;
  return (
    lower.includes('timeout') ||
    lower.includes('enotfound') ||
    lower.includes('econnrefused') ||
    lower.includes('econnreset') ||
    lower.includes('etimedout') ||
    lower.includes('network') ||
    lower.includes('fetch failed') ||
    lower.includes('socket hang up')
  );
}

/** 站点是否已签过 —— 这是成功路径(正常结束),不能被算作失败 */
function isAlreadyCheckedIn(message) {
  const text = trimOrUndefined(String(message ?? ''));
  if (!text) return false;
  const lower = text.toLowerCase();
  if (lower.includes('already checked in')) return true;
  if (lower.includes('already signed')) return true;
  if (lower.includes('already sign in')) return true;
  return (
    text.includes('今日已签到') ||
    text.includes('今天已签到') ||
    text.includes('今天已经签到') ||
    text.includes('今日已经签到') ||
    text.includes('已经签到') ||
    text.includes('已签到') ||
    text.includes('重复签到') ||
    text.includes('签到过')
  );
}

function credentialNotSeenVerdict(rawForNotice) {
  return {
    type: 'credential_not_seen',
    status: 'failed',
    message:
      '站点未识别到 accessToken（常见于 siteUrl 已变更或重定向丢失 Authorization 头），' +
      `请核对 siteUrl 与 accessToken（原始: ${rawForNotice}）`,
  };
}

/**
 * 把一条错误 message 归类成 { type, status, message, raw }。
 *
 * 判定顺序硬编码:
 *   explicitCredentialNotSeen → auth → credentialNotSeen → challenge → endpoint → network → other
 *
 * 第一档是硬证据换来的例外:服务端明说"未提供/未登录"时,即便外层是 HTTP 401 也属"没看到凭证",
 * 详见 isExplicitCredentialNotSeen() 的注释。除这一档之外,auth 仍然优先于 credentialNotSeen。
 *
 * 两个易错点(均已踩过):
 *   ① **匹配用全量 message**,truncate 只用于展示。先截断再匹配会把 200 字符之后的
 *      "unauthorized" 丢掉,长 body 一律落 other(实测: HTTP 400 + padding + message)。
 *   ② 进通知的 message 里那段「原始: …」必须先过 noticeSafe():endpoint / network 这类
 *      非凭证失败一旦把服务端原文的 invalid / expired 透进通知,就会被灌进失效提醒 Bot。
 *      原文(已脱敏/截断)放在 verdict.raw,只写面板日志。
 */
function classifyError(message, accessToken, extraCookies) {
  const full = String(message ?? '');
  const raw = truncate(redactSecrets(full, accessToken, extraCookies));
  const rawForNotice = noticeSafe(raw);
  const verdict = (type, status, text) => ({ type, status, message: text, raw });

  if (isExplicitCredentialNotSeen(full)) return verdict('credential_not_seen', 'failed', credentialNotSeenVerdict(rawForNotice).message);
  if (isAuthFailure(full)) {
    // spec 明文要求凭证类失败文案至少覆盖「已失效」（表里无「过期」）与「重新登录」,
    // 否则只能靠标题里的「发生异常」兜住,分流意图不明确。
    return verdict(
      'auth',
      'failed',
      `accessToken 已失效或无效，请重新登录站点后更新 accessToken（原始: ${rawForNotice}）`,
    );
  }
  if (isCredentialNotSeen(full)) return verdict('credential_not_seen', 'failed', credentialNotSeenVerdict(rawForNotice).message);
  if (isChallengeRequired(full)) {
    return verdict('challenge', 'skipped', `站点要求人机校验（Turnstile/acw_sc__v2），需人工处理（原始: ${rawForNotice}）`);
  }
  if (isEndpointMissing(full)) {
    // 不回显服务端原文:实测形如 `Invalid URL (POST /api/user/checkin)`,里面的 invalid
    // 在分流关键词表里 → 非凭证类失败被灌进失效提醒 Bot(spec 明文禁止)。
    // 原文已脱敏后放在 verdict.raw,由 logVerdict 写面板日志,定位信息不丢。
    return verdict('endpoint', 'failed', '接口地址不存在或站点不支持签到接口（/api/user/checkin），请核对 siteUrl 与 platform');
  }
  if (isNetworkFailure(full)) {
    return verdict('network', 'failed', `网络错误: ${rawForNotice}`);
  }
  return verdict('other', 'failed', matchesAlertRouting(raw) ? OTHER_PLACEHOLDER : raw);
}

/** 日志侧统一出口:通知只拿 message,原文(已脱敏)只进面板日志 */
function logVerdict(label, verdict) {
  console.warn(`${LOG_PREFIX} ❌ ${label}: ${verdict.message}`);
  if (verdict.raw && !verdict.message.includes(verdict.raw)) {
    console.warn(`${LOG_PREFIX}    原始响应(已脱敏/截断): ${verdict.raw}`);
  }
}

// ---------------------------------------------------------------------------
// HTTP 层
//
// 只用 Node 内置全局 fetch。原压缩产物把 undici 整个打包进来(400KB+)是为了在旧 Node
// 上也能跑;青龙默认 Node 20,直接用内置 fetch 即可。Node < 18 由 main() 给出中文提示。
// ---------------------------------------------------------------------------

async function fetchJson(url, options = {}, dependencies = {}) {
  // 可注入 fetch:离线自检(--selfcheck)靠它保证不发真实网络请求
  const doFetch = dependencies.fetch ?? fetch;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, REQUEST_TIMEOUT_MS);

  // 调用方可以额外传入 signal(与打包版本一致:任一信号 abort 都生效)
  const external = options.signal;
  const onExternalAbort = () => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener('abort', onExternalAbort, { once: true });
  }

  const headers = new Headers(options.headers ?? {});
  if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');

  try {
    const response = await doFetch(url, {
      ...options,
      body: options.body ?? undefined,
      headers,
      signal: controller.signal,
    });
    if (response.status !== 200) {
      // 形态固定为 `HTTP <code>: <body>`,分类器靠 `HTTP 401` 识别硬性鉴权失败
      throw new MetapiError('endpoint', `HTTP ${response.status}: ${await response.text()}`);
    }
    return await response.json();
  } catch (error) {
    if (timedOut) throw new MetapiError('network', `Request timeout after ${REQUEST_TIMEOUT_MS}ms`);
    if (error instanceof MetapiError) throw error;
    if (error instanceof Error && error.message.startsWith('HTTP ')) throw error;
    throw new MetapiError('network', `Network error: ${errorText(error)}`);
  } finally {
    clearTimeout(timer);
    if (external) external.removeEventListener('abort', onExternalAbort);
  }
}

/**
 * cookie 兜底路径用的原始请求:拿到文本即可,不校验 HTTP 状态码。
 *
 * 为什么不能校验状态码:这类站点失败时也常回 HTTP 200 + {"success":false,...},
 * 有的分支回 403 但 body 里才是真正原因。原打包版本同样只在 body 里找消息。
 */
async function fetchText(url, options = {}, timeoutMs = COOKIE_REQUEST_TIMEOUT_MS, dependencies = {}) {
  const doFetch = dependencies.fetch ?? fetch;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const response = await doFetch(url, { ...options, signal: controller.signal });
    return await response.text();
  } catch (error) {
    if (timedOut) throw new MetapiError('network', `Request timeout after ${timeoutMs}ms`);
    if (error instanceof MetapiError) throw error;
    throw new MetapiError('network', `Network error: ${errorText(error)}`);
  } finally {
    clearTimeout(timer);
  }
}

/** 从访问令牌里读 user id(部分分支把 id 放在 JWT 的 id/sub 里) */
function decodeUserIdFromToken(accessToken) {
  const token = trimOrUndefined(accessToken);
  if (!token) return null;
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
    if (typeof payload?.id === 'number' && payload.id > 0) return payload.id;
    if (typeof payload?.sub === 'string' || typeof payload?.sub === 'number') {
      const parsed = Number.parseInt(String(payload.sub), 10);
      if (!Number.isNaN(parsed) && parsed > 0) return parsed;
    }
  } catch {
    // 不是 JWT(多数站点发的是 sk- 前缀的随机串),正常回落
  }
  return null;
}

// ---------------------------------------------------------------------------
// 平台实现
// ---------------------------------------------------------------------------

class BasePlatform {
  platformName = 'unknown';
  /** 配额换算单位:100 万配额 = 1 美元,不同分支对 unit 的定义不同 */
  quotaUnit = 5e5;

  /** 依赖注入:hook 在这里注入 fetch 桩,让离线自检不发真实请求 */
  constructor(dependencies = {}) {
    this.dependencies = dependencies;
  }

  /** 统一出口:所有平台请求都走这里,便于注入 fetch 桩 */
  request(url, options) {
    return fetchJson(url, options, this.dependencies);
  }

  authHeaders(accessToken) {
    return { Authorization: `Bearer ${accessToken}` };
  }

  browserHeaders(siteUrl) {
    let origin;
    try {
      origin = new URL(siteUrl).origin;
    } catch {
      origin = String(siteUrl ?? '').replace(/\/$/, '');
    }
    return {
      Origin: origin,
      Referer: `${origin}/console/personal`,
      'X-Requested-With': 'XMLHttpRequest',
    };
  }

  /** 平台是否需要 / 如何推断 user id;one-api 系只要 Bearer,不需要 */
  async resolveUserId() {
    return undefined;
  }

  parseJsonSafe(text) {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  /** 响应里的业务错误消息(不同分支分别用 message / error.message / msg) */
  extractResponseMessage(payload) {
    if (typeof payload?.message === 'string' && payload.message.trim()) return payload.message.trim();
    if (typeof payload?.error?.message === 'string' && payload.error.message.trim()) {
      return payload.error.message.trim();
    }
    if (typeof payload?.msg === 'string' && payload.msg.trim()) return payload.msg.trim();
    return '';
  }

  /** 从 HTML 错误页(Cloudflare Tunnel 等)里抽一句可读摘要 */
  extractHtmlErrorSummary(html) {
    const text = String(html ?? '').trim();
    if (!text || !/<html|<!doctype/i.test(text)) return null;
    let title = text.match(/<title>\s*([^<]+?)\s*<\/title>/i)?.[1]?.trim() || '';
    if (title.includes('|')) title = title.split('|')[0]?.trim() || title;
    if (!title && /cloudflare tunnel error/i.test(text)) title = 'Cloudflare Tunnel error';
    if (!title) return null;
    const code = (text.match(/<span[^>]*>\s*Error\s*<\/span>\s*<span[^>]*>\s*(\d{3,4})\s*<\/span>/i) ||
      text.match(/\bError\s*(\d{3,4})\b/i))?.[1];
    return code ? `${title} (Error ${code})` : title;
  }

  /**
   * 把 `HTTP 4xx: <body>` 提炼成可读消息(保留状态码前缀,分类器依赖 `HTTP 401`)。
   * 非 HTTP 类错误原样返回 message。
   */
  formatRequestErrorMessage(error) {
    const text = typeof error?.message === 'string' ? error.message.trim() : '';
    if (!text) return null;
    const match = text.match(/^(HTTP\s+\d+):\s*([\s\S]+)$/);
    if (!match) return text;
    const [, prefix, body] = match;
    const payload = this.parseJsonSafe(body);
    const message = this.extractResponseMessage(payload);
    if (message) return `${prefix}: ${message}`;
    const summary = this.extractHtmlErrorSummary(body);
    return summary ? `${prefix}: ${summary}` : text;
  }

  /** cookie 兜底候选:按原顺序去重;extraCookies 追加在每个候选之后 */
  buildCookieCandidates(accessToken, extraCookies) {
    const raw = String(accessToken ?? '').trim();
    if (!raw) return [];
    const token = raw.startsWith('Bearer ') ? raw.slice(7).trim() : raw;
    const extra = trimOrUndefined(extraCookies);
    const withExtra = (value) => {
      if (!extra) return value;
      return value ? `${value}; ${extra}` : extra;
    };
    const candidates = [];
    // 只有本身长得像 cookie 段(k=v)时才原样试,否则会白跑一次
    if (token.includes('=')) candidates.push(withExtra(token));
    candidates.push(withExtra(`session=${token}`));
    candidates.push(withExtra(`token=${token}`));
    return Array.from(new Set(candidates));
  }

  /** cookie 兜底的轻量请求:解析 JSON;命中 HTML 人机校验页则抛出带 acw_sc__v2 标记的错误 */
  async fetchJsonWithCookie(url, options = {}) {
    const headers = { 'User-Agent': BROWSER_UA, ...(options.headers ?? {}) };
    if (headers.cookie && !headers.Cookie) {
      headers.Cookie = headers.cookie;
      delete headers.cookie;
    }
    const text = await fetchText(url, { ...options, headers }, COOKIE_REQUEST_TIMEOUT_MS, this.dependencies);
    if (!text) return null;
    const payload = this.parseJsonSafe(text);
    if (payload) return payload;
    // 不做 acw_sc__v2 求解、不重试、不回写 cookie:魔改站另有 anyrouter.js,
    // 这里只把"需要人工"这个事实说清楚,避免每天一条含糊的解析失败。
    if (/var\s+arg1\s*=|acw_sc__v2|cdn_sec_tc/i.test(text)) {
      throw new MetapiError('challenge', `HTML 人机校验页(acw_sc__v2/cdn_sec_tc): ${truncate(text, 120)}`);
    }
    throw new Error(`响应不是 JSON: ${truncate(text, 120)}`);
  }

  async fetchUserSelfByCookie(siteUrl, accessToken, userId, extraCookies) {
    for (const cookie of this.buildCookieCandidates(accessToken, extraCookies)) {
      try {
        const headers = { Cookie: cookie };
        if (userId != null) headers['New-Api-User'] = String(userId);
        const payload = await this.fetchJsonWithCookie(`${siteUrl}/api/user/self`, { headers });
        if (payload?.success && payload?.data) return payload;
      } catch {
        // 单个候选失败不中断,继续下一个(与打包版本一致)
      }
    }
    return null;
  }

  /**
   * cookie 兜底签到:先试老分支的 /api/user/sign_in,再试新式 /api/user/checkin。
   * 简化版 —— 不做挑战重试、不做 user id 探测(见 design 的有意能力收缩)。
   */
  async tryCookieCheckin(siteUrl, accessToken, userId, extraCookies) {
    const browser = this.browserHeaders(siteUrl);
    const month = new Date().toISOString().slice(0, 7);
    let failureMessage;

    for (const cookie of this.buildCookieCandidates(accessToken, extraCookies)) {
      // ① 老分支:/api/user/sign_in
      try {
        const payload = await this.fetchJsonWithCookie(`${siteUrl}/api/user/sign_in`, {
          method: 'POST',
          body: '{}',
          headers: { Cookie: cookie, ...browser },
        });
        if (payload?.success) {
          return {
            result: {
              success: true,
              message: payload.message || 'checked in',
              reward: payload.data?.reward?.toString(),
            },
          };
        }
        const message = this.extractResponseMessage(payload);
        if (!failureMessage && message) failureMessage = message;
      } catch (error) {
        const message = this.formatRequestErrorMessage(error);
        if (!failureMessage && message) failureMessage = message;
      }

      // ② 新式:/api/user/checkin(先按月 GET 预热,部分分支据此记录当月签到)
      // 预热失败不阻断 POST:老实现用的是非抛错的原始请求,这里保持等价行为
      try {
        const headers = { Cookie: cookie, ...browser };
        if (userId != null) headers['New-Api-User'] = String(userId);
        try {
          await this.fetchJsonWithCookie(`${siteUrl}/api/user/checkin?month=${month}`, { headers });
        } catch {
          // 预热仅是日历初始化,失败(404/405/非 JSON)直接忽略
        }
        const payload = await this.fetchJsonWithCookie(`${siteUrl}/api/user/checkin`, {
          method: 'POST',
          body: '{}',
          headers,
        });
        if (payload?.success) {
          return {
            result: {
              success: true,
              message: payload.message || 'checkin success',
              reward: (payload.data?.reward ?? payload.data?.quota_awarded)?.toString(),
            },
          };
        }
        const message = this.extractResponseMessage(payload);
        if (message) failureMessage = message;
      } catch (error) {
        const message = this.formatRequestErrorMessage(error);
        if (message) failureMessage = message;
      }
    }

    return { result: null, failureMessage };
  }

  /** 主路径失败后是否值得再试 cookie:只在"看着像没拿到凭证/页面不是 JSON"时才试 */
  shouldFallbackToCookieCheckin(message) {
    if (!message) return true;
    const lower = String(message).toLowerCase();
    if (lower.includes('unexpected token')) return true;
    if (lower.includes('not valid json')) return true;
    if (lower.includes('<html')) return true;
    if (lower.includes('new-api-user')) return true;
    if (lower.includes('access token')) return true;
    if (lower.includes('unauthorized')) return true;
    if (lower.includes('forbidden')) return true;
    if (lower.includes('not login') || lower.includes('not logged')) return true;
    if (lower.includes('invalid url (post /api/user/checkin)')) return true;
    if (lower.includes('http 404') && lower.includes('/api/user/checkin')) return true;
    if (lower.includes('请打开网站')) return true;
    const text = String(message);
    if (text.includes('未登录') || text.includes('未提供')) return true;
    return false;
  }
}

class NewApiPlatform extends BasePlatform {
  platformName = 'new-api';
  quotaUnit = 5e5;

  /**
   * new-api 各分支对 user id 头的命名互不相同,一次性全塞(成本 4 行,兼容收益大)。
   * 传了 platformUserId 才加,否則只发 Authorization。
   */
  authHeaders(accessToken, userId) {
    const headers = { Authorization: `Bearer ${accessToken}` };
    if (userId != null) {
      const value = String(userId);
      headers['New-API-User'] = value;
      headers['Veloera-User'] = value;
      headers['voapi-user'] = value;
      headers['User-id'] = value;
      headers['Rix-Api-User'] = value;
      headers['neo-api-user'] = value;
    }
    return headers;
  }

  /**
   * 推断 user id:配置 > 令牌里的 id > 用 /api/user/self 现查。
   * 原打包版本还有 gob 二进制抠 id 与 1/10/100 暴力探测,那两条只服务魔改站,
   * 已按要求裁掉(魔改站有 anyrouter.js 独立脚本)。
   */
  async resolveUserId(siteUrl, accessToken, platformUserId) {
    if (typeof platformUserId === 'number' && platformUserId > 0) return platformUserId;
    const fromToken = decodeUserIdFromToken(accessToken);
    if (fromToken != null) return fromToken;
    try {
      const payload = await this.request(`${siteUrl}/api/user/self`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      const id = payload?.data?.id;
      if (typeof id === 'number' && id > 0) return id;
    } catch {
      // 查不到就不带 user id 头继续走,失败原因由后续步骤透出
    }
    return undefined;
  }

  /**
   * new-api 的余额口径:balance 只取 quota(不扣 used_quota),
   * quota 字段给的是「累计额度」(quota + used_quota)。保持原口径,避免奖励差值变号。
   */
  parseBalance(data) {
    const quota = toAmount(data?.quota) / this.quotaUnit;
    const used = toAmount(data?.used_quota) / this.quotaUnit;
    return {
      balance: quota,
      used,
      quota: quota + used,
      todayIncome: Number.isFinite(data?.today_income) ? data.today_income / this.quotaUnit : undefined,
      todayQuotaConsumption: Number.isFinite(data?.today_quota_consumption)
        ? data.today_quota_consumption / this.quotaUnit
        : undefined,
    };
  }

  async checkin(siteUrl, accessToken, userId, extraCookies) {
    let failureMessage;
    try {
      const headers = { ...this.authHeaders(accessToken, userId), ...this.browserHeaders(siteUrl) };
      const month = new Date().toISOString().slice(0, 7);
      // 预热:部分分支对当月签到日历做初始化,跳过它会让 POST 报"未找到记录"。
      // **失败不中断**:老实现用的是非抛错的原始请求(fetchJsonRaw),若某站对
      // `GET /api/user/checkin?month=` 回 404/405,新实现不能因此从"能签"变成"失败"。
      try {
        await this.request(`${siteUrl}/api/user/checkin?month=${month}`, { headers });
      } catch (error) {
        console.warn(
          `${LOG_PREFIX} ⚠️ ${siteUrl} 签到日历预热失败(不影响签到主流程): ` +
            truncate(redactSecrets(errorText(error), accessToken, extraCookies)),
        );
      }
      const payload = await this.request(`${siteUrl}/api/user/checkin`, {
        method: 'POST',
        body: '{}',
        headers,
      });
      if (payload?.success) {
        return {
          success: true,
          message: payload.message || 'checkin success',
          reward: (payload.data?.reward ?? payload.data?.quota_awarded)?.toString(),
        };
      }
      const message = this.extractResponseMessage(payload);
      if (message) failureMessage = message;
    } catch (error) {
      const message = this.formatRequestErrorMessage(error);
      if (message) failureMessage = message;
    }

    if (failureMessage && !this.shouldFallbackToCookieCheckin(failureMessage)) {
      return { success: false, message: failureMessage };
    }

    const cookieAttempt = await this.tryCookieCheckin(siteUrl, accessToken, userId, extraCookies);
    if (cookieAttempt.result) return cookieAttempt.result;
    if (!failureMessage && cookieAttempt.failureMessage) failureMessage = cookieAttempt.failureMessage;
    return { success: false, message: failureMessage || 'checkin failed' };
  }

  async getBalance(siteUrl, accessToken, userId, extraCookies) {
    let failureMessage = null;
    try {
      // 鉴权头走 this.authHeaders:NewApi 分支一次性带齐 6 个 user id 头
      const payload = await this.request(`${siteUrl}/api/user/self`, {
        headers: this.authHeaders(accessToken, userId),
      });
      if (payload?.success && payload?.data) return this.parseBalance(payload.data);
      const message = this.extractResponseMessage(payload);
      if (message) failureMessage = message;
    } catch (error) {
      const message = this.formatRequestErrorMessage(error);
      if (message) failureMessage = message;
    }

    // cookie 兼底只用于救命:失败时不回传 payload(只回 null),所以这里没有可读消息可拾。
    // 失败原因统一以主路径的 failureMessage 为准 —— 它最接近真因(如"未提供 access token")。
    const cookiePayload = await this.fetchUserSelfByCookie(siteUrl, accessToken, userId, extraCookies);
    if (cookiePayload?.success && cookiePayload?.data) return this.parseBalance(cookiePayload.data);
    throw new Error(failureMessage || 'failed to fetch balance');
  }
}

class OneApiPlatform extends BasePlatform {
  platformName = 'one-api';
  quotaUnit = 5e5;

  /** one-api 的口径与 new-api 不同:balance 要扣掉已用额度 */
  parseBalance(data) {
    const quota = toAmount(data?.quota) / this.quotaUnit;
    const used = toAmount(data?.used_quota) / this.quotaUnit;
    return {
      balance: quota - used,
      used,
      quota,
      todayIncome: Number.isFinite(data?.today_income) ? data.today_income / this.quotaUnit : undefined,
      todayQuotaConsumption: Number.isFinite(data?.today_quota_consumption)
        ? data.today_quota_consumption / this.quotaUnit
        : undefined,
    };
  }

  async checkin(siteUrl, accessToken) {
    try {
      const payload = await this.request(`${siteUrl}/api/user/checkin`, {
        method: 'POST',
        headers: this.authHeaders(accessToken),
      });
      if (payload?.success) {
        return {
          success: true,
          message: payload.message || 'Check-in successful',
          reward: payload.data?.reward?.toString(),
        };
      }
      return { success: false, message: payload?.message || 'Check-in failed' };
    } catch (error) {
      return { success: false, message: errorText(error) };
    }
  }

  async getBalance(siteUrl, accessToken) {
    const payload = await this.request(`${siteUrl}/api/user/self`, {
      headers: this.authHeaders(accessToken),
    });
    return this.parseBalance(payload?.data);
  }
}

class OneHubPlatform extends OneApiPlatform {
  // one-hub 是 one-api 的派生分支,行为一致,只是部分站点对返回文案做了本地化
  platformName = 'one-hub';
}

class VeloeraPlatform extends NewApiPlatform {
  platformName = 'veloera';
  quotaUnit = 1e6;

  /** veloera 只需要三个 user id 头,且余额单位是 100 万 */
  veloeraHeaders(accessToken, userId) {
    const headers = { Authorization: `Bearer ${accessToken}` };
    if (userId != null) {
      const value = String(userId);
      headers['Veloera-User'] = value;
      headers['New-API-User'] = value;
      headers['User-id'] = value;
    }
    return headers;
  }

  parseBalance(data) {
    const quota = toAmount(data?.quota) / this.quotaUnit;
    const used = toAmount(data?.used_quota) / this.quotaUnit;
    return {
      balance: quota - used,
      used,
      quota,
      todayIncome: Number.isFinite(data?.today_income) ? data.today_income / this.quotaUnit : undefined,
      todayQuotaConsumption: Number.isFinite(data?.today_quota_consumption)
        ? data.today_quota_consumption / this.quotaUnit
        : undefined,
    };
  }

  async getBalance(siteUrl, accessToken, userId) {
    const payload = await this.request(`${siteUrl}/api/user/self`, {
      headers: this.veloeraHeaders(accessToken, userId),
    });
    return this.parseBalance(payload?.data);
  }
}

function createPlatform(platformName, dependencies = {}) {
  switch (platformName) {
    case 'new-api':
      return new NewApiPlatform(dependencies);
    case 'one-api':
      return new OneApiPlatform(dependencies);
    case 'one-hub':
      return new OneHubPlatform(dependencies);
    case 'veloera':
      return new VeloeraPlatform(dependencies);
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// 配置解析
//
// 配置错误一律抛 MetapiError('config'),由顶层 catch 输出中文指引 —— 这类失败不是
// 凭证失效,文案里不出现"已失效/重新登录",否则会被灌进青龙的失效提醒 Bot。
// ---------------------------------------------------------------------------

function requireField(raw, field, index) {
  const value = trimOrUndefined(raw);
  if (!value) {
    throw new MetapiError('config', `第 ${index + 1} 个账号缺少必需字段: ${field}`);
  }
  return value;
}

function optionalNumberField(raw, field, index) {
  if (raw == null || raw === '') return undefined;
  const num = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(num)) {
    throw new MetapiError('config', `第 ${index + 1} 个账号的字段 ${field} 不是有效数字`);
  }
  return num;
}

function parseAccount(raw, index) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new MetapiError('config', `第 ${index + 1} 个账号必须是 JSON 对象`);
  }
  const siteUrl = requireField(raw.siteUrl, 'siteUrl', index);
  const platform = requireField(raw.platform, 'platform', index);
  const accessToken = requireField(raw.accessToken, 'accessToken', index);
  if (!SUPPORTED_PLATFORMS.has(platform)) {
    throw new MetapiError(
      'config',
      `第 ${index + 1} 个账号的 platform 不受支持: ${platform}(可选: ${[...SUPPORTED_PLATFORMS].join(' / ')})`,
    );
  }
  const siteName = trimOrUndefined(raw.siteName) ?? siteUrl;
  const username = trimOrUndefined(raw.username);
  const platformUserId = optionalNumberField(raw.platformUserId, 'platformUserId', index);
  const extraCookies = trimOrUndefined(raw.extraCookies);
  return {
    siteName,
    siteUrl,
    platform,
    accessToken,
    ...(username ? { username } : {}),
    ...(platformUserId != null ? { platformUserId } : {}),
    ...(extraCookies ? { extraCookies } : {}),
  };
}

function parseConfig(raw) {
  if (Array.isArray(raw)) {
    return { accounts: raw.map(parseAccount), logDir: DEFAULT_LOG_DIR };
  }
  if (!raw || typeof raw !== 'object') {
    throw new MetapiError('config', '配置必须是账号数组,或 {"accounts": [...]} 形式的对象');
  }
  if (!Array.isArray(raw.accounts)) {
    throw new MetapiError('config', '配置里的 accounts 必须是数组');
  }
  return {
    accounts: raw.accounts.map(parseAccount),
    logDir: trimOrUndefined(raw.logDir) ?? DEFAULT_LOG_DIR,
  };
}

/**
 * 读配置。JSON 语法错的文案**不得**包含 JSON.parse 的原始消息 —— V8 会回显输入片段,
 * 坏 JSON 里紧邻出错的 accessToken 前若干字符会因此进通知与面板日志(F 类回归点)。
 * 这里只给错误类别 + 行列定位 + 排查提示,原文一个字不输出。
 */
function configJsonError(where, error) {
  const hint = '大概率是引号 / 逗号 / 括号不匹配';
  return new MetapiError(
    'config',
    `${where} 的 JSON 格式非法：${describeJsonParseError(error)}。${hint}（为防令牌泄漏，不回显原文）。`,
  );
}

function loadConfig() {
  const envJson = trimOrUndefined(process.env.METAPI_ACCOUNTS_JSON);
  if (envJson) {
    let parsed;
    try {
      parsed = JSON.parse(envJson);
    } catch (error) {
      // 只把 JSON 语法错误包装成"格式非法";字段级错误由 parseAccount 自己给出定位信息
      throw configJsonError('环境变量 METAPI_ACCOUNTS_JSON', error);
    }
    console.log(`${LOG_PREFIX} 配置来源: 环境变量 METAPI_ACCOUNTS_JSON`);
    return parseConfig(parsed);
  }

  const configPath = trimOrUndefined(process.env.METAPI_CONFIG_PATH) ?? DEFAULT_CONFIG_PATH;
  if (fs.existsSync(configPath)) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (error) {
      throw configJsonError(`配置文件 ${configPath}`, error);
    }
    console.log(`${LOG_PREFIX} 配置来源: 配置文件 ${configPath}`);
    return parseConfig(parsed);
  }

  return { accounts: [], logDir: DEFAULT_LOG_DIR };
}

// ---------------------------------------------------------------------------
// 单账号执行
// ---------------------------------------------------------------------------

function baseFields(account) {
  return {
    siteName: account.siteName,
    ...(account.username ? { username: account.username } : {}),
    platform: account.platform,
  };
}

function buildResult(account, status, message, extra = {}) {
  const result = { ...baseFields(account), status, message };
  if (extra.reward != null && extra.reward > 0) result.reward = extra.reward;
  if (extra.balanceBefore != null) result.balanceBefore = extra.balanceBefore;
  if (extra.balanceAfter != null) result.balanceAfter = extra.balanceAfter;
  return result;
}

async function runAccount(account) {
  const platform = createPlatform(account.platform);
  if (!platform) {
    return buildResult(account, 'failed', `Unsupported platform: ${account.platform}`);
  }

  const label = account.username ? `${account.siteName} / ${account.username}` : account.siteName;
  console.log(`${LOG_PREFIX} ⏳ ${label} (${account.platform})`);
  const accessToken = account.accessToken;
  const extraCookies = account.extraCookies;
  const userId = await platform.resolveUserId(account.siteUrl, accessToken, account.platformUserId);

  // ① 签到前余额:用于算奖励,同时充当"凭证是否被站点认出来"的探针
  let balanceBefore;
  try {
    const balance = await platform.getBalance(account.siteUrl, accessToken, userId, extraCookies);
    balanceBefore = balance.balance;
  } catch (error) {
    const verdict = classifyError(errorText(error), accessToken, extraCookies);
    // 能归类的错误直接定稿;归不了类的沿用旧行为继续走签到(签到会给出更具体的失败原因)
    if (verdict.type !== 'other') {
      logVerdict(label, verdict);
      return buildResult(account, verdict.status, verdict.message, { balanceBefore });
    }
  }

  // ② 签到
  let checkinResult;
  try {
    checkinResult = await platform.checkin(account.siteUrl, accessToken, userId, extraCookies);
  } catch (error) {
    const verdict = classifyError(errorText(error), accessToken, extraCookies);
    logVerdict(label, verdict);
    return buildResult(account, verdict.status, verdict.message, { balanceBefore });
  }

  const alreadyCheckedIn = isAlreadyCheckedIn(checkinResult.message);
  if (!checkinResult.success && !alreadyCheckedIn) {
    const verdict = classifyError(checkinResult.message, accessToken, extraCookies);
    const message = verdict.message || '签到失败';
    logVerdict(label, { ...verdict, message });
    return buildResult(account, verdict.status, message, { balanceBefore });
  }

  // ③ 签到后余额:算奖励;拿不到不算失败(签到本身已经成功)
  let balanceAfter;
  try {
    const balance = await platform.getBalance(account.siteUrl, accessToken, userId, extraCookies);
    balanceAfter = balance.balance;
  } catch {
    // 忽略:奖励退回响应里的 reward 字段
  }

  const reward = computeReward(balanceBefore, balanceAfter, parseReward(checkinResult.reward));
  const message = alreadyCheckedIn ? '今日已签到' : checkinResult.message || '签到成功';
  console.log(`${LOG_PREFIX} ✅ ${label}: ${message}`);
  return buildResult(account, 'success', message, { reward, balanceBefore, balanceAfter });
}

// ---------------------------------------------------------------------------
// 调度:按 platform:siteUrl 分组,组内串行(同站限流友好),组间并发
// ---------------------------------------------------------------------------

function groupBySite(accounts) {
  const groups = new Map();
  for (const account of accounts) {
    const key = `${account.platform}:${account.siteUrl}`;
    const bucket = groups.get(key) ?? [];
    bucket.push(account);
    groups.set(key, bucket);
  }
  return groups;
}

async function runAll(groups) {
  const settled = await Promise.allSettled(
    Array.from(groups.values()).map(async (accounts) => {
      const rows = [];
      for (const account of accounts) {
        try {
          rows.push(await runAccount(account));
        } catch (error) {
          // 单个账号异常绝不中断整轮(多账号 / 多站点场景的硬要求)。
          // 异常文案要进通知,所以先脱敏再收口关键词(未知异常也可能回显响应体)。
          const detail = noticeSafe(redactSecrets(errorText(error), account.accessToken, account.extraCookies));
          rows.push({ ...baseFields(account), status: 'failed', message: `执行异常: ${detail}` });
        }
      }
      return rows;
    }),
  );
  return settled.filter((item) => item.status === 'fulfilled').flatMap((item) => item.value);
}

// ---------------------------------------------------------------------------
// 输出:格式与打包产物逐字一致(通知正文就是这几行)
// ---------------------------------------------------------------------------

function summarize(results) {
  return results.reduce(
    (acc, item) => {
      acc[item.status] = (acc[item.status] ?? 0) + 1;
      return acc;
    },
    { success: 0, skipped: 0, failed: 0 },
  );
}

function formatAccountLine(result) {
  const label = result.username ? `${result.siteName} / ${result.username}` : result.siteName;
  const statusText = STATUS_TEXT[result.status] ?? result.status;
  const rewardText = result.reward != null ? `，奖励: ${result.reward}` : '';
  return `- [${statusText}] ${label}: ${result.message}${rewardText}`;
}

function buildSummary(results) {
  const counts = summarize(results);
  return [
    `成功: ${counts.success}`,
    `跳过: ${counts.skipped}`,
    `失败: ${counts.failed}`,
    '',
    ...results.map(formatAccountLine),
  ].join('\n');
}

// ---------------------------------------------------------------------------
// JSONL 日志
// ---------------------------------------------------------------------------

async function appendJsonl(logDir, record) {
  try {
    await fsp.mkdir(logDir, { recursive: true });
    const file = path.join(logDir, `checkin_${formatDateStamp(new Date())}.log`);
    await fsp.appendFile(file, `${JSON.stringify(record)}\n`, 'utf8');
  } catch (error) {
    // 日志只是留档,写不进去不许影响签到与通知(打包版本在这里会直接抛穿整轮)
    console.error(`${LOG_PREFIX} ⚠️ 日志写入失败(${logDir}): ${errorText(error)}`);
  }
}

// ---------------------------------------------------------------------------
// 通知
// ---------------------------------------------------------------------------

/**
 * 发送青龙通知。找不到 ./sendNotify 或发送失败时降级为 console.log(绝不让通知问题中断任务)。
 * 成功侧 / 失败侧分开两条,标题与打包版本一致 —— 青龙的 Node-RED 分流靠标题+正文里的关键词。
 */
async function sendNotification(title, content) {
  try {
    const mod = require('./sendNotify');
    const send = typeof mod === 'function' ? mod : mod?.sendNotify ?? mod?.default;
    if (typeof send === 'function') {
      await send(title, content);
      return true;
    }
    console.error(`${LOG_PREFIX} ⚠️ 未找到可用的青龙通知模块(./sendNotify),本次未发送通知`);
  } catch (error) {
    console.error(`${LOG_PREFIX} ⚠️ 青龙通知发送失败: ${errorText(error)}`);
  }
  console.log(`\n${title}\n${content}`);
  return false;
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function main() {
  if (typeof fetch !== 'function' || typeof AbortController !== 'function') {
    throw new MetapiError(
      'config',
      `需要 Node.js 18 及以上版本(本脚本依赖内置全局 fetch),当前版本: ${process.version}\n` +
        '请在青龙面板里升级 Node 镜像(建议 node:20)后重跑。',
    );
  }

  const config = loadConfig();
  if (config.accounts.length === 0) {
    // 账号为空不是错误(与打包版本一致,不算失败),但必须说清楚“为什么没跑”
    const envSet = Boolean(trimOrUndefined(process.env.METAPI_ACCOUNTS_JSON));
    const configPath = trimOrUndefined(process.env.METAPI_CONFIG_PATH) ?? DEFAULT_CONFIG_PATH;
    console.warn(
      `${LOG_PREFIX} ⚠️ 未找到任何账号配置: ` +
        (envSet
          ? '环境变量 METAPI_ACCOUNTS_JSON 已设置,但里面没有任何账号'
          : `METAPI_ACCOUNTS_JSON 未设置,且配置文件 ${configPath} 不存在`),
    );
    console.log(buildSummary([]));
    return;
  }

  const groups = groupBySite(config.accounts);
  console.log(
    `${LOG_PREFIX} 共 ${config.accounts.length} 个账号 / ${groups.size} 个站点(组内串行、组间并发),日志目录: ${config.logDir}`,
  );

  const results = await runAll(groups);
  for (const result of results) {
    await appendJsonl(config.logDir, { timestamp: new Date().toISOString(), ...result });
  }

  const okResults = results.filter((item) => item.status !== 'failed');
  const failedResults = results.filter((item) => item.status === 'failed');
  if (okResults.length > 0) await sendNotification(TASK_TITLE, buildSummary(okResults));
  if (failedResults.length > 0) await sendNotification(TASK_TITLE_FAILED, buildSummary(failedResults));

  console.log(buildSummary(results));
}

/**
 * 顶层兜底:任何异常都不能让用户看到裸堆栈(spec: error-handling)。
 * 配置类失败给固定中文指引并不加"发生异常"字样(避免把配置问题灌进失效提醒 Bot),
 * 其余异常统一 `❌ 发生异常:执行失败`。
 */
async function handleFatalError(error) {
  const message = error instanceof MetapiError ? error.message : `未知错误: ${errorText(error)}`;
  const isConfig = error instanceof MetapiError && error.type === 'config';
  console.error(`${LOG_PREFIX} ❌ 执行失败`);
  console.error(`${LOG_PREFIX} ${message}`);
  const content = isConfig
    ? `❌ 未完成签到:请检查环境变量配置\n\n${message}`
    : `❌ 发生异常:执行失败\n\n${message}`;
  try {
    await sendNotification(TASK_TITLE_FAILED, content);
  } catch (notifyError) {
    console.error(`${LOG_PREFIX} ⚠️ 失败通知未发出: ${errorText(notifyError)}`);
  } finally {
    process.exitCode = 1;
  }
}

// ---------------------------------------------------------------------------
// 离线自检: node gongyizhan/newapi.js --selfcheck
//
// 离线承诺:整个自检期间 globalThis.fetch 被换成「必抛桩」,任何忘记注入桩的代码路径
// 都会当场抛错,而不是悄悄发真实请求。需要验证 HTTP 行为的用例一律通过
// createPlatform(name, { fetch: 桩 }) / fetchJson(url, opts, { fetch: 桩 }) 注入。
// 反向验证法:把某个平台方法改回直接调用 fetch(),自检必须转红。
// 夹具一律虚构值,不得出现真实 token / 真实站点账号值(spec: quality-guidelines)。
// ---------------------------------------------------------------------------

async function runSelfcheck() {
  let count = 0;
  const failures = [];
  const record = (ok, name, detail) => {
    count += 1;
    if (ok) {
      console.log(`PASS ${name}`);
      return;
    }
    failures.push(name);
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  };
  const check = (name, actual, expected) =>
    record(Object.is(actual, expected), name, `got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);
  const checkTrue = (name, actual) => record(actual === true, name, `got ${JSON.stringify(actual)}`);

  const realFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error('selfcheck 不允许真实网络请求');
  };

  try {
    // ---- 分类器矩阵(含 F4 长消息 / F5 中文失效词) ----
    const classifyCases = [
      ['无权进行此操作，未登录且未提供 access token', 'credential_not_seen', 'failed'],
      [
        'HTTP 401: {"success":false,"message":"无权进行此操作，未登录且未提供 access token"}',
        'credential_not_seen',
        'failed',
      ],
      ['HTTP 401: {"message":"unauthorized"}', 'auth', 'failed'],
      ['invalid token', 'auth', 'failed'],
      ['token invalid', 'auth', 'failed'],
      ['access token expired', 'auth', 'failed'],
      ['令牌已过期', 'auth', 'failed'],
      ['令牌已失效', 'auth', 'failed'],
      ['凭证已失效', 'auth', 'failed'],
      ['访问令牌已失效', 'auth', 'failed'],
      ['access token 已失效', 'auth', 'failed'],
      ['Network error: fetch failed', 'network', 'failed'],
      ['Request timeout after 30000ms', 'network', 'failed'],
      ['invalid url (POST /api/user/checkin)', 'endpoint', 'failed'],
      ['HTTP 404: {"message":"not found"} /api/user/checkin', 'endpoint', 'failed'],
      ['站点要求 Turnstile 验证', 'challenge', 'skipped'],
      ['<html>var arg1 = "x"</html>', 'challenge', 'skipped'],
    ];
    for (const [message, wantType, wantStatus] of classifyCases) {
      const verdict = classifyError(message);
      check(`分类 ${wantType}/${wantStatus}: ${message.slice(0, 36)}`, `${verdict.type}/${verdict.status}`, `${wantType}/${wantStatus}`);
    }

    // ---- AC5b 旧域名误判回归 ----
    const oldDomain = classifyError(
      'HTTP 401: {"success":false,"message":"无权进行此操作，未登录且未提供 access token"}',
    );
    check('AC5b 旧域名归 credential_not_seen', oldDomain.type, 'credential_not_seen');
    checkTrue('AC5b 文案指向 siteUrl', oldDomain.message.includes('siteUrl'));
    checkTrue('AC5b 不出现「凭据已过期」', !oldDomain.message.includes('凭据已过期'));
    checkTrue('AC5b 不进失效提醒 Bot', matchesAlertRouting(oldDomain.message) === false);

    // ---- F3 auth 文案关键词 ----
    const authVerdict = classifyError('HTTP 401: {"message":"unauthorized"}');
    checkTrue('F3 auth 文案含「已失效」', authVerdict.message.includes('已失效'));
    checkTrue('F3 auth 文案含「重新登录」', authVerdict.message.includes('重新登录'));
    checkTrue('F3 auth 命中失效提醒 Bot', matchesAlertRouting(authVerdict.message) === true);

    // ---- F2 endpoint 不回显原文 ----
    const endpointVerdict = classifyError('invalid url (POST /api/user/checkin)');
    checkTrue('F2 endpoint 通知文案不含 invalid', !/invalid/i.test(endpointVerdict.message));
    checkTrue('F2 endpoint 不进失效提醒 Bot', matchesAlertRouting(endpointVerdict.message) === false);
    checkTrue('F2 endpoint 原文保留在 verdict.raw', /invalid url/i.test(endpointVerdict.raw));

    // ---- F4 匹配用全量消息,截断只用于展示 ----
    const longVerdict = classifyError(`HTTP 400: ${'padding '.repeat(40)}"message":"unauthorized"`);
    check('F4 关键词在 200 字符之后仍判 auth', longVerdict.type, 'auth');
    checkTrue('F4 展示文案被截断到 200 字符以内', longVerdict.raw.length <= RAW_MESSAGE_MAX_LEN + 1);
    checkTrue('F4 通知文案长度可控', longVerdict.message.length <= 300);

    // ---- F2/F4 反向:网络 / 其它档位即使原文含失效关键词也不能进失效 Bot ----
    const expiredNetwork = classifyError('Network error: fetch failed, session expired');
    check('分流 网络档位判定', expiredNetwork.type, 'network');
    checkTrue('分流 network 原文含 expired 也不进失效 Bot', matchesAlertRouting(expiredNetwork.message) === false);
    const expiredOther = classifyError('请求失败: session expired');
    check('分流 未归类档位', expiredOther.type, 'other');
    checkTrue('分流 other 原文含 expired 也不进失效 Bot', matchesAlertRouting(expiredOther.message) === false);
    checkTrue('分流 占位文案自身无关键词', matchesAlertRouting(NOTICE_PLACEHOLDER) === false);
    checkTrue('分流 未识别占位无关键词', matchesAlertRouting(OTHER_PLACEHOLDER) === false);

    // ---- F7 脱敏:accessToken + extraCookies ----
    const fakeToken = 'sk-SELFTEST-TOKEN-0001';
    const fakeCookies = 'cf_clearance=SELFTESTCOOKIEVALUE; theme=dark';
    check(
      '脱敏 accessToken(JSON 形态)',
      redactSecrets(`{"accessToken":"${fakeToken}"}`, fakeToken),
      '{"accessToken":"<token:***>"}',
    );
    check(
      '脱敏 accessToken(Bearer 形态)',
      redactSecrets(`Authorization: Bearer ${fakeToken}`, `Bearer ${fakeToken}`),
      'Authorization: <token:***>',
    );
    const tokenVerdict = classifyError(
      `HTTP 401: unauthorized token=${fakeToken} cookie=${fakeCookies}`,
      fakeToken,
      fakeCookies,
    );
    checkTrue('F7 token 不进通知文案', !tokenVerdict.message.includes(fakeToken));
    checkTrue('F7 extraCookies 值不进通知文案', !tokenVerdict.message.includes('SELFTESTCOOKIEVALUE'));
    checkTrue('F7 verdict.raw 也不含 token', !tokenVerdict.raw.includes(fakeToken));

    // ---- F1 坏 JSON 不得泄漏 token 片段 ----
    const leakedToken = 'sk-SELFTEST-LEAK-0001';
    const badJson = `[{"siteUrl":"https://example.invalid","platform":"new-api","accessToken":${leakedToken}}]`;
    for (const bad of [badJson, '{"a":1,}', '{"a" 1}', '[']) {
      let description = '';
      try {
        JSON.parse(bad);
      } catch (error) {
        description = describeJsonParseError(error);
      }
      checkTrue(`F1 描述无输入回显: ${bad.slice(0, 14)}`, !/\.\.\."/.test(description));
      checkTrue(`F1 描述不含令牌前缀: ${bad.slice(0, 14)}`, !description.includes('sk-'));
      checkTrue(`F1 描述长度可控: ${bad.slice(0, 14)}`, description.length <= 120);
    }
    const consoleLines = [];
    const originalConsole = { log: console.log, warn: console.warn, error: console.error };
    let configError = null;
    try {
      console.log = (...args) => consoleLines.push(args.join(' '));
      console.warn = (...args) => consoleLines.push(args.join(' '));
      console.error = (...args) => consoleLines.push(args.join(' '));
      process.env.METAPI_ACCOUNTS_JSON = badJson;
      try {
        loadConfig();
      } catch (error) {
        configError = error;
      }
    } finally {
      console.log = originalConsole.log;
      console.warn = originalConsole.warn;
      console.error = originalConsole.error;
      delete process.env.METAPI_ACCOUNTS_JSON;
    }
    const terminalOut = consoleLines.join('\n');
    checkTrue('F1 坏 JSON 抛 config 错误', configError instanceof MetapiError && configError.type === 'config');
    checkTrue('F1 config 文案有错误类别与排查提示', /JSON 格式非法/.test(configError?.message ?? '') && /引号/.test(configError?.message ?? ''));
    checkTrue('F1 config 文案不含 token 片段', !/SELFTEST-LEAK|sk-SELF/i.test(configError?.message ?? ''));
    checkTrue('F1 终端输出不含 token 片段', !/SELFTEST-LEAK|sk-SELF/i.test(terminalOut));
    checkTrue(
      'F1 配置失败通知不命中失效分流',
      matchesAlertRouting(`❌ 未完成签到:请检查环境变量配置\n\n${configError?.message ?? ''}`) === false,
    );

    // ---- HTTP 层错误形态(注入桩,不发真实请求) ----
    let httpError = null;
    try {
      await fetchJson('https://example.invalid/api/user/self', {}, {
        fetch: async () => new Response('{"message":"unauthorized"}', { status: 401 }),
      });
    } catch (error) {
      httpError = error;
    }
    checkTrue('HTTP 层 401 抛 `HTTP 401: body`', /^HTTP 401: /.test(httpError?.message ?? ''));
    check('HTTP 层 401 归 auth', classifyError(httpError?.message ?? '').type, 'auth');

    let networkError = null;
    try {
      await fetchJson('https://example.invalid/api/user/self', {}, {
        fetch: async () => {
          throw new Error('fetch failed');
        },
      });
    } catch (error) {
      networkError = error;
    }
    check('HTTP 层网络异常归 network', classifyError(networkError?.message ?? '').type, 'network');

    // ---- F6 预热失败不阻断 POST ----
    const calls = [];
    const prewarmFailStub = async (url, options = {}) => {
      const target = String(url);
      const method = String(options.method ?? 'GET').toUpperCase();
      calls.push(`${method} ${target}`);
      if (target.includes('/api/user/checkin?month=')) {
        return new Response('{"success":false,"message":"not found"}', { status: 404 });
      }
      if (target.endsWith('/api/user/checkin') && method === 'POST') {
        return new Response('{"success":true,"message":"checkin success","data":{"reward":1}}', { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };
    const newApi = createPlatform('new-api', { fetch: prewarmFailStub });
    const checkinResult = await newApi.checkin('https://example.invalid', fakeToken, 1);
    checkTrue('F6 预热 404 仍走到 POST 并成功', checkinResult.success === true);
    checkTrue(
      'F6 确实发出了 POST /api/user/checkin',
      calls.some((item) => item === 'POST https://example.invalid/api/user/checkin'),
    );

    const calls2 = [];
    const prewarmThrowStub = async (url, options = {}) => {
      const target = String(url);
      const method = String(options.method ?? 'GET').toUpperCase();
      calls2.push(`${method} ${target}`);
      if (target.includes('?month=')) throw new Error('connect ECONNRESET');
      return new Response('{"success":true,"message":"already checked in"}', { status: 200 });
    };
    const checkinResult2 = await createPlatform('new-api', { fetch: prewarmThrowStub }).checkin(
      'https://example.invalid',
      fakeToken,
      1,
    );
    checkTrue('F6 预热网络异常仍走到 POST', checkinResult2.success === true);
    checkTrue('F6 预热异常未被误判为签到失败', calls2.some((item) => item.startsWith('POST ')));

    // ---- 输出格式(逐字对齐旧契约) ----
    check(
      '输出 失败行',
      formatAccountLine({ siteName: 'WONG公益站', platform: 'new-api', status: 'failed', message: 'x' }),
      '- [失败] WONG公益站: x',
    );
    check(
      '输出 成功行带奖励',
      formatAccountLine({ siteName: 'W', status: 'success', message: 'ok', reward: 1.5 }),
      '- [成功] W: ok，奖励: 1.5',
    );
    check(
      '输出 多账号 label',
      formatAccountLine({ siteName: 'W', username: 'u1', status: 'skipped', message: 's' }),
      '- [跳过] W / u1: s',
    );
    const summaryText = buildSummary([
      { siteName: 'A', status: 'success', message: 'ok' },
      { siteName: 'B', status: 'skipped', message: 'skip' },
      { siteName: 'C', status: 'failed', message: 'bad' },
    ]);
    const summaryLines = summaryText.split('\n');
    check('汇总 第1行', summaryLines[0], '成功: 1');
    check('汇总 第2行', summaryLines[1], '跳过: 1');
    check('汇总 第3行', summaryLines[2], '失败: 1');
    check('汇总 第4行为空行', summaryLines[3], '');
    check('汇总 明细行数', summaryLines.length, 7);

    // ---- 账号解析定位 ----
    let parseError = null;
    try {
      parseAccount({ siteUrl: 'https://example.invalid', platform: 'new-api' }, 1);
    } catch (error) {
      parseError = error;
    }
    checkTrue('解析 缺字段定位到第2个账号', /第 2 个账号/.test(parseError?.message ?? ''));
    checkTrue('解析 缺字段点名 accessToken', /accessToken/.test(parseError?.message ?? ''));
    let platformError = null;
    try {
      parseAccount({ siteUrl: 'https://example.invalid', platform: 'unknown-x', accessToken: 'x' }, 0);
    } catch (error) {
      platformError = error;
    }
    checkTrue('解析 非法 platform 定位到第1个账号', /第 1 个账号/.test(platformError?.message ?? ''));
    check('解析 最小合法账号', parseAccount({ siteUrl: 'https://example.invalid', platform: 'one-api', accessToken: 'x' }, 0).siteName, 'https://example.invalid');

    // ---- 其它纯函数 ----
    check('奖励 余额差优先', computeReward(1, 2.5, 9), 1.5);
    check('奖励 差值非正时回落 declared', computeReward(2.5, 2.5, 3), 3);
    check('奖励 带修饰字符串', parseReward('获得 1,000 积分'), 1000);
    checkTrue('已签到 中文识别', isAlreadyCheckedIn('今日已签到'));
    checkTrue('已签到 英文识别', isAlreadyCheckedIn('Already checked in today'));
    checkTrue('已签到 不误命中普通成功', isAlreadyCheckedIn('签到成功') === false);
    check('分组 按 platform:siteUrl', groupBySite([
      { platform: 'new-api', siteUrl: 'https://a.example' },
      { platform: 'new-api', siteUrl: 'https://a.example' },
      { platform: 'one-api', siteUrl: 'https://a.example' },
    ]).size, 2);
    checkTrue('createPlatform 未知平台返回 null', createPlatform('nope') === null);
  } finally {
    globalThis.fetch = realFetch;
  }

  console.log(`\n${LOG_PREFIX} 自检结果: ${count} 条断言，失败 ${failures.length} 条`);
  if (failures.length > 0) {
    console.log(`${LOG_PREFIX} FAIL 列表: ${failures.join(' | ')}`);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  if (process.argv.includes('--selfcheck')) {
    // 自检不走 main(),不会读配置 / 发通知 / 签到
    runSelfcheck().catch((error) => {
      console.error(`${LOG_PREFIX} 自检异常: ${errorText(error)}`);
      process.exitCode = 1;
    });
  } else {
    main().catch(handleFatalError);
  }
} else {
  // 导出纯函数供离线自测 / 单测使用(不触发网络与通知)
  module.exports = {
    MetapiError,
    classifyError,
    isAuthFailure,
    isExplicitCredentialNotSeen,
    isCredentialNotSeen,
    isChallengeRequired,
    isEndpointMissing,
    isNetworkFailure,
    isAlreadyCheckedIn,
    matchesAlertRouting,
    noticeSafe,
    describeJsonParseError,
    parseReward,
    computeReward,
    truncate,
    redactSecrets,
    decodeUserIdFromToken,
    parseAccount,
    parseConfig,
    loadConfig,
    createPlatform,
    groupBySite,
    summarize,
    formatAccountLine,
    buildSummary,
    fetchJson,
  };
}
