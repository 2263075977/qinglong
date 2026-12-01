#!/usr/bin/env node
// cron: 20 0,9 * * *
// new Env('古茗百万免单');
// description: 古茗茶饮点单小程序「百万免单」每日自动抽奖（AES-128-ECB 现签 + newton 主机绕开阿里云 WAF；命中免单券立即告警）
/**
 * 这条活动是什么（契约见 .trellis/spec/qinglong/guming-miandan.md，2026-12-01 真实抓包 + 本机重放实测）
 *   「古茗茶饮点单」小程序（wx1736dcbd36f4c055）的抽奖活动，2026-12-01 00:00:00 ~ 12-04 23:59:59，
 *   activityId=2126209726273167362。抽奖消耗 1 点活动库存，每天可抽 dailyDrawNum 次。
 *   ⚠️ 每日上限**只能读服务端字段 dailyDrawNum**：规则文案写「每天 10 次」，
 *      而实测同一账号 2026-12-01 10:54 该字段 = 100（当日真抽满 100 次）、12:03 再读 = 10。
 *      即它是运营可调的，**不要写死 10，也不要写死 100**。
 *   奖品量级：免单券 100 万张 / 买1送1 券 1 亿张 → 单次中免单约 1%。
 *
 * 为什么请求要加密（前端自加的壳，不是我们能省的）
 *   draw 的请求体与响应体都是 AES-128-ECB / Pkcs7 / base64，key 硬编码在小程序包 app.<hash>.js 里
 *   （混淆常量解码得到，见 spec 文档「AES key 与来源」）。响应可能是密文也可能是明文 JSON
 *   （实测：4292 限流时直接回明文 {"code":4292,...}），两种形态都要能判。
 *   index 接口接受明文 JSON，不必加密。
 *
 * 为什么用 newton 主机（本任务最关键的一条）
 *   h5api.gumingnc.com 被**阿里云 WAF 人机验证**拦截：HTTP 200 + text/html + 响应头 punish-loc: keepper。
 *   newton.gumingnc.com 与 newton-cdn.gumingnc.com 是同一后端，但没挂那套 WAF 策略 → 正常返回。
 *   所以脚本禁止使用 h5api，配置里写了也会被替换掉（不尝试解 WAF 挑战）。
 *
 * 环境变量
 *   GM_TOKEN       必需（或改用 GM_ACCOUNTS）。小程序 JWT，形如 eyJ0eXAiOiJKV1Qi...
 *   GM_USER_ID     必需（配 GM_TOKEN 时）。抓包里的 ws_userid
 *   GM_ACCOUNTS    多账号写法，JSON 数组（也可用 & 或换行分隔多个 JSON 对象）：
 *                  GM_ACCOUNTS='[{"token":"…","userId":"…","label":"主号"},{"token":"…","userId":"…"}]'
 *                  保序去重：同一 (token,userId) 只跑一次。
 *   GM_ACTIVITY_ID=2126209726273167362   活动 id（换活动要改）
 *   GM_INDEX_PATH / GM_DRAW_PATH         接口路径（**index 路径里含月份 december**，换月必须改，否则整理返回非 0）
 *   GM_HOSTS=newton.gumingnc.com,newton-cdn.gumingnc.com   逗号分隔，按顺序轮换
 *   GM_GAP_MS=5500       两次抽奖之间的基础间隔（实测连发必撞 4292；5.5s + 抖动可稳定连抽）
 *   GM_MAX_DRAW=0        0 = 抽满当日剩余；>0 时封顶（调试用）
 *   GM_DEVICE_TOKEN=     网易易盾设备指纹，**实测传空字符串即可**（服务端不校验）；留着是为了万一改成硬校验
 *   GM_TIMEOUT_MS=20000  单请求超时
 *   GM_PUSH=1            0 = 不发通知
 *   GM_NOTIFY_MODULE=<路径>  手动指定青龙通知模块
 *
 * 抓 JWT 的 4 步（2026-12-01 实测，JWT 寿命 exp-iat = 1015200 秒 ≈ 11.75 天，抓一次够用到活动结束）
 *   1. 微信里打开「古茗茶饮点单」小程序 → 进「百万免单」活动页，随便点一次抽奖
 *   2. 电脑端抓包工具（Charles / Surge / Proxyman）把**会话关键词设成 gumingnc.com**，
 *      在手机端把小程序走代理（不要写死某个路径，否则换活动抓不到）
 *   3. 找需要鉴权的请求（如 POST …/ump/lottery/draw/v2），复制请求头：
 *        · authorization 里的 JWT（Bearer 后面那一段，很长的三段式字符串）
 *        · ws_userid 的值（一串数字）
 *   4. 面板里新建两个环境变量：
 *        GM_TOKEN='eyJ0eXAiOiJKV1Qi…'
 *        GM_USER_ID='1234567890123456789'
 *
 * 计数真源是服务端 todayDrawCount
 *   本地计数只用来控制循环节奏。每 5 次成功读一次 index 校准，避免本地计数漂移。
 *   网络层失败（请求发出去但没拿到响应）时**绝不重抽**：先有限次轮询校准服务端计数
 *   （实测服务端计数器有数秒延迟，读一次就下结论会误判 —— 见 spec/error-handling.md
 *   的「快照要轮询读」），任一次读到 todayDrawCount 增长即按成功计入；
 *   全部读失败或始终未增长则**本轮收尾**，交给下一次 cron 用服务端计数自然对账。
 *   否则「响应丢了但服务端已扣次数」会被当成失败重抽，白扣一次。
 *   已发生的反面教材见 spec/error-handling.md「写接口空转」。
 *
 * 失败分类（见 spec/error-handling.md）
 *   transient  4292「活动太火爆」/ -2002「网络异常」/ HTTP 429 / 5xx / WAF HTML
 *              （**拿到了响应**，服务端明确说没做事）→ 就地退避重试，
 *              **不消耗次数、不进异常清单**
 *   network    请求发出去但**没拿到响应**（超时 / socket 断开）→ 不重抽，
 *              按上一节「轮询校准 → counted 或本轮收尾」处理，归外部依赖
 *   waf        2xx + HTML + 人机验证特征 → 换主机（不多扣次数）
 *   exhausted  次数用完 / 活动已结束 → 正常收尾，不算失败
 *   credential HTTP 401/403 或文案指未登录 → 中止该账号，文案含「已失效」「重新登录」分流关键词
 *   unknown    未知业务码 → 终止该账号并原文记录 code/msg（fail-closed，不猜、不死循环）；
 *              提示里带一句「若已改为硬校验易盾，请补 GM_DEVICE_TOKEN」
 */

'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');

const LOG_PREFIX = '[guming]';
const TASK_TITLE = '古茗百万免单';
const RERUN_CMD = 'node guming/miandan.js';

/* ------------------------------------------------------------------ */
/* 常量：接口 / 加密                                                   */
/* ------------------------------------------------------------------ */

// 小程序包 app.<hash>.js 里 `Q.prod.default = {type: U, key: Y}`，U/Y 由混淆常量解码得到：
//   {0:"6c>>e>",1:"257cb2",2:"7dc5@g4",3:"3@<mA:;h",4:"26edke",5:"7Aomk"}
//   逐段 slice(1)，每个字符 fromCharCode(c - (i << i%2) ^ +首字符) → "AES" / 下面这串 hex。
// 古茗换 key 时脚本会解密失败并报 schema_changed（提示重新逆向），不会静默失败。
const ENC_KEY_HEX = 'e88c817cb2ef49b595d876a0cbec0bdf';
const ENC_KEY = Buffer.from(ENC_KEY_HEX, 'hex');

const WEB_ORIGIN = 'https://h5.gumingnc.com';
const WEB_REFERER = 'https://h5.gumingnc.com/';
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 '
  + '(KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.80(0x18005046) NetType/4G '
  + 'Language/zh_CN miniProgram/wx1736dcbd36f4c055';

const CHANNEL_CODE = 20;   // 小程序渠道
const BRAND_ID = 1;        // 古茗
const CONSUME_TYPE = 0;    // 消耗库存的类型（consumptionConfigs[0].consumeType）

const DEFAULT_ACTIVITY_ID = '2126209726273167362';
// ⚠️ 路径里含月份 december：活动换月必须改（或配 GM_INDEX_PATH），否则 index 返回非 0
const DEFAULT_INDEX_PATH = '/newton-buyer/newton/buyer/ump/lottery/december/index';
const DEFAULT_DRAW_PATH = '/newton-buyer/newton/buyer/ump/lottery/draw/v2';
// 禁止清单：h5api 被阿里云 WAF 人机验证拦（200 + HTML + punish-loc: keepper），不要用
const FORBIDDEN_HOSTS = ['h5api.gumingnc.com'];
const DEFAULT_HOSTS = 'newton.gumingnc.com,newton-cdn.gumingnc.com';

const DEFAULT_TIMEOUT_MS = 20000;
const DEFAULT_GAP_MS = 5500;        // 抽奖基础间隔（实测 5.5s + 抖动可稳定连抽 95 次无 429）
const GAP_JITTER_MS = 2500;         // 随机抖动上限，避免固定节拍被风控
const BACKOFF_MS = 22000;           // 撞 4292 后的冷却（实测 22s 起有效）
const BACKOFF_JITTER_MS = 8000;
const MAX_RETRY_PER_SLOT = 4;       // 同一抽奖槽位最多尝试次数（只用于「拿到响应的 transient」）
const CALIBRATE_EVERY = 5;          // 每 N 次成功校准一次服务端计数
// 响应丢失后的校准轮询：服务端计数器有数秒延迟（spec/error-handling.md 实测可超过 8s），
// 读一次就判「未计次」会误判成可重抽 → 多扣一次。首读即增长就立刻结束，不无脑睡。
const CALIBRATE_POLL_ATTEMPTS = 3;  // 最多读 3 次（2 次等待，间隔见下）
const CALIBRATE_POLL_GAP_MS = 2500; // 两次校准读之间的等待
const ACCOUNT_GAP_MS = 3000;        // 多账号之间串行间隔（同 IP 突发会撞 4292）
const MAX_SLOTS_HARD_CAP = 500;     // 安全阀：任何情况下本账号单轮都不会超过这个抽奖数

// 业务码（来源：2026-12-01 实测）
const CODE_OK = '0';
const CODE_RATE_LIMITED = '4292';   // 活动太火爆了，稍后再试（实测伴随 HTTP 429）
const CODE_NETWORK_SOFT = '-2002';  // 网络异常，请稍后重试（实测伴随 HTTP 500）
const CRED_STATUS = new Set([401, 403]);

// 次数耗尽 / 活动结束类文案（正常收尾，不是故障）
const EXHAUSTED_RE = /次数|机会|上限|用完|已领完|已抽完|已结束|已下线|活动不存在/;
// 凭证类文案（服务端把「该换 JWT」写在 body 里，HTTP 仍是 200）
const CRED_TEXT_RE = /未登录|登录已失效|登录失效|请先登录|token\s*(?:已)?(?:失效|过期|无效)|凭证/i;

// 下游 Node-RED 分流关键词（与 spec/logging-and-notify.md 一致）
const ALERT_KEYWORDS = '已失效,无效用户,失效,cookie失效,ck失效,登录失效,账号失效,账号过期,重新登录,发生异常,invalid,expired';
const NOTICE_PLACEHOLDER = '步骤失败(详情见面板日志)'; // 占位文案自身必须不含关键词

/* ------------------------------------------------------------------ */
/* 错误类型                                                            */
/* ------------------------------------------------------------------ */

class GmError extends Error {
  constructor(type, message, details = {}) {
    super(message);
    this.name = 'GmError';
    // credential | transient | exhausted | unknown_business | schema_changed | config_missing | network | waf
    // network / waf 属于「请求没走到业务层」：可安全重试，且不计入失败清单
    this.type = type;
    this.details = details;
  }
}

/* ------------------------------------------------------------------ */
/* 日志与脱敏                                                          */
/* ------------------------------------------------------------------ */

// 凭证在服务端/日志里可能出现的名字：JWT 无 key 名时靠裸形态清洗兜底（见下）
const SECRET_KEYS = ['authorization', 'ws_userid', 'gm_token', 'token', 'cookie'];
const SECRET_RE = new RegExp(
  `(["']?)(?:${SECRET_KEYS.join('|')})\\1\\s*[:=]\\s*["']?[^"',}\\s]+`, 'gi');

function redactLog(text) {
  let out = String(text ?? '');
  // 1) Bearer 优先：`authorization: Bearer <jwt>` 若先过 key=value 规则，只会吃掉 "Bearer"
  //    这个词、把后面的 JWT 留在原地（实测踩过）。这里必须整段吞掉。
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]');
  // 2) 裸 JWT（三段式）：没有 key 名的场景（例如服务端把 token 塞进 msg）
  out = out.replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, 'eyJ***[redacted]');
  // 3) key=value / key: value / JSON "key":"value"
  out = out.replace(SECRET_RE, (m, q) => {
    const key = m.replace(/^["']?/, '').split(/[:=]/)[0];
    return `${q}${key}${q}:[redacted]`;
  });
  return out;
}

function log(msg) { console.log(`${LOG_PREFIX} ${redactLog(msg)}`); }
function logErr(msg) { console.error(`${LOG_PREFIX} ${redactLog(msg)}`); }
function logWarn(msg) { console.warn(`${LOG_PREFIX} ${redactLog(msg)}`); }

function maskSecret(secret) {
  const s = String(secret ?? '');
  if (s.length <= 20) return '***';
  return `${s.slice(0, 8)}***${s.slice(-4)}`;
}

function matchesAlertRouting(text) {
  const lower = String(text ?? '').toLowerCase();
  const compact = lower.replace(/\s+/g, '');
  return ALERT_KEYWORDS.split(',').map((k) => k.trim()).filter(Boolean)
    .some((k) => lower.includes(k) || compact.includes(k.replace(/\s+/g, '')));
}

// 外部文本进通知前逐处收口；凭证类自有文案不要过这个函数（否则会把该进失效 Bot 的通知改成中性文案）
function noticeSafe(text) {
  const t = redactLog(String(text ?? ''));
  return matchesAlertRouting(t) ? NOTICE_PLACEHOLDER : t;
}

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 「不知道」≠ 0：Number(null) === 0，直接用 Number 会把缺失的 dailyDrawNum 说成「0 次」
function intOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function str(value, fallback = '') {
  return typeof value === 'string' && value ? value : fallback;
}

// 服务端文本进通知前的收口：业务码只允许短标识符
function safeCode(code) {
  const c = String(code ?? '').trim();
  return /^-?[A-Za-z0-9_-]{1,32}$/.test(c) ? c : 'unknown';
}

// 服务端 msg 只保留可读的一段（进通知前还会再过 noticeSafe）
function safeMsg(msg) {
  const t = redactLog(String(msg ?? '')).replace(/\s+/g, ' ').trim();
  return t.length > 80 ? `${t.slice(0, 80)}…` : t;
}

function parseJsonLoose(text) {
  try {
    const obj = JSON.parse(text);
    return obj && typeof obj === 'object' ? obj : null;
  } catch {
    return null;
  }
}

function ymdShanghai(date = new Date()) {
  const t = new Date(date.getTime() + 8 * 3600 * 1000);
  return `${t.getUTCFullYear()}${String(t.getUTCMonth() + 1).padStart(2, '0')}${String(t.getUTCDate()).padStart(2, '0')}`;
}

function hhmmShanghai(date = new Date()) {
  const t = new Date(date.getTime() + 8 * 3600 * 1000);
  return `${String(t.getUTCHours()).padStart(2, '0')}:${String(t.getUTCMinutes()).padStart(2, '0')}`;
}

function base64UrlDecode(segment) {
  const s = String(segment ?? '').replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(s, 'base64').toString('utf8');
}

// JWT 的 exp（秒），失败返回 null。只用来做「快到期了」提醒，不参与鉴权。
function jwtExpiry(token) {
  const parts = String(token ?? '').split('.');
  if (parts.length < 3) return null;
  const payload = parseJsonLoose(base64UrlDecode(parts[1]));
  return payload ? intOrNull(payload.exp) : null;
}

// JWT 剩余小时数（null = 解析不出来）
function jwtHoursLeft(token, nowMs = Date.now()) {
  const exp = jwtExpiry(token);
  if (exp === null) return null;
  return Math.floor((exp * 1000 - nowMs) / 3600000);
}

/* ------------------------------------------------------------------ */
/* 加密层（AES-128-ECB / Pkcs7 / base64）                              */
/* ------------------------------------------------------------------ */

function encryptPayload(value) {
  const plain = typeof value === 'string' ? value : JSON.stringify(value);
  const cipher = crypto.createCipheriv('aes-128-ecb', ENC_KEY, null);
  return Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]).toString('base64');
}

function decryptPayload(b64) {
  const decipher = crypto.createDecipheriv('aes-128-ecb', ENC_KEY, null);
  return Buffer.concat([
    decipher.update(Buffer.from(String(b64).trim(), 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

// 判定「响应是不是密文」：base64 字符集且长度是 4 的倍数。
// JSON 以 { 开头，故明文 JSON 不会被误判（实测 4292 时服务端回的就是明文 JSON）。
function looksEncrypted(text) {
  const t = String(text ?? '').trim();
  if (!t || t.length % 4 !== 0) return false;
  return /^[A-Za-z0-9+/=\s]+$/.test(t);
}

// 解析响应体：密文先解密再 JSON.parse；两者都失败 → schema_changed（绝不回显响应原文）
function parseBody(text) {
  const raw = String(text ?? '').trim();
  if (!raw) throw new GmError('schema_changed', '响应体为空');
  const direct = parseJsonLoose(raw);
  if (direct) return { json: direct, encrypted: false };
  if (looksEncrypted(raw)) {
    let plain = '';
    try {
      plain = decryptPayload(raw);
    } catch {
      throw new GmError('schema_changed', '响应解密失败（AES key 可能已更换，需要重新逆向小程序包）');
    }
    const json = parseJsonLoose(plain);
    if (json) return { json, encrypted: true };
    throw new GmError('schema_changed', '解密后的响应不是 JSON 对象');
  }
  throw new GmError('schema_changed', '响应既不是 JSON 也不是可解密密文（接口结构可能已变更）');
}

/* ------------------------------------------------------------------ */
/* 业务码分类（纯函数，便于自检）                                       */
/* ------------------------------------------------------------------ */

// 返回 ok | transient | exhausted | credential | unknown_business
function classify(code, msg, httpStatus = 0) {
  const c = String(code ?? '').trim();
  const text = String(msg ?? '');
  const status = intOrNull(httpStatus) || 0;

  if (c === CODE_OK) return 'ok';
  // 1) 明确的瞬时类：先于凭证/文案判定，避免「网络异常」被后面的关键词带偏
  if (c === CODE_RATE_LIMITED || c === CODE_NETWORK_SOFT) return 'transient';
  if (status === 429) return 'transient';
  if (status >= 500) return 'transient';
  // 2) 凭证类：HTTP 401/403，或业务码/文案明说未登录。
  //    注意 4xx 不等于凭证失效（404/422 属接口问题），只认 401/403（见 spec/error-handling.md）
  if (CRED_STATUS.has(status)) return 'credential';
  if (CRED_TEXT_RE.test(text)) return 'credential';
  // 3) 次数耗尽 / 活动结束：正常收尾
  if (EXHAUSTED_RE.test(text)) return 'exhausted';
  return 'unknown_business';
}

/* ------------------------------------------------------------------ */
/* 配置解析                                                            */
/* ------------------------------------------------------------------ */

const MSG_MISSING = [
  '❌ 未配置环境变量 GM_TOKEN / GM_USER_ID（或 GM_ACCOUNTS）',
  '古茗小程序的 JWT 只能从小程序抓包取，抓法（4 步）:',
  '  1. 微信里打开「古茗茶饮点单」小程序 → 进「百万免单」活动页，随便点一次抽奖',
  '  2. 抓包工具把会话关键词设成 gumingnc.com，让手机端小程序走代理',
  '  3. 找需要鉴权的请求（如 POST …/ump/lottery/draw/v2），复制请求头:',
  '       · authorization 里 Bearer 后面那段 JWT',
  '       · ws_userid 的值（一串数字）',
  '  4. 面板里新建环境变量:',
  "       GM_TOKEN='eyJ0eXAiOiJKV1Qi…'",
  "       GM_USER_ID='1234567890123456789'",
  '  多账号用 GM_ACCOUNTS=\'[{"token":"…","userId":"…","label":"主号"}]\'（也可用 & 或换行分隔）',
  '  JWT 寿命约 11.75 天（exp - iat = 1015200 秒），到期前需重新抓一次。',
].join('\n');

const REFETCH_HOWTO = [
  '   👉 重新抓一次 JWT（抓包关键词写 gumingnc.com）:',
  '      1. 微信里打开「古茗茶饮点单」小程序 → 进「百万免单」活动页，随便点一次抽奖',
  '      2. 找 POST …/ump/lottery/draw/v2，复制请求头 authorization 里的 JWT 与 ws_userid',
  '      3. 整段替换面板里的 GM_TOKEN / GM_USER_ID（多账号改 GM_ACCOUNTS 里对应项）',
];

function splitAccountText(raw) {
  return String(raw || '')
    .split(/[\n&]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// 账号指纹：sha256(token|userId) 前 16 位。只用于保序去重，日志里不含明文凭证。
function fingerprint(token, userId) {
  return crypto.createHash('sha256').update(`${token}|${userId}`, 'utf8').digest('hex').slice(0, 16);
}

// JSON.parse 错误只保留「类别 + 位置」，绝不回显输入片段
// （V8 的消息会截取 `..."token":"eyJ..."` 这段原文，一旦进通知就是凭证泄漏）
function jsonErrorHint(error) {
  const pos = /position \d+(?: \(line \d+ column \d+\))?/.exec(String(error && error.message ? error.message : ''));
  return pos ? `（${pos[0]}）` : '';
}

function normalizeAccountItem(obj) {
  const token = str(obj.token) || str(obj.authorization).replace(/^Bearer\s+/i, '');
  const userId = String(obj.userId ?? obj.userid ?? obj.ws_userid ?? '').trim();
  const label = str(obj.label);
  if (!token) return { problem: '缺少 token（JWT）' };
  if (!userId) return { problem: '缺少 userId（ws_userid 的值）' };
  return { token, userId, label };
}

// 支持三种写法：JSON 数组 / 多个 JSON 对象用 & 或换行分隔 / 单个 JSON 对象
function parseAccounts(raw) {
  const text = String(raw ?? '').trim();
  const accounts = [];
  const problems = [];
  const seen = new Set();
  if (!text) return { accounts, problems };

  const push = (item, index) => {
    const res = normalizeAccountItem(item);
    if (res.problem) {
      problems.push(`GM_ACCOUNTS[${index}] ${res.problem}`);
      return;
    }
    const fp = fingerprint(res.token, res.userId);
    if (seen.has(fp)) return; // 保序去重
    seen.add(fp);
    accounts.push({ fp, token: res.token, userId: res.userId, label: res.label });
  };

  if (text.startsWith('[')) {
    let arr;
    try {
      arr = JSON.parse(text);
    } catch (e) {
      problems.push(`GM_ACCOUNTS 不是合法 JSON${jsonErrorHint(e)}，请检查引号与转义`);
      return { accounts, problems };
    }
    if (!Array.isArray(arr)) {
      problems.push('GM_ACCOUNTS 必须以 JSON 数组形式给出，例如 [{"token":"…","userId":"…"}]');
      return { accounts, problems };
    }
    arr.forEach((item, index) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        problems.push(`GM_ACCOUNTS[${index}] 必须是一个 JSON 对象`);
        return;
      }
      push(item, index);
    });
    return { accounts, problems };
  }

  splitAccountText(text).forEach((segment, index) => {
    let obj;
    try {
      obj = JSON.parse(segment);
    } catch (e) {
      problems.push(`GM_ACCOUNTS[${index}] 不是合法 JSON${jsonErrorHint(e)}，请检查引号与转义`);
      return;
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      problems.push(`GM_ACCOUNTS[${index}] 必须是一个 JSON 对象`);
      return;
    }
    push(obj, index);
  });
  return { accounts, problems };
}

function normalizeHosts(raw) {
  const warnings = [];
  const list = String(raw || '')
    .split(',')
    .map((s) => s.trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, ''))
    .filter(Boolean);
  const usable = [];
  for (const host of list) {
    if (FORBIDDEN_HOSTS.includes(host.toLowerCase())) {
      // 配了也不发：该主机被阿里云 WAF 人机验证拦，解挑战属于 Out of Scope
      warnings.push(`⚠️ GM_HOSTS 里的 ${host} 被阿里云 WAF 人机验证拦截，已跳过（改用 newton 主机）`);
      continue;
    }
    if (!usable.includes(host)) usable.push(host);
  }
  if (!usable.length) {
    warnings.push(`⚠️ GM_HOSTS 没有可用主机，回落到默认 ${DEFAULT_HOSTS}`);
    return { hosts: DEFAULT_HOSTS.split(','), warnings };
  }
  return { hosts: usable, warnings };
}

function resolveConfig(env = process.env) {
  const { hosts, warnings } = normalizeHosts(str(env.GM_HOSTS, DEFAULT_HOSTS));
  const parsed = parseAccounts(env.GM_ACCOUNTS);
  const accounts = parsed.accounts.slice();
  const problems = parsed.problems.slice();

  // 单账号简写：GM_TOKEN + GM_USER_ID
  const token = str(env.GM_TOKEN);
  const userId = String(env.GM_USER_ID ?? '').trim();
  if (token && userId) {
    const fp = fingerprint(token, userId);
    if (!accounts.some((a) => a.fp === fp)) accounts.unshift({ fp, token, userId, label: '默认账号' });
  } else if ((token && !userId) || (!token && userId)) {
    problems.push(`GM_TOKEN 与 GM_USER_ID 必须成对配置（现在只提供了 ${token ? 'GM_TOKEN' : 'GM_USER_ID'}）`);
  }

  return {
    accounts,
    problems,
    warnings,
    activityId: str(env.GM_ACTIVITY_ID, DEFAULT_ACTIVITY_ID),
    indexPath: str(env.GM_INDEX_PATH, DEFAULT_INDEX_PATH),
    drawPath: str(env.GM_DRAW_PATH, DEFAULT_DRAW_PATH),
    hosts,
    timeoutMs: Math.max(3000, intOrNull(env.GM_TIMEOUT_MS) ?? DEFAULT_TIMEOUT_MS),
    // 下限 1000ms：GM_GAP_MS=0 会连发，直接违背本脚本「必须控速，否则必撞 4292」的前提
    gapMs: Math.max(1000, intOrNull(env.GM_GAP_MS) ?? DEFAULT_GAP_MS),
    maxDraw: Math.max(0, intOrNull(env.GM_MAX_DRAW) ?? 0),
    deviceToken: String(env.GM_DEVICE_TOKEN ?? ''),
    push: String(env.GM_PUSH ?? '1') !== '0',
    notifyModule: str(env.GM_NOTIFY_MODULE),
  };
}

/* ------------------------------------------------------------------ */
/* HTTP 层                                                             */
/* ------------------------------------------------------------------ */

function requestHeaders(account, encrypted) {
  const headers = {
    accept: '*/*',
    authorization: `Bearer ${account.token}`,
    ws_userid: account.userId,
    origin: WEB_ORIGIN,
    referer: WEB_REFERER,
    'user-agent': UA,
  };
  if (encrypted) {
    // 加密请求的三件套必须齐全：content-type 是 text/plain，真实类型放在 gm-origin-content-type
    headers['content-type'] = 'text/plain';
    headers['gm-encrypt'] = 'default';
    headers['gm-origin-content-type'] = 'application/json';
  } else {
    headers['content-type'] = 'application/json';
  }
  return headers;
}

// 默认网络层。自检把 transport 换成必抛桩，保证全程离线（并断言一次都没被调用）。
function httpRequest({ host, path: apiPath, method = 'POST', headers, body, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined || body === null ? null : Buffer.from(String(body), 'utf8');
    const options = {
      host,
      path: apiPath,
      method,
      headers: payload ? { ...headers, 'content-length': payload.length } : { ...headers },
    };
    const req = https.request(options, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        httpStatus: res.statusCode,
        headers: res.headers || {},
        text: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    // 用 req.setTimeout（不是自建 setTimeout）：句柄挂在 req 上，响应结束/销毁时随之清理，
    // 不会有游离定时器阻止事件循环排空（zgyd/ydyp 实测踩过 exit code 127）
    req.setTimeout(timeoutMs, () => {
      req.destroy(new GmError('network', `请求超时 ${timeoutMs}ms`));
    });
    req.on('error', (e) => reject(e instanceof GmError
      ? e
      : new GmError('network', `请求失败: ${e && (e.code || e.message) ? (e.code || e.message) : 'unknown'}`)));
    req.end(payload || undefined);
  });
}

let transport = httpRequest; // 依赖注入点

// WAF 页识别：阿里云 WAF **人机验证**的特征（200 + text/html + punish-loc: keepper）。
// ⚠️ 不能只看「HTML + 以 < 开头」：4xx/5xx 的 HTML 是网关/路由错误页
// （典型：GM_INDEX_PATH 写成旧月份 → 404 + HTML），把它当 WAF 会被判成「主机不可用、
// 非配置问题」并退出码 0，于是整月静默跑错。所以 HTML 判据只在 2xx 生效，
// 非 2xx 的 HTML 交给上层按 schema_changed / transient 处理；
// 响应头/响应体带 WAF 特征字样时不受状态码限制（WAF 也可能回 403）。
function isWafPage(res, text) {
  const headers = (res && res.headers) || {};
  const punish = String(headers['punish-loc'] || headers['Punish-Loc'] || '');
  const ctype = String(headers['content-type'] || '');
  const t = String(text || '');
  if (punish) return true;
  if (/aliyun_waf|_waf_bd8ce2ce37|waf_aa/i.test(t)) return true;
  const status = intOrNull(res && res.httpStatus) || 0;
  if (status < 200 || status >= 300) return false;
  return /text\/html/i.test(ctype) && /^\s*</.test(t);
}

// 主机游标：只在本轮「发生过主机级失败」时推进一次（见 apiPost）。
let hostCursor = 0;

// 统一的 POST：主机轮换（network / waf / 5xx 时换下一个主机再试一次），
// 业务失败（非 0 业务码）不在这里抛，交给 classify 分类。
async function apiPost(account, cfg, apiPath, bodyObj, options = {}, deps = {}) {
  const request = deps.request || transport;
  const encrypted = options.encrypted !== false;
  const payload = encrypted ? encryptPayload(bodyObj) : JSON.stringify(bodyObj);
  const headers = requestHeaders(account, encrypted);
  const hosts = cfg.hosts;
  // 起始位置在本次调用内**固定**，游标只在调用结束时推进一次。
  // ⚠️ 早先的实现每失败一次就 `hostCursor = hostCursor + i + 1`，而取主机用的是
  // `hostCursor + i` —— 两者叠加导致同一台主机被打两次才切（实测序列 [newton, newton]），
  // 配置了备用主机等于没配。
  const start = hostCursor;
  let lastError = null;
  let rotated = false; // 本次调用是否发生过主机级失败（决定结束时要不要推进游标）

  try {
    for (let i = 0; i < hosts.length; i += 1) {
      const host = hosts[(start + i) % hosts.length];
      let res;
      try {
        res = await request({ host, path: apiPath, method: 'POST', headers, body: payload, timeoutMs: cfg.timeoutMs });
      } catch (e) {
        lastError = e instanceof GmError ? e : new GmError('network', '请求失败');
        if (lastError.type !== 'network') throw lastError;
        logWarn(`⚠️ 主机 ${host} 请求失败(${lastError.type})，换下一个主机`);
        rotated = true;
        continue;
      }
      const httpStatus = intOrNull(res && res.httpStatus) || 0;
      const text = String((res && res.text) || '').trim();
      if (isWafPage(res, text)) {
        lastError = new GmError('waf', `主机 ${host} 返回 WAF 人机验证页，已切换主机`);
        logWarn(`⚠️ ${lastError.message}`);
        rotated = true;
        continue;
      }
      // 实测（2026-12-01）：JWT 无效时服务端回 **HTTP 401 + 空响应体**
      // （头里 www-authenticate: Bearer error=SignatureException…）。
      // 所以凭证类必须在解析响应体之前按状态码判定 —— 否则空响应体会被归成 schema_changed，
      // 用户看到的是「接口结构未识别」，而真正该做的是重新抓 JWT。
      if (CRED_STATUS.has(httpStatus)) {
        throw new GmError('credential', `主机 ${host} 拒绝鉴权（HTTP ${httpStatus}）`);
      }
      const gatewayError = httpStatus === 429 || httpStatus >= 500;
      if (!text) {
        if (gatewayError) {
          lastError = new GmError('transient', `主机 ${host} 返回 HTTP ${httpStatus}（空响应体）`);
          logWarn(`⚠️ ${lastError.message}`);
          rotated = true;
          continue;
        }
        throw new GmError('schema_changed', `主机 ${host} 返回 HTTP ${httpStatus} 且响应体为空`
          + `${httpStatus === 404 ? '（index 路径含月份，检查 GM_INDEX_PATH / GM_DRAW_PATH 是否需更新）' : ''}`);
      }
      let parsed;
      try {
        parsed = parseBody(text);
      } catch (e) {
        // 网关级失败（429/5xx）的响应往往不是业务 JSON（HTML 错误页）：按瞬时处理并换主机 ——
        // 既不是「接口结构变更」，也不是 WAF 人机验证（WAF 是 2xx + HTML）
        if (e instanceof GmError && e.type === 'schema_changed' && gatewayError) {
          lastError = new GmError('transient', `主机 ${host} 返回 HTTP ${httpStatus}（响应不是业务 JSON）`);
          logWarn(`⚠️ ${lastError.message}`);
          rotated = true;
          continue;
        }
        // 4xx + HTML：多半是路径/路由写错（GM_INDEX_PATH 含月份）。必须报 schema_changed
        // 并点名可改的变量，不能当成 WAF（那会判成「主机不可用、非配置问题」+ 退出码 0）
        if (e instanceof GmError && e.type === 'schema_changed' && httpStatus === 404) {
          throw new GmError('schema_changed',
            `${e.message}（HTTP 404；index 路径含月份，检查 GM_INDEX_PATH / GM_DRAW_PATH 是否需更新）`);
        }
        throw e;
      }
      return {
        host,
        httpStatus,
        json: parsed.json,
        encrypted: parsed.encrypted,
      };
    }
  } finally {
    // 只推进一次：下次调用从「本次失败主机的下一台」开始，不重复试探同一台
    if (rotated) hostCursor = (start + 1) % hosts.length;
  }
  throw lastError || new GmError('network', '所有主机都请求失败');
}

function waitBackoff(attempt, deps = {}) {
  const wait = BACKOFF_MS + Math.floor(Math.random() * BACKOFF_JITTER_MS);
  const base = BACKOFF_MS * Math.min(attempt, 3);
  const ms = Math.max(wait, base);
  log(`⏳ 退避 ${Math.round(ms / 1000)}s 后重试`);
  return (deps.sleep || sleep)(ms);
}

/* ------------------------------------------------------------------ */
/* 业务接口                                                            */
/* ------------------------------------------------------------------ */

function pickInventory(data) {
  const list = Array.isArray(data && data.consumptionInventories) ? data.consumptionInventories : [];
  const match = list.find((it) => it && intOrNull(it.consumeType) === CONSUME_TYPE) || list[0] || null;
  if (!match) return { inventoryId: null, inventory: null };
  return {
    inventoryId: match.consumptionInventoryId === undefined ? null : match.consumptionInventoryId,
    inventory: intOrNull(match.consumableInventoryQuantity),
  };
}

// 活动状态（明文 JSON，不加密）
async function fetchActivity(account, cfg, deps = {}) {
  const out = await apiPost(account, cfg, cfg.indexPath, {
    channelCode: CHANNEL_CODE,
    brandId: BRAND_ID,
    activityId: cfg.activityId,
  }, { encrypted: false }, deps);

  const json = out.json || {};
  const code = json.code;
  const msg = str(json.msg || json.message);
  const kind = classify(code, msg, out.httpStatus);
  const data = json.data && typeof json.data === 'object' && !Array.isArray(json.data) ? json.data : null;
  const inv = pickInventory(data);

  return {
    kind,
    code,
    msg,
    httpStatus: out.httpStatus,
    host: out.host,
    data,
    todayDrawCount: data ? intOrNull(data.todayDrawCount) : null,
    dailyDrawNum: data ? intOrNull(data.dailyDrawNum) : null,
    inventory: inv.inventory,
    inventoryId: inv.inventoryId,
    systemTime: data ? str(data.systemTime) : '',
    activityStatus: data ? intOrNull(data.activityStatus) : null,
    endTime: data ? str(data.endTime) : '',
  };
}

// 抽奖（加密请求 + 可能是加密响应）
async function drawOnce(account, cfg, ctx, deps = {}) {
  const body = {
    deviceToken: cfg.deviceToken, // 实测空字符串即可（服务端不校验网易易盾）
    channelCode: CHANNEL_CODE,
    brandId: BRAND_ID,
    activityId: ctx.activityId,
    consumeType: CONSUME_TYPE,
    consumptionInventoryId: ctx.inventoryId,
  };
  const out = await apiPost(account, cfg, cfg.drawPath, body, { encrypted: true }, deps);
  const json = out.json || {};
  const code = json.code;
  const msg = str(json.msg || json.message);
  return {
    kind: classify(code, msg, out.httpStatus),
    code,
    msg,
    httpStatus: out.httpStatus,
    host: out.host,
    data: json.data && typeof json.data === 'object' && !Array.isArray(json.data) ? json.data : null,
  };
}

// 剩余可抽次数 = min(每日上限 - 已抽, 消耗库存, GM_MAX_DRAW 剩余额度)
function computeLeft(ctx, drawn, maxDraw) {
  const limit = intOrNull(ctx.limit);
  const today = intOrNull(ctx.todayDrawCount);
  const stock = intOrNull(ctx.inventory);
  if (limit === null || today === null) return 0; // 「不知道」≠ 0 次机会
  let left = limit - today;
  if (stock !== null && stock < left) left = stock;
  const cap = intOrNull(maxDraw);
  if (cap !== null && cap > 0) left = Math.min(left, Math.max(0, cap - drawn));
  return Math.max(0, left);
}

function isFreebie(name) {
  return /免单/.test(String(name ?? ''));
}

function prizeNameOf(out) {
  const d = (out && out.data) || {};
  return str(d.prizeDisplayName) || str(d.prizeName) || '未知奖品';
}

/* ------------------------------------------------------------------ */
/* 通知                                                                */
/* ------------------------------------------------------------------ */

function buildCandidates(cfg = {}) {
  if (cfg.notifyModule) return [cfg.notifyModule];
  const scriptDir = __dirname;
  const parent = path.dirname(scriptDir);
  const cwd = process.cwd();
  // 第一遍：固定位置（永不被子目录展开挤掉）
  const fixed = [
    path.join(scriptDir, 'sendNotify.js'),
    path.join(scriptDir, 'notify.js'),
    path.join(parent, 'sendNotify.js'),
    path.join(parent, 'notify.js'),
    path.join(path.dirname(parent), 'sendNotify.js'),
    path.join(cwd, 'sendNotify.js'),
    path.join(cwd, 'notify.js'),
    path.join(cwd, 'function', 'sendNotify.js'),
    path.join(cwd, 'function', 'notify.js'),
    path.join('/ql', 'data', 'scripts', 'sendNotify.js'),
    path.join('/ql', 'data', 'scripts', 'notify.js'),
    path.join('/ql', 'data', 'scripts', 'function', 'sendNotify.js'),
    path.join('/ql', 'data', 'scripts', 'function', 'notify.js'),
    path.join('/ql', 'scripts', 'sendNotify.js'),
    path.join('/ql', 'scripts', 'notify.js'),
  ];
  // 第二遍：只对最近两代做子目录展开，独立预算（平铺脚本目录里上百个 .js 会吃光额度）
  const expanded = [];
  for (const root of [parent, cwd]) {
    try {
      const entries = fs.readdirSync(root, { withFileTypes: true })
        .filter((e) => e.isDirectory()).slice(0, 50);
      for (const e of entries) {
        expanded.push(path.join(root, e.name, 'sendNotify.js'), path.join(root, e.name, 'notify.js'));
      }
    } catch { /* 目录不可读就跳过 */ }
  }
  return [...new Set([...fixed, ...expanded.slice(0, 120)])];
}

let warnedMissingNotify = false;
let sendNotifyFn = null;
let sendNotifyLoaded = false;
let notifyModuleRequested = null;

function loadSendNotify(cfg = {}) {
  if (notifyModuleRequested !== (cfg.notifyModule || '')) {
    // 显式指定了别的模块路径时重新查找（自检会切换配置）
    notifyModuleRequested = cfg.notifyModule || '';
    sendNotifyLoaded = false;
    sendNotifyFn = null;
  }
  if (sendNotifyLoaded) return sendNotifyFn;
  sendNotifyLoaded = true;
  for (const file of buildCandidates(cfg)) {
    try {
      if (!fs.existsSync(file)) continue;
      if (path.resolve(file) === path.resolve(__filename)) continue; // 自引用保护
      const mod = require(file);
      const fn = typeof mod === 'function' ? mod
        : typeof mod?.sendNotify === 'function' ? mod.sendNotify
          : typeof mod?.default === 'function' ? mod.default
            : null;
      if (fn) {
        sendNotifyFn = fn;
        return fn;
      }
    } catch { /* 继续找下一个候选 */ }
  }
  return null;
}

async function notify(title, content, cfg = {}) {
  const fn = loadSendNotify(cfg);
  if (fn) {
    try {
      await Promise.resolve(fn(title, content));
      return true;
    } catch (e) {
      // 只打 message，不打整对象（可能含响应体里的凭证）
      logErr(`青龙通知发送失败: ${e && e.message ? e.message : '未知错误'}`);
    }
  } else if (!warnedMissingNotify) {
    warnedMissingNotify = true;
    logWarn(`⚠️ 未找到青龙通知模块（已搜索 ${buildCandidates(cfg).length} 个候选路径），本次未发送通知；`
      + '请把 sendNotify.js 放到脚本目录或 /ql/data/scripts/ 下。');
  }
  console.log(`\n${title}\n${content}`);
  return false;
}

/* ------------------------------------------------------------------ */
/* 报表                                                                */
/* ------------------------------------------------------------------ */

function newReporter(tag, fp, index = 0) {
  // 用户自填 label 属**外部文本**：命中失效分流关键词就换成「账号N」占位，
  // 否则一条**成功**通知会被灌进失效 Bot（GM_ACCOUNTS[0].label='主号(已失效)' 实测踩过）。
  // 原文只进 console 日志，不进通知。
  const fallbackTag = `账号${index + 1}`;
  const rawTag = String(tag ?? '').trim();
  let safeTag = rawTag || fallbackTag;
  if (matchesAlertRouting(safeTag)) {
    logWarn(`⚠️ 第 ${index + 1} 个账号的自定义 label 命中失效分流关键词，通知里已改用「${fallbackTag}」`
      + `（原文: ${rawTag}）`);
    safeTag = fallbackTag;
  }
  return {
    tag: safeTag,
    fp,
    ok: false,
    draws: 0,
    todayCount: null,
    dailyLimit: null,
    inventory: null,
    prizes: {},
    freebies: [],
    exhausted: false,
    lines: [],
    invalid: [],
    errors: [],
    external: [],
    warnings: [],
  };
}

function applySnapshot(rep, snap) {
  if (!snap) return;
  if (snap.todayDrawCount !== null) rep.todayCount = snap.todayDrawCount;
  if (snap.dailyDrawNum !== null) rep.dailyLimit = snap.dailyDrawNum;
  if (snap.inventory !== null) rep.inventory = snap.inventory;
}

function describePrizes(prizes) {
  const entries = Object.entries(prizes || {}).sort((a, b) => b[1] - a[1]);
  if (!entries.length) return '未中奖';
  const free = entries.filter(([name]) => isFreebie(name)).reduce((s, [, n]) => s + n, 0);
  const other = entries.filter(([name]) => !isFreebie(name)).reduce((s, [, n]) => s + n, 0);
  const top = entries.slice(0, 3).map(([name, n]) => `${noticeSafe(name)}×${n}`).join('、');
  return `免单 ${free} 张 | 其它 ${other} 张（${entries.length} 种；前 ${entries.slice(0, 3).length}: ${top}）`;
}

function formatProgress(rep) {
  if (rep.todayCount === null || rep.dailyLimit === null) return '当日进度未知';
  // 上限被下调的实测场景（2026-12-01 10:54 dailyDrawNum=100 → 12:03 =10）：
  // todayDrawCount 可能暂时大于 dailyDrawNum，不要写成「100/10」这种看着像 bug 的东西
  if (rep.todayCount > rep.dailyLimit) return `已抽 ${rep.todayCount}（服务端上限 ${rep.dailyLimit}）`;
  return `当日 ${rep.todayCount}/${rep.dailyLimit}`;
}

// 通知正文：标题 + 正文整体必须自洽（成功路径不得命中失效分流关键词）
function renderSummary(reporters, options = {}) {
  const list = Array.isArray(reporters) ? reporters : [];
  const problems = Array.isArray(options.problems) ? options.problems : [];
  const hoursLeft = options.hoursLeft === undefined ? null : options.hoursLeft;

  const invalid = list.filter((r) => r.invalid.length);
  const failed = list.filter((r) => !r.ok && !r.invalid.length && !r.external.length);
  const external = list.filter((r) => !r.invalid.length && r.external.length && !r.ok);
  const okCount = list.filter((r) => r.ok).length;

  const head = invalid.length
    ? `⚠️ 有 ${invalid.length} 个账号的 JWT 需要更新`
    : failed.length
      ? `⚠️ ${failed.length} 个账号未完成`
      : external.length
        ? `⚠️ ${external.length} 个账号因外部依赖未完成（网络/限流，非配置问题）`
        : `完成 ${okCount}/${list.length}`;

  const lines = [head, ''];
  if (problems.length) {
    // 被跳过的条目必须写进通知：否则「两个账号里一个填错」会被「完成 1/1」说成全部成功
    lines.push(`⚠️ 另有 ${problems.length} 个 GM_ACCOUNTS 条目格式有误，本轮已跳过:`);
    for (const p of problems) lines.push(`  - ${p}`);
    lines.push('');
  }
  for (const r of list) {
    const progress = formatProgress(r);
    const stock = r.inventory === null ? '库存未知' : `库存 ${r.inventory}`;
    lines.push(`【${r.tag}】${r.ok ? '成功' : '失败'}｜本轮抽奖 ${r.draws} 次｜${progress}｜${stock}`);
    for (const line of r.lines) lines.push(`  ${line}`);
    if (r.draws > 0 || Object.keys(r.prizes).length) {
      lines.push(`  🎁 战果: ${describePrizes(r.prizes)}`);
    }
    if (r.freebies.length) {
      lines.push(`  🎉 命中免单券 ${r.freebies.length} 张: ${r.freebies.map((f) => noticeSafe(f)).join('、')}`);
    }
    if (r.invalid.length) {
      // 凭证类自有文案：必须覆盖「已失效」「重新登录」并点名变量（不过 noticeSafe）
      lines.push('  ❌ JWT 已失效，请重新登录「古茗茶饮点单」小程序后重新抓包，并更新 GM_TOKEN / GM_USER_ID（或 GM_ACCOUNTS）');
      for (const h of REFETCH_HOWTO) lines.push(h);
    }
    for (const w of r.warnings) lines.push(`  ⚠️ ${w}`);
    for (const e of r.errors) lines.push(`  ❌ ${e}`);
    for (const e of r.external) lines.push(`  ⚠️ ${e}`);
    lines.push('');
  }
  if (hoursLeft !== null && hoursLeft >= 0 && hoursLeft < 24) {
    // 到期提醒不是失败：不得出现分流关键词
    lines.push(`⏰ 提示：当前 JWT 约 ${hoursLeft} 小时后到期，建议提前抓一份新的填进面板。`);
    lines.push('');
  }
  lines.push(`执行时间: ${hhmmShanghai()}（北京时间）`);

  const title = invalid.length
    ? `${TASK_TITLE} ${okCount}/${list.length} 需要处理`
    : `${TASK_TITLE} ${okCount}/${list.length}`;
  return { title, content: lines.join('\n').trim() };
}

/* ------------------------------------------------------------------ */
/* 主流程                                                              */
/* ------------------------------------------------------------------ */

function recordAbort(rep, error, where) {
  const type = error instanceof GmError ? error.type : 'unknown';
  if (type === 'credential') {
    // 凭证通道：由 renderSummary 生成固定文案（不过 noticeSafe，否则会被换成中性占位）
    rep.invalid.push(`${rep.tag} JWT 已失效`);
    return;
  }
  if (type === 'schema_changed') {
    rep.errors.push(noticeSafe(`${where} 响应结构未识别: ${error.message}`));
    return;
  }
  if (type === 'exhausted') {
    rep.ok = true;
    rep.exhausted = true;
    rep.lines.push(`✅ ${where} 提示活动已结束或次数不可用（正常收尾）`);
    return;
  }
  if (type === 'config_missing') {
    rep.errors.push(noticeSafe(`${where} 配置缺失: ${error.message}`));
    return;
  }
  // 只把「请求没走到业务层」的类型当外部依赖（不进异常清单、不改退出码）：
  // network / waf / transient。
  if (type === 'network' || type === 'waf' || type === 'transient') {
    rep.external.push(noticeSafe(`${where} 未完成（${type}）: ${error.message}`));
    return;
  }
  // 其余（含 unknown = 脚本自身 bug，如 TypeError）必须 fail-closed 进 errors：
  // 当成「外部依赖」会把真 bug 静默掉，并让退出码恒为 0。
  rep.errors.push(noticeSafe(`${where} 执行失败（${type}）: ${error.message}`));
}

// 校准用：任何异常都只告警，不改变本账号成败
async function safeFetchActivity(account, cfg, deps = {}) {
  try {
    return await fetchActivity(account, cfg, deps);
  } catch (e) {
    logWarn(`⚠️ 校准读取活动状态失败（不影响本轮结论）: ${e && e.message ? e.message : '未知'}`);
    return null;
  }
}

// 响应丢失后的校准：**有限次轮询**服务端计数（首读即增长就立刻结束，不无脑睡）。
// 为什么不能只读一次：实测服务端计数器有数秒延迟（spec/error-handling.md「快照要轮询读」），
// 刚丢响应就读一次判「未计次」→ 误判成可重抽 → 多扣一次机会。
// 返回 { counted, credential, snapshot, reads }：
//   counted=true  → 服务端已扣次数（响应丢了），按成功计入，**绝不重抽**
//   counted=false → 无法确认（读失败 / 始终未增长），调用方直接**本轮收尾**，不重抽
async function calibrateAfterLostResponse(account, cfg, ctx, deps = {}) {
  const wait = deps.sleep || sleep;
  const before = intOrNull(ctx.todayDrawCount);
  let snapshot = null;
  let reads = 0;
  for (let i = 0; i < CALIBRATE_POLL_ATTEMPTS; i += 1) {
    if (i > 0) await wait(CALIBRATE_POLL_GAP_MS);
    let cal;
    try {
      cal = await fetchActivity(account, cfg, deps);
    } catch (e) {
      // 凭证类无法靠轮询救：直接交给上层走凭证通道（否则会用中性文案搪塞过去）
      if (e instanceof GmError && e.type === 'credential') throw e;
      logWarn(`⚠️ 校准读取失败（第 ${i + 1}/${CALIBRATE_POLL_ATTEMPTS} 次）: ${e && e.message ? e.message : '未知'}`);
      continue;
    }
    if (cal.kind === 'credential') throw new GmError('credential', '校准读取活动状态被拒（JWT 可能已失效）');
    if (cal.kind !== 'ok') {
      logWarn(`⚠️ 校准读取返回 ${cal.kind}（code=${safeCode(cal.code)}），继续轮询`);
      continue;
    }
    reads += 1; // 只数「真正读到了活动状态」的次数
    snapshot = cal;
    if (cal.inventoryId !== null) ctx.inventoryId = cal.inventoryId;
    if (cal.inventory !== null) ctx.inventory = cal.inventory;
    if (cal.dailyDrawNum !== null) ctx.limit = cal.dailyDrawNum;
    const now = intOrNull(cal.todayDrawCount);
    if (now !== null) ctx.todayDrawCount = now;
    if (now !== null && before !== null && now > before) {
      return { counted: true, credential: false, snapshot: cal, reads };
    }
    // 未增长不等于未计次（可能只是计数延迟）→ 继续轮询
  }
  return { counted: false, credential: false, snapshot, reads };
}

// 单个抽奖槽位：成功才推进；transient（拿到了响应）就地退避重试；
// **网络层失败（没拿到响应）只校准、绝不重抽**（否则可能多扣一次）。
async function drawSlot(account, cfg, ctx, deps) {
  let attempts = 0;
  while (attempts < MAX_RETRY_PER_SLOT) {
    attempts += 1;
    let out;
    try {
      out = await drawOnce(account, cfg, ctx, deps);
    } catch (e) {
      const type = e instanceof GmError ? e.type : 'unknown';
      if (type === 'credential' || type === 'schema_changed' || type === 'config_missing') {
        throw e; // 中止该账号，交给上层
      }
      // 网络层失败：请求**可能已经到达服务端**，不知道有没有真的扣次数。
      // 旧实现：退避后直接重抽 → 可能多扣一次（PRD 验收项 B1）。
      // 现在的做法：轮询校准，见到计数增长即按成功计入；否则本轮收尾不重抽，
      // 由下一次 cron 用服务端计数自然对账。
      logWarn(`⚠️ 抽奖请求未拿到响应（${type}），轮询校准服务端计数（最多 ${CALIBRATE_POLL_ATTEMPTS} 次，不重抽）`);
      const cal = await calibrateAfterLostResponse(account, cfg, ctx, deps);
      if (cal.counted) return { status: 'counted', snapshot: cal.snapshot };
      return {
        status: 'gaveup',
        external: true,
        message: `抽奖请求未拿到响应（${type}），且校准${cal.reads ? `读取 ${cal.reads} 次仍未见服务端计数增长` : '读取全部失败'}`
          + '，无法确认是否已计次；本轮不再重抽（避免多扣一次机会），下次运行按服务端计数自动对账',
      };
    }

    if (out.kind === 'ok') return { status: 'drawn', out };
    if (out.kind === 'exhausted') return { status: 'exhausted', out };
    if (out.kind === 'credential') {
      throw new GmError('credential', `抽奖被拒（code=${safeCode(out.code)}）`);
    }
    if (out.kind === 'unknown_business') {
      // fail-closed：不猜、不无限重试，原文记录（进通知前过 noticeSafe）
      // 补一句中性提示：若服务端改成硬校验易盾，只需补 GM_DEVICE_TOKEN（不得出现失效分流关键词）
      return {
        status: 'gaveup',
        external: false,
        message: `抽奖返回未知业务码 code=${safeCode(out.code)}${out.msg ? ` msg=${safeMsg(out.msg)}` : ''}`
          + '（已终止该账号，避免把次数打空；若服务端已改为硬校验易盾设备指纹，请补 GM_DEVICE_TOKEN，见头部注释）',
      };
    }
    // transient（4292 / -2002 / 429 / 5xx）：退避重试，不计次
    logWarn(`⚠️ 抽奖临时失败 code=${safeCode(out.code)}${out.msg ? ` msg=${safeMsg(out.msg)}` : ''}`
      + `（第 ${attempts}/${MAX_RETRY_PER_SLOT} 次，主机 ${out.host}）`);
    if (attempts >= MAX_RETRY_PER_SLOT) {
      return {
        status: 'gaveup',
        external: true,
        message: `抽奖连续 ${attempts} 次被限流（code=${safeCode(out.code)}），已停止该账号本轮`,
      };
    }
    await waitBackoff(attempts, deps);
  }
  return { status: 'gaveup', external: true, message: '抽奖始终未成功' };
}

async function runAccount(account, index, cfg, deps = {}) {
  const sleepFn = deps.sleep || sleep;
  const rep = newReporter(account.label, account.fp, index);
  const hoursLeft = jwtHoursLeft(account.token);
  if (hoursLeft !== null && hoursLeft <= 0) {
    // 本地已过期：不发必败请求，直接走凭证类通道
    logWarn(`⚠️ 【${rep.tag}】JWT 已过期（本地解 exp 判定），不再发请求`);
    rep.invalid.push(`${rep.tag} JWT 已过期`);
    return rep;
  }

  log(`—— 【${rep.tag}】开始（JWT ${maskSecret(account.token)}`
    + `${hoursLeft === null ? '' : `，约剩 ${hoursLeft} 小时`}）`);

  // 1) 读活动状态（transient 时整体重试 3 轮）
  let snapshot = null;
  try {
    let attempts = 0;
    while (attempts < 3) {
      attempts += 1;
      try {
        snapshot = await fetchActivity(account, cfg, deps);
        break;
      } catch (e) {
        const type = e instanceof GmError ? e.type : 'unknown';
        // 读活动状态是**只读**请求，网关层 429/5xx（含 HTML 错误页）可安全重试。
        // 注意：真正的「主机轮换」在 apiPost 内部（按 GM_HOSTS 换下一台），这层是兜底重试。
        if (!['network', 'waf', 'transient'].includes(type) || attempts >= 3) throw e;
        await waitBackoff(attempts, deps);
      }
    }
  } catch (e) {
    recordAbort(rep, e, '读取活动状态');
    return rep;
  }

  if (snapshot.kind !== 'ok') {
    if (snapshot.kind === 'transient') {
      rep.external.push(noticeSafe(`读取活动状态被限流（code=${safeCode(snapshot.code)}）`));
      return rep;
    }
    if (snapshot.kind === 'exhausted') {
      rep.ok = true;
      rep.exhausted = true;
      applySnapshot(rep, snapshot);
      rep.lines.push('✅ 活动已结束或次数不可用（正常收尾）');
      return rep;
    }
    if (snapshot.kind === 'credential') {
      rep.invalid.push(`${rep.tag} JWT 已失效`);
      return rep;
    }
    rep.errors.push(noticeSafe(
      `读取活动状态返回未知业务码 code=${safeCode(snapshot.code)}${snapshot.msg ? ` msg=${safeMsg(snapshot.msg)}` : ''}`
      + '（可能是活动已结束，也可能是接口路径含月份需更新 GM_INDEX_PATH）'));
    return rep;
  }

  applySnapshot(rep, snapshot);
  if (snapshot.inventoryId === null) {
    rep.errors.push('活动状态里没有 consumptionInventoryId，无法抽奖（接口结构可能已变更）');
    return rep;
  }

  const ctx = {
    activityId: cfg.activityId,
    inventoryId: snapshot.inventoryId,
    inventory: snapshot.inventory,
    limit: snapshot.dailyDrawNum,
    todayDrawCount: snapshot.todayDrawCount,
  };

  log(`   今日 ${ctx.todayDrawCount}/${ctx.limit}，库存 ${ctx.inventory}，系统时间 ${snapshot.systemTime}`);
  if (intOrNull(ctx.todayDrawCount) !== null && intOrNull(ctx.limit) !== null && ctx.todayDrawCount > ctx.limit) {
    // 实测现象（2026-12-01 12:03）：todayDrawCount=100 而 dailyDrawNum=10。
    // 上限可能被运营下调，也可能与规则文案一致（10）；无论哪种，本轮都不再抽 —— 但要说清楚。
    rep.warnings.push(noticeSafe(
      `服务端 todayDrawCount(${ctx.todayDrawCount}) 已超过 dailyDrawNum(${ctx.limit})，当日上限可能被下调，本轮不再抽奖`));
  }

  if (ctx.dailyDrawNum === null || ctx.todayDrawCount === null) {
    // 「不知道」≠ 0：缺字段不能当成「抽满了」
    rep.errors.push('活动状态缺少 todayDrawCount / dailyDrawNum，无法判断剩余次数（接口结构可能已变更）');
    return rep;
  }

  const left = computeLeft(ctx, rep.draws, cfg.maxDraw);
  if (left <= 0) {
    rep.ok = true;
    rep.exhausted = true;
    const reason = ctx.todayDrawCount >= ctx.limit
      ? `今日已抽满（服务端 todayDrawCount=${ctx.todayDrawCount} / dailyDrawNum=${ctx.limit}），本轮零抽奖请求`
      : ctx.inventory !== null && ctx.inventory <= 0
        ? '消耗库存为 0，本轮零抽奖请求'
        : `GM_MAX_DRAW=${cfg.maxDraw} 已达成，本轮零抽奖请求`;
    log(`✅ ${reason}`);
    rep.lines.push(`✅ ${reason}`);
    return rep;
  }
  log(`   本轮计划抽 ${left} 次（间隔 ${cfg.gapMs}ms + 抖动，服务端计数为真源）`);

  // 2) 抽奖主循环
  let guard = 0;
  while (true) {
    const remaining = computeLeft(ctx, rep.draws, cfg.maxDraw);
    if (remaining <= 0) break;
    guard += 1;
    if (guard > MAX_SLOTS_HARD_CAP) {
      rep.warnings.push(`本轮抽奖次数达到安全阀 ${MAX_SLOTS_HARD_CAP}，提前收尾`);
      break;
    }

    const slotNo = rep.draws + 1;
    let result;
    try {
      result = await drawSlot(account, cfg, ctx, deps);
    } catch (e) {
      recordAbort(rep, e, `第 ${slotNo} 抽`);
      break;
    }

    if (result.status === 'drawn') {
      rep.draws += 1;
      ctx.todayDrawCount = intOrNull(ctx.todayDrawCount) === null ? null : ctx.todayDrawCount + 1;
      const name = prizeNameOf(result.out);
      rep.prizes[name] = (rep.prizes[name] || 0) + 1;
      log(`   ✅ 第 ${rep.draws} 抽: ${noticeSafe(name)} [${result.out.host}]`);
      if (isFreebie(name)) {
        rep.freebies.push(name);
        // 命中免单立即单独告警，不等循环结束
        await notifySingleFreebie(rep, name, cfg, deps);
      }
    } else if (result.status === 'counted') {
      // 响应丢了但服务端已扣次数：计入成功，不重试（否则会白扣一次）
      rep.draws += 1;
      rep.warnings.push(`第 ${rep.draws} 抽响应丢失，已按服务端计数计入（今日 ${result.snapshot.todayDrawCount}）`);
      logWarn(`⚠️ 第 ${rep.draws} 抽响应丢失，服务端已计数，按成功计入`);
    } else if (result.status === 'exhausted') {
      rep.exhausted = true;
      log(`✅ 服务端提示次数已用尽/活动已结束，正常收尾`);
      break;
    } else {
      if (result.external) rep.external.push(noticeSafe(result.message));
      else rep.errors.push(noticeSafe(result.message));
      break;
    }

    // 每 5 次成功校准（服务端为准，防本地计数漂移）
    if (rep.draws > 0 && rep.draws % CALIBRATE_EVERY === 0) {
      const cal = await safeFetchActivity(account, cfg, deps);
      if (cal && cal.kind === 'ok') {
        applySnapshot(rep, cal);
        if (cal.inventoryId !== null) ctx.inventoryId = cal.inventoryId;
        ctx.inventory = cal.inventory;
        ctx.limit = cal.dailyDrawNum === null ? ctx.limit : cal.dailyDrawNum;
        if (cal.todayDrawCount !== null) ctx.todayDrawCount = cal.todayDrawCount;
        log(`   ·校准 今日 ${cal.todayDrawCount}/${cal.dailyDrawNum} 库存 ${cal.inventory}`);
      } else if (cal && cal.kind === 'credential') {
        rep.invalid.push(`${rep.tag} JWT 已失效`);
        break;
      }
    }

    const wait = cfg.gapMs + Math.floor(Math.random() * GAP_JITTER_MS);
    if (wait > 0) await sleepFn(wait);
  }

  // 3) 收尾读一次进度（失败不影响结论）
  const finalSnap = await safeFetchActivity(account, cfg, deps);
  if (finalSnap && finalSnap.kind === 'ok') {
    applySnapshot(rep, finalSnap);
    if (finalSnap.todayDrawCount !== null) ctx.todayDrawCount = finalSnap.todayDrawCount;
  }

  if (!rep.invalid.length && !rep.errors.length) {
    rep.ok = true;
    if (rep.exhausted || (ctx.limit !== null && ctx.todayDrawCount !== null && ctx.todayDrawCount >= ctx.limit)) {
      rep.lines.push(`✅ 今日已达上限（服务端 todayDrawCount=${ctx.todayDrawCount} / dailyDrawNum=${ctx.limit}）`);
    }
  } else {
    rep.lines.push(`本轮实际完成 ${rep.draws} 次抽奖`);
  }
  return rep;
}

async function notifySingleFreebie(rep, prizeName, cfg, deps = {}) {
  const push = deps.notify || notify;
  const title = `🎉 ${TASK_TITLE} 免单券到手`;
  const content = [
    `🎉 抽中免单券：${noticeSafe(prizeName)}`,
    `账号: 【${rep.tag}】`,
    `第 ${rep.draws} 抽（当日 ${rep.todayCount === null ? '?' : rep.todayCount}/${rep.dailyLimit === null ? '?' : rep.dailyLimit}）`,
    '',
    '👉 请尽快到「古茗茶饮点单」小程序 → 我的 → 优惠券/券包 查看并使用（券有有效期）。',
  ].join('\n');
  log(`🎉 命中免单券: ${noticeSafe(prizeName)}`);
  if (!cfg.push) {
    log('(GM_PUSH=0，跳过通知)');
    return false;
  }
  try {
    return await push(title, content, cfg);
  } catch (e) {
    logErr(`免单告警发送失败: ${e && e.message ? e.message : '未知错误'}`);
    return false;
  }
}

async function main() {
  const cfg = resolveConfig();
  log(`启动 ${TASK_TITLE}（${hhmmShanghai()} 北京时间）`);
  for (const w of cfg.warnings) logWarn(w);

  if (!cfg.accounts.length) {
    // 配置缺失属非凭证类：只给指引，不发任何请求。
    // 用**专属错误类型**抛出，让顶层 catch 按类型分流（不走「发生异常」模板，
    // 否则「用户没填变量」会被灌进失效提醒 Bot）。
    const lines = [MSG_MISSING];
    if (cfg.problems.length) lines.push('', '另外发现这些条目的格式问题:', ...cfg.problems.map((p) => `  - ${p}`));
    throw new GmError('config_missing', lines.join('\n'));
  }
  for (const p of cfg.problems) logWarn(`⚠️ ${p}（该条目已跳过）`);

  log(`共 ${cfg.accounts.length} 个账号，主机 ${cfg.hosts.join(' → ')}`);
  const reporters = [];
  for (let i = 0; i < cfg.accounts.length; i += 1) {
    // 单个账号的未预期异常（脚本 bug、桩不完整…）不得中断整轮：
    // 其余账号仍要跑完并出明细，否则一个账号抛异常就把所有人的抽奖拖死
    try {
      reporters.push(await runAccount(cfg.accounts[i], i, cfg, {}));
    } catch (e) {
      const rep = newReporter(cfg.accounts[i].label, cfg.accounts[i].fp, i);
      recordAbort(rep, e, '账号执行');
      reporters.push(rep);
    }
    if (i < cfg.accounts.length - 1) await sleep(ACCOUNT_GAP_MS);
  }

  const hoursLeftList = cfg.accounts.map((a) => jwtHoursLeft(a.token)).filter((h) => h !== null);
  const hoursLeft = hoursLeftList.length ? Math.min(...hoursLeftList) : null;
  const { title, content } = renderSummary(reporters, { problems: cfg.problems, hoursLeft });

  if (cfg.push) await notify(title, content, cfg);
  else log(`\n${title}\n${content}`);

  const invalid = reporters.filter((r) => r.invalid.length);
  const failed = reporters.filter((r) => !r.ok && !r.invalid.length && !r.external.length);
  if (invalid.length || failed.length || cfg.problems.length) process.exitCode = 1;
}

/* ------------------------------------------------------------------ */
/* 离线自检（GM_SELFTEST=1）：全程不发网络请求                          */
/* 验证「真的离线」的方法：把下面 transport 替换那行注释掉，任何漏传的调用都会真发请求 */
/* ------------------------------------------------------------------ */

// 这条密文是**离线**用 prod key + AES-128-ECB/Pkcs7 加密一段**虚构** JSON 得到的固定字面量。
// 它不是从服务端抓来的样本（夹具里严禁出现真实凭证/账号值），但它能守住三件事：
// key 被改、算法/填充被改、base64 解码被改 —— 任一处变动都会让下面那条断言失败。
const FIXTURE_CIPHERTEXT = 'nu6fy5moY+IKNcAVTRQDrHZQGsIFXmpwnbYgQc2DoKd0bZYHNsrDgjfqEiloMnN+qCam9tpQh9baLBeiIkKMaJLvlqjZscDvc5+rN+D+DiBwcryc7yudTj3gxo0bQz8RsQyCZM3pPXNqTYbhHGa4M0G7umR1Ar/8CwX5G3eqXCkpD8kWkbw2qTp8pujkWgGmuhN2TvMYKpR2oqJ9cdn2XLFVnAiR3Pv+Jg5KYYOwMaw=';

async function selfcheck() {
  let pass = 0;
  const fail = [];
  const check = (name, actual, expected) => {
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    if (ok) pass += 1;
    else fail.push(`${name}: 期望 ${JSON.stringify(expected)} 实际 ${JSON.stringify(actual)}`);
  };
  const checkTrue = (name, cond) => check(name, Boolean(cond), true);

  // 0) 离线守卫
  const netHits = [];
  const realTransport = transport;
  const realFetch = globalThis.fetch;
  transport = (req) => {
    netHits.push(req && req.path);
    throw new GmError('network', '自检禁止联网');
  };
  globalThis.fetch = () => { throw new Error('自检禁止联网(fetch)'); };

  try {
    // A) 加解密往返
    const payload = { deviceToken: '', channelCode: 20, brandId: 1, activityId: '1000000000000000001',
      consumeType: 0, consumptionInventoryId: 123456 };
    const cipher = encryptPayload(payload);
    check('A1-往返', decryptPayload(cipher), JSON.stringify(payload));
    check('A2-密文是base64', looksEncrypted(cipher), true);
    // 密文长度必须随明文变化：同长度说明 padding/update 没生效
    const short = encryptPayload({ a: 1 });
    check('A3-长度变化', short.length !== cipher.length, true);
    check('A4-明文JSON不误判', looksEncrypted('{"code":4292,"msg":"活动太火爆了，稍后再试"}'), false);
    check('A5-中文不乱码', JSON.parse(decryptPayload(encryptPayload({ msg: '免单券' }))).msg, '免单券');

    // B) 解密固定密文（守住 key/算法/填充，不依赖上面 encrypt 的实现）
    //    解密失败不抛给外层：否则自检会以「自身异常」结束，看不出是哪条断言挂了
    let fixed = null;
    let fixedErr = null;
    try { fixed = parseBody(FIXTURE_CIPHERTEXT); } catch (e) { fixedErr = e; }
    check('B1-固定密文解密', fixed ? fixed.json.data.prizeDisplayName : `解密失败(${fixedErr && fixedErr.type})`, '免单券(自检虚构)');
    check('B2-标记为加密', fixed ? fixed.encrypted : null, true);
    check('B3-业务码', fixed ? fixed.json.code : null, 0);

    // B4) 明文 JSON 响应（实测 4292 限流时服务端回的就是明文）
    const plain = parseBody('{"code":4292,"msg":"活动太火爆了，稍后再试"}');
    check('B4-明文响应', plain.json.code, 4292);
    check('B5-明文不标记加密', plain.encrypted, false);

    // B6) 非 JSON 非密文（HTML 网关错误页）→ schema_changed，且不把响应原文带进 message
    let schemaErr = null;
    try { parseBody('<html><body>502 Bad Gateway</body></html>'); } catch (e) { schemaErr = e; }
    check('B6-schema类型', schemaErr && schemaErr.type, 'schema_changed');
    check('B7-不回显响应体', /Bad Gateway/.test(schemaErr ? schemaErr.message : ''), false);
    let emptyErr = null;
    try { parseBody('   '); } catch (e) { emptyErr = e; }
    check('B8-空响应schema', emptyErr && emptyErr.type, 'schema_changed');

    // C) 账号解析：保序去重 / 缺字段带下标 / 非法 JSON 不回显输入
    const acc = (n, extra = {}) => JSON.stringify({ token: `FakeJwtToken${n}.aaaa.bbbb`, userId: `${n}0000`, label: `账号${n}`, ...extra });
    const p1 = parseAccounts(`[${acc(1)},${acc(2)},${acc(1)}]`);
    check('C1-数组去重', p1.accounts.length, 2);
    check('C2-保序', p1.accounts.map((a) => a.label), ['账号1', '账号2']);
    check('C3-指纹非明文', /^[0-9a-f]{16}$/.test(p1.accounts[0].fp), true);
    const p2 = parseAccounts(`${acc(1)}\n${acc(2)}&${acc(3)}`);
    check('C4-换行与&分隔', p2.accounts.map((a) => a.label), ['账号1', '账号2', '账号3']);
    const p3 = parseAccounts('{"token":"x.y.z"}');
    check('C5-缺userId下标', p3.problems.length === 1 && p3.problems[0].includes('GM_ACCOUNTS[0]'), true);
    check('C6-缺userId被跳过', p3.accounts.length, 0);
    const p4 = parseAccounts('[{"userId":"1"}]');
    check('C7-缺token', p4.problems[0].includes('token'), true);
    const p5 = parseAccounts('{"token":LEAKVALUE,"userId":"1"}');
    check('C8-非法JSON不回显', /LEAK/.test(p5.problems[0] || ''), false);
    checkTrue('C9-非法JSON有提示', /不是合法 JSON/.test(p5.problems[0] || ''));
    const p6 = parseAccounts('{"token":"a.b.c","userId":123456,"label":"数值id"}');
    check('C10-数值userId转字符串', p6.accounts[0].userId, '123456');
    const p7 = parseAccounts('{}');
    check('C11-空对象报缺token', p7.accounts.length === 0 && p7.problems.length === 1, true);
    check('C12-空输入无问题', parseAccounts('   ').accounts.length + parseAccounts('   ').problems.length, 0);
    const p8 = parseAccounts('token-without-json');
    check('C13-非JSON对象条目有下标', p8.problems.length === 1 && p8.problems[0].includes('GM_ACCOUNTS[0]'), true);

    // D) 业务码分类（表驱动，五档互不重叠）
    check('D1-0', classify(0), 'ok');
    check('D2-4292', classify(4292, '活动太火爆了，稍后再试'), 'transient');
    check('D3-负2002', classify(-2002, '网络异常，请稍后重试'), 'transient');
    // 业务码 0 优先判成功（响应体说成功就是成功，不能因为状态码反常去重试 ——
    // 重试一次会白扣一次机会）。状态码类判定只用于没有业务码的场景。
    check('D4-http429', classify(undefined, '', 429), 'transient');
    check('D5-http502', classify(undefined, '', 502), 'transient');
    check('D6-http500', classify(undefined, '', 500), 'transient');
    check('D7-http401', classify(undefined, '', 401), 'credential');
    check('D8-http403', classify(undefined, '', 403), 'credential');
    check('D9-未登录文案', classify(1001, '用户未登录'), 'credential');
    check('D10-token失效文案', classify(1002, 'token 已失效'), 'credential');
    check('D11-次数用完', classify(2, '今日抽奖次数已用完'), 'exhausted');
    check('D12-机会用尽', classify(3, '您的抽奖机会已用完'), 'exhausted');
    check('D13-活动已结束', classify(4, '活动已结束'), 'exhausted');
    check('D14-活动不存在', classify(5, '活动不存在'), 'exhausted');
    check('D15-未知码', classify(6188, '系统繁忙'), 'unknown_business');
    check('D16-404不算凭证', classify(undefined, '', 404), 'unknown_business');
    check('D17-瞬时优先于文案', classify(-2002, '网络异常，请先登录', 500), 'transient');

    // E) 主循环端到端：3 成功 + 1 次 4292 + 1 次 -2002 → 成功 3、请求 5、次数不重复计
    const buildDraw = (code, extra = {}) => encryptPayload({ code, msg: code === 0 ? 'success' : '', data: code === 0 ? { prizeDisplayName: '买1送1券(自检虚构)', prizeContentId: 100000003, drawEventId: 1 } : null, ...extra });
    const buildIndex = (today, inventory = 30) => JSON.stringify({
      code: 0,
      data: {
        todayDrawCount: today,
        dailyDrawNum: 100,
        systemTime: '2026-12-01 10:00:00',
        activityStatus: 2,
        consumptionInventories: [{ consumptionInventoryId: 999, consumeType: 0, consumableInventoryQuantity: inventory }],
      },
    });
    const makeAccount = () => ({ fp: 'f'.repeat(16), token: 'eyJfYWtl.a.b', userId: '1', label: '自检账号' });
    const mkConfig = (over = {}) => ({
      activityId: DEFAULT_ACTIVITY_ID,
      indexPath: DEFAULT_INDEX_PATH,
      drawPath: DEFAULT_DRAW_PATH,
      hosts: ['newton.gumingnc.com'],
      timeoutMs: 1000,
      gapMs: 0,
      maxDraw: 3,
      deviceToken: '',
      push: false,
      notifyModule: '',
      accounts: [],
      problems: [],
      warnings: [],
      ...over,
    });

    // E1) 3 成功 + 1 次 4292 + 1 次 -2002
    {
      const script = [
        { t: 'index', body: buildIndex(2) },   // 起点 2/100
        { t: 'draw', body: buildDraw(0) },
        { t: 'draw', body: buildDraw(4292, { data: null }) },  // → 退避重试
        { t: 'draw', body: buildDraw(0) },
        { t: 'draw', body: buildDraw(-2002) },                 // → 退避重试
        { t: 'draw', body: buildDraw(0) },
        { t: 'index', body: buildIndex(5) },   // GM_MAX_DRAW=3 已达成
        { t: 'index', body: buildIndex(5) },   // 收尾读取
      ];
      const calls = [];
      const request = async (req) => {
        calls.push(req.path);
        const step = script[Math.min(calls.length - 1, script.length - 1)];
        if (req.path.includes('/index')) {
          return { httpStatus: 200, headers: { 'content-type': 'application/json' }, text: step.body };
        }
        return { httpStatus: 200, headers: { 'content-type': 'text/plain' }, text: step.body };
      };
      const slept = [];
      const rep = await runAccount(makeAccount(), 0, mkConfig(), {
        request, sleep: async (ms) => { slept.push(ms); }, notify: async () => true,
      });
      check('E1-成功次数', rep.draws, 3);
      check('E1-ok', rep.ok, true);
      check('E1-抽奖请求数', calls.filter((p) => p.includes('/draw')).length, 5);
      check('E1-无异常', rep.errors.length + rep.external.length, 0);
      check('E1-奖品计数', rep.prizes['买1送1券(自检虚构)'], 3);
      check('E1-有退避', slept.length >= 2, true);
      check('E1-当日进度', rep.todayCount, 5);
    }

    // E2) 今日已抽满：零抽奖请求
    {
      const calls = [];
      const request = async (req) => {
        calls.push(req.path);
        return { httpStatus: 200, headers: { 'content-type': 'application/json' }, text: buildIndex(100, 30) };
      };
      const rep = await runAccount(makeAccount(), 0, mkConfig({ maxDraw: 0 }), {
        request, sleep: async () => {}, notify: async () => true,
      });
      check('E2-零抽奖', calls.filter((p) => p.includes('/draw')).length, 0);
      check('E2-ok', rep.ok, true);
      check('E2-提示抽满', /已抽满/.test(rep.lines.join('')), true);
    }

    // E2b) 上限被下调（todayDrawCount 100 > dailyDrawNum 10）：零抽奖 + 明确告警
    {
      const calls = [];
      const request = async (req) => {
        calls.push(req.path);
        return { httpStatus: 200, headers: { 'content-type': 'application/json' }, text: buildIndex(100, 30).replace('"dailyDrawNum":100', '"dailyDrawNum":10') };
      };
      const rep = await runAccount(makeAccount(), 0, mkConfig({ maxDraw: 0 }), {
        request, sleep: async () => {}, notify: async () => true,
      });
      check('E2b-零抽奖', calls.filter((p) => p.includes('/draw')).length, 0);
      check('E2b-ok', rep.ok, true);
      check('E2b-上限下调有告警', rep.warnings.some((w) => /上限可能被下调/.test(w)), true);
      check('E2b-进度展示不写成100/10', /100\/10/.test(renderSummary([rep]).content), false);
      check('E2b-进度展示含上限', /已抽 100（服务端上限 10）/.test(renderSummary([rep]).content), true);
    }

    // E3) 库存为 0：零抽奖请求
    {
      const calls = [];
      const request = async (req) => {
        calls.push(req.path);
        return { httpStatus: 200, headers: { 'content-type': 'application/json' }, text: buildIndex(2, 0) };
      };
      const rep = await runAccount(makeAccount(), 0, mkConfig({ maxDraw: 0 }), {
        request, sleep: async () => {}, notify: async () => true,
      });
      check('E3-零抽奖', calls.filter((p) => p.includes('/draw')).length, 0);
      check('E3-库存提示', /库存为 0/.test(rep.lines.join('')), true);
    }

    // E4) 次数耗尽业务码：正常收尾，不算失败
    {
      const reads = [];
      const request = async (req) => {
        if (req.path.includes('/index')) {
          reads.push('index');
          return { httpStatus: 200, headers: { 'content-type': 'application/json' }, text: buildIndex(3) };
        }
        return { httpStatus: 200, headers: { 'content-type': 'text/plain' }, text: buildDraw(2, { msg: '今日抽奖次数已用完', data: null }) };
      };
      const rep = await runAccount(makeAccount(), 0, mkConfig({ maxDraw: 0 }), {
        request, sleep: async () => {}, notify: async () => true,
      });
      check('E4-耗尽不算失败', rep.errors.length + rep.invalid.length, 0);
      check('E4-标记耗尽', rep.exhausted, true);
      check('E4-抽奖一次', rep.draws, 0);
    }

    // E5) 网络层失败但服务端已扣次数：不得重复抽（今日 3 → 4）
    {
      let drawCalls = 0;
      const request = async (req) => {
        if (req.path.includes('/draw')) {
          drawCalls += 1;
          if (drawCalls === 1) throw new GmError('network', 'socket hang up');
          return { httpStatus: 200, headers: { 'content-type': 'text/plain' }, text: buildDraw(0) };
        }
        // index：第一次是初始读取（3），第二次是校准（服务端已经 4 → 说明那一抽其实成功了）
        const today = drawCalls === 0 ? 3 : 4;
        return { httpStatus: 200, headers: { 'content-type': 'application/json' }, text: buildIndex(today) };
      };
      const rep = await runAccount(makeAccount(), 0, mkConfig({ maxDraw: 2 }), {
        request, sleep: async () => {}, notify: async () => true,
      });
      check('E5-只发两次抽奖请求', drawCalls, 2);
      check('E5-计入成功', rep.draws, 2);
      check('E5-有无响应告警', rep.warnings.some((w) => /响应丢失/.test(w)), true);
      check('E5-无失败', rep.errors.length + rep.external.length, 0);
    }

    // E6) 凭证失效（HTTP 401）：进 invalid 通道，不污染 errors
    {
      const request = async () => ({ httpStatus: 401, headers: { 'content-type': 'application/json' }, text: '{"code":401,"msg":"unauthorized"}' });
      const rep = await runAccount(makeAccount(), 0, mkConfig(), {
        request, sleep: async () => {}, notify: async () => true,
      });
      check('E6-invalid', rep.invalid.length, 1);
      check('E6-无errors', rep.errors.length, 0);
      check('E6-ok-false', rep.ok, false);
    }

    // E7) WAF HTML（h5api 特征）：识别为主机不可用，且已配置的 h5api 会被剔除
    {
      const { hosts, warnings } = normalizeHosts('h5api.gumingnc.com,newton.gumingnc.com');
      check('E7-h5api被剔除', hosts, ['newton.gumingnc.com']);
      check('E7-有告警', warnings.length, 1);
      const wafRes = { httpStatus: 200, headers: { 'content-type': 'text/html', 'punish-loc': 'keepper' }, text: '<html>aliyun_waf_aa</html>' };
      check('E7-判为WAF', isWafPage(wafRes, wafRes.text), true);
      check('E7-正常JSON不误判', isWafPage({ httpStatus: 200, headers: { 'content-type': 'application/json' } }, '{"code":0}'), false);
    }

    // E8) 未知业务码：终止该账号（fail-closed），原文进 errors 且过 noticeSafe
    {
      const request = async (req) => {
        if (req.path.includes('/index')) {
          return { httpStatus: 200, headers: { 'content-type': 'application/json' }, text: buildIndex(3) };
        }
        return { httpStatus: 200, headers: { 'content-type': 'text/plain' }, text: buildDraw(6188, { msg: '系统繁忙', data: null }) };
      };
      const rep = await runAccount(makeAccount(), 0, mkConfig({ maxDraw: 0 }), {
        request, sleep: async () => {}, notify: async () => true,
      });
      check('E8-有错误', rep.errors.length, 1);
      check('E8-记录业务码', /6188/.test(rep.errors.join('')), true);
      check('E8-不加抽奖', rep.draws, 0);
    }

    // E9) 空响应体：实测坏 JWT 就是 HTTP 401 + 空 body（响应头 www-authenticate: …SignatureException…）
    {
      const request = async () => ({ httpStatus: 401, headers: {}, text: '' });
      const rep = await runAccount(makeAccount(), 0, mkConfig(), {
        request, sleep: async () => {}, notify: async () => true,
      });
      check('E9-401空body进invalid', rep.invalid.length, 1);
      check('E9-401无errors', rep.errors.length, 0);
      check('E9-401不命中schema', /响应结构未识别/.test(rep.errors.join('')), false);
    }
    // E9b) 404 空 body → 指向「index 路径含月份」这个最常见的真因
    {
      const request = async () => ({ httpStatus: 404, headers: {}, text: '' });
      const rep = await runAccount(makeAccount(), 0, mkConfig(), {
        request, sleep: async () => {}, notify: async () => true,
      });
      check('E9b-404进errors', rep.errors.length, 1);
      check('E9b-提示路径可覆盖', /GM_INDEX_PATH/.test(rep.errors.join('')), true);
    }
    // E9c) 502 网关 → 瞬时，重试后归外部依赖（不改退出码）
    {
      let hits = 0;
      const request = async () => {
        hits += 1;
        return { httpStatus: 502, headers: { 'content-type': 'text/html' }, text: '<html>502 Bad Gateway</html>' };
      };
      const rep = await runAccount(makeAccount(), 0, mkConfig(), {
        request, sleep: async () => {}, notify: async () => true,
      });
      check('E9c-502进external', rep.external.length, 1);
      check('E9c-502不进行errors', rep.errors.length, 0);
      check('E9c-502重试过', hits > 1, true);
    }

    // B1) 响应丢失且校准读全失败：**不得重抽**（PRD 验收项；旧实现会重抽 8 次）
    {
      let indexCalls = 0;
      let drawCalls = 0;
      const request = async (req) => {
        if (req.path.includes('/draw')) {
          drawCalls += 1;
          throw new GmError('network', 'ECONNRESET');
        }
        indexCalls += 1;
        if (indexCalls === 1) {
          return { httpStatus: 200, headers: { 'content-type': 'application/json' }, text: buildIndex(2) };
        }
        throw new GmError('network', 'ECONNRESET(index)');
      };
      const rep = await runAccount(makeAccount(), 0, mkConfig({ maxDraw: 1 }), {
        request, sleep: async () => {}, notify: async () => true,
      });
      check('B1-抽奖请求数≤1', drawCalls <= 1, true);
      check('B1-不计入成功', rep.draws, 0);
      check('B1-归外部依赖', rep.external.length, 1);
      check('B1-无异常清单', rep.errors.length, 0);
      check('B1-校准轮询过', indexCalls - 1 >= CALIBRATE_POLL_ATTEMPTS, true);
      const s = renderSummary([rep]);
      check('B1-结论进通知', /不再重抽/.test(s.content), true);
      check('B1-通知不命中分流', matchesAlertRouting(`${s.title}\n${s.content}`), false);
    }

    // B1b) 计数延迟：首读未增长、第二读才增长 → 判 counted，且**不重抽**
    {
      let drawCalls = 0;
      let indexCalls = 0;
      const request = async (req) => {
        if (req.path.includes('/draw')) {
          drawCalls += 1;
          if (drawCalls === 1) throw new GmError('network', 'read ECONNRESET');
          return { httpStatus: 200, headers: { 'content-type': 'text/plain' }, text: buildDraw(0) };
        }
        indexCalls += 1;
        // 1: 初始读（today=2）；2: 校准首读（仍是 2，计数延迟）；3: 校准第二读（3）
        const today = indexCalls >= 3 ? 3 : 2;
        return { httpStatus: 200, headers: { 'content-type': 'application/json' }, text: buildIndex(today) };
      };
      const rep = await runAccount(makeAccount(), 0, mkConfig({ maxDraw: 1 }), {
        request, sleep: async () => {}, notify: async () => true,
      });
      check('B1b-计为成功', rep.draws, 1);
      check('B1b-不重抽', drawCalls, 1);
      check('B1b-有响应丢失告警', rep.warnings.some((w) => /响应丢失/.test(w)), true);
      check('B1b-无失败', rep.errors.length + rep.external.length, 0);
    }

    // S1) 主机轮换：newton 抛 ECONNRESET 时，紧接着的请求必须落在 newton-cdn
    // （旧实现 hostCursor 与 i 叠加，实测序列是 [newton, newton]，备用主机形同虚设）
    {
      const seen = [];
      const cfg = mkConfig({ hosts: ['newton.gumingnc.com', 'newton-cdn.gumingnc.com'] });
      const request = async (req) => {
        seen.push(req.host);
        if (seen.length === 1) throw new GmError('network', 'ECONNRESET');
        return { httpStatus: 200, headers: { 'content-type': 'application/json' }, text: buildIndex(1) };
      };
      const snap = await fetchActivity(makeAccount(), cfg, { request });
      check('S1-轮换序列', seen, ['newton.gumingnc.com', 'newton-cdn.gumingnc.com']);
      check('S1-拿到状态', snap.kind, 'ok');
      // 游标只推进一次：下一次调用直接从未失败的主机开始
      seen.length = 0;
      await fetchActivity(makeAccount(), cfg, {
        request: async (req) => {
          seen.push(req.host);
          return { httpStatus: 200, headers: { 'content-type': 'application/json' }, text: buildIndex(1) };
        },
      });
      check('S1-游标已推进', seen, ['newton-cdn.gumingnc.com']);
    }

    // S2) 用户自填 label 命中失效分流关键词：成功通知不得被灌进失效 Bot
    {
      let indexCalls = 0;
      const request = async (req) => {
        if (req.path.includes('/draw')) {
          return { httpStatus: 200, headers: { 'content-type': 'text/plain' }, text: buildDraw(0) };
        }
        indexCalls += 1;
        return { httpStatus: 200, headers: { 'content-type': 'application/json' }, text: buildIndex(indexCalls === 1 ? 1 : 2) };
      };
      const account = { ...makeAccount(), label: '主号(已失效)' };
      const rep = await runAccount(account, 0, mkConfig({ maxDraw: 1 }), {
        request, sleep: async () => {}, notify: async () => true,
      });
      check('S2-label已收口', rep.tag, '账号1');
      check('S2-账号成功', rep.ok, true);
      const s = renderSummary([rep]);
      check('S2-成功通知不命中分流', matchesAlertRouting(`${s.title}\n${s.content}`), false);
      check('S2-汇总不出现label原文', /已失效/.test(s.content), false);
    }

    // S3) 4xx + HTML 不是 WAF（是路径/路由错误）：必须归 schema_changed、点名可改变量
    {
      check('S3-404HTML不算WAF',
        isWafPage({ httpStatus: 404, headers: { 'content-type': 'text/html' } }, '<html>404 Not Found</html>'), false);
      check('S3-2xxHTML仍是WAF',
        isWafPage({ httpStatus: 200, headers: { 'content-type': 'text/html' } }, '<html>请完成验证</html>'), true);
      check('S3-带waf字样不受状态码限制',
        isWafPage({ httpStatus: 403, headers: { 'content-type': 'text/html' } }, '<html>aliyun_waf_aa</html>'), true);
      const request = async () => ({
        httpStatus: 404, headers: { 'content-type': 'text/html' }, text: '<html><body>404 Not Found</body></html>',
      });
      const rep = await runAccount(makeAccount(), 0, mkConfig(), {
        request, sleep: async () => {}, notify: async () => true,
      });
      check('S3-404HTML进errors', rep.errors.length, 1);
      check('S3-404HTML不归外部', rep.external.length, 0);
      check('S3-404HTML提示改路径', /GM_INDEX_PATH/.test(rep.errors.join('')), true);
      check('S3-不误报WAF', /WAF/.test(rep.errors.join('')), false);
    }

    // S4) 未知业务码的提示里必须有「补 deviceToken」一句，且不得带分流关键词
    {
      const request = async (req) => {
        if (req.path.includes('/index')) {
          return { httpStatus: 200, headers: { 'content-type': 'application/json' }, text: buildIndex(3) };
        }
        return { httpStatus: 200, headers: { 'content-type': 'text/plain' }, text: buildDraw(6188, { msg: '系统繁忙', data: null }) };
      };
      const rep = await runAccount(makeAccount(), 0, mkConfig({ maxDraw: 0 }), {
        request, sleep: async () => {}, notify: async () => true,
      });
      const errText = rep.errors.join('');
      check('S4-提示补deviceToken', /GM_DEVICE_TOKEN/.test(errText), true);
      check('S4-文案不命中分流', matchesAlertRouting(errText), false);
      check('S4-仍fail-closed', rep.ok, false);
    }

    // S5) 只把 network/waf/transient 归外部依赖；未知类型（脚本自身 bug）必须 fail-closed 进 errors
    {
      const rep = newReporter('账号1', 'f5', 0);
      recordAbort(rep, new TypeError('x is not a function'), '第 1 抽');
      check('S5-未知类型进errors', rep.errors.length, 1);
      check('S5-未知类型不归外部', rep.external.length, 0);
      check('S5-未知类型不判成功', rep.ok, false);
      const rep2 = newReporter('账号2', 'f6', 1);
      recordAbort(rep2, new GmError('network', 'ECONNRESET'), '第 1 抽');
      check('S5-网络层仍归外部', rep2.external.length, 1);
      check('S5-网络层不进行errors', rep2.errors.length, 0);
    }

    // J1) GM_GAP_MS 下限：0 会连发，违背控速前提
    check('J1-GAP下限', resolveConfig({ GM_GAP_MS: '0' }).gapMs, 1000);
    check('J1-GAP可调大', resolveConfig({ GM_GAP_MS: '8000' }).gapMs, 8000);

    // F) 通知自洽：免单立即告警 / 成功不命中分流 / 凭证命中分流 / 未配置不命中
    {
      const fresh = (over = {}) => ({ ...newReporter('账号1', 'f1'), ...over });
      const okRep = fresh({
        ok: true, draws: 2, todayCount: 5, dailyLimit: 100, inventory: 30,
        prizes: { '买1送1券(自检虚构)': 2 }, lines: ['✅ 本轮无需抽奖'],
      });
      const s1 = renderSummary([okRep]);
      check('F1-成功不命中分流', matchesAlertRouting(`${s1.title}\n${s1.content}`), false);
      check('F2-成功标题', s1.title.includes('1/1'), true);
      check('F3-汇总含战果', /战果/.test(s1.content), true);

      const credRep = fresh({ invalid: ['账号1 JWT 已失效'], lines: [] });
      const s2 = renderSummary([credRep]);
      check('F4-凭证命中分流', matchesAlertRouting(`${s2.title}\n${s2.content}`), true);
      check('F5-凭证点名变量', /GM_TOKEN/.test(s2.content), true);
      check('F6-凭证含重新登录', /重新登录/.test(s2.content), true);

      const extRep = fresh({ external: ['读取活动状态被限流（code=4292）'] });
      const s3 = renderSummary([extRep]);
      check('F7-外部依赖不命中分流', matchesAlertRouting(`${s3.title}\n${s3.content}`), false);

      check('F8-未配置文案不命中分流', matchesAlertRouting(MSG_MISSING), false);
      check('F9-到期提醒不命中分流', matchesAlertRouting('⏰ 提示：当前 JWT 约 5 小时后到期，建议提前抓一份新的填进面板。'), false);

      // 免单立即告警（构造假响应，走真实通知路径）
      const captured = [];
      const freeRep = fresh({ draws: 7, todayCount: 9, dailyLimit: 100 });
      await notifySingleFreebie(freeRep, '爆品免单券(自检虚构)', { push: true },
        { notify: async (title, content) => { captured.push({ title, content }); return true; } });
      check('F10-免单告警条数', captured.length, 1);
      check('F11-告警含券名', /爆品免单券\(自检虚构\)/.test(captured[0].content), true);
      check('F12-告警含抽次', /第 7 抽/.test(captured[0].content), true);
      check('F13-告警不命中分流', matchesAlertRouting(`${captured[0].title}\n${captured[0].content}`), false);

      // 命中免单时主循环必须立刻调用一次告警（不等收尾）
      const alerts = [];
      let drawNo = 0;
      const request = async (req) => {
        if (req.path.includes('/index')) {
          return { httpStatus: 200, headers: { 'content-type': 'application/json' }, text: buildIndex(1) };
        }
        drawNo += 1;
        const name = drawNo === 1 ? '免单券(自检虚构)' : '买1送1券(自检虚构)';
        return {
          httpStatus: 200,
          headers: { 'content-type': 'text/plain' },
          text: encryptPayload({ code: 0, data: { prizeDisplayName: name, prizeContentId: 1 } }),
        };
      };
      const rep = await runAccount(makeAccount(), 0, mkConfig({ maxDraw: 2, push: true }), {
        request, sleep: async () => {}, notify: async (t, c) => { alerts.push({ t, c }); return true; },
      });
      check('F14-免单立即告警', alerts.length, 1);
      check('F15-免单计入战果', rep.freebies.length, 1);
      check('F16-免单在汇总里', /免单券\(自检虚构\)/.test(renderSummary([rep]).content), true);
      check('F17-免单汇总不命中分流', matchesAlertRouting(`${renderSummary([rep]).title}\n${renderSummary([rep]).content}`), false);
    }

    // G) 次数计算与常量
    check('G1-computeLeft', computeLeft({ limit: 100, todayDrawCount: 98, inventory: 30 }, 0, 0), 2);
    check('G2-库存夹紧', computeLeft({ limit: 100, todayDrawCount: 0, inventory: 3 }, 0, 0), 3);
    check('G3-maxDraw夹紧', computeLeft({ limit: 100, todayDrawCount: 0, inventory: 30 }, 0, 5), 5);
    check('G4-maxDraw剩余额度', computeLeft({ limit: 100, todayDrawCount: 0, inventory: 30 }, 4, 5), 1);
    check('G5-未知字段为0', computeLeft({ limit: null, todayDrawCount: 0, inventory: 30 }, 0, 0), 0);
    check('G6-负数归零', computeLeft({ limit: 100, todayDrawCount: 120, inventory: 30 }, 0, 0), 0);
    check('G7-免单识别', isFreebie('爆品免单券'), true);
    check('G8-非免单', isFreebie('买1送1券'), false);
    check('G9-密钥长度', ENC_KEY.length, 16);
    check('G10-加密头', requestHeaders({ token: 't', userId: 'u' }, true)['gm-origin-content-type'], 'application/json');
    check('G11-加密content-type', requestHeaders({ token: 't', userId: 'u' }, true)['content-type'], 'text/plain');
    check('G12-明文无gm-encrypt', requestHeaders({ token: 't', userId: 'u' }, false)['gm-encrypt'], undefined);
    check('G13-禁止主机不在默认列表', DEFAULT_HOSTS.includes('h5api'), false);

    // H) JWT exp 解析与脱敏
    // 夹具用**虚构**的 JWT：三段都要足够长，否则「裸 JWT 清洗」会匹配不上，
    // 断言就退化成空转（实测踩过：签名段写成 'sig' 时脱敏断言恒过）
    const fakeSig = 'c2lnbmF0dXJlLXNpZ25hdHVyZS1maXh0dXJlLW9ubHk';
    const fakeJwt = `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify({ iss: 'EXAMPLE.COM', exp: 1797200000, iat: 1796184800 })).toString('base64url')}.${fakeSig}`;
    check('H1-exp解析', jwtExpiry(fakeJwt), 1797200000);
    check('H2-剩余小时', jwtHoursLeft(fakeJwt, 1797200000 * 1000 - 3600 * 1000), 1);
    check('H3-非法JWT', jwtExpiry('not-a-jwt'), null);
    const secretJwt = `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify({ iss: 'EXAMPLE.COM' })).toString('base64url')}.${fakeSig}`;
    const leaks = [
      `authorization: Bearer ${secretJwt}`,
      `{"token":"${secretJwt}"}`,
      'ws_userid=1234567890123456789',
      `naked ${secretJwt} here`,
    ];
    for (const raw of leaks) {
      const out = redactLog(raw);
      // 断言「整段 JWT 与 userId 都不在输出里」，而不是只查某一个字母段
      check(`H4-脱敏:${raw.slice(0, 12)}`, /eyJhbGciOiJSUzI1NiJ9|1234567890123456789/.test(out), false);
    }
    check('H5-maskSecret短', maskSecret('abc'), '***');
    check('H6-maskSecret长', maskSecret('abcdefghijklmnopqrstuvwx'), 'abcdefgh***uvwx');
    check('H6b-maskSecret无重叠', maskSecret('X'.repeat(40)).length < 40, true);
    check('H7-noticeSafe命中', noticeSafe('upstream says token expired'), NOTICE_PLACEHOLDER);
    check('H8-noticeSafe不命中', noticeSafe('今日抽奖成功'), '今日抽奖成功');
    check('H9-safeCode过滤文本', safeCode('expired token'), 'unknown');
    check('H10-safeCode保留负号', safeCode(-2002), '-2002');

    // I) 自检全程离线：真实网络层一次都没被调用
    check('I1-离线', netHits.length, 0);
  } finally {
    transport = realTransport;
    globalThis.fetch = realFetch;
  }

  if (fail.length) {
    console.error(`selfcheck FAIL (${fail.length}/${pass + fail.length})`);
    for (const f of fail) console.error(`  ❌ ${f}`);
    process.exitCode = 1;
    return;
  }
  console.log(`selfcheck PASS (${pass}/${pass})`);
}

/* ------------------------------------------------------------------ */
/* 入口                                                                */
/* ------------------------------------------------------------------ */

if (require.main === module) {
  const wantSelfcheck = process.argv.includes('--selfcheck')
    || String(process.env.GM_SELFTEST ?? '') === '1';
  if (wantSelfcheck) {
    selfcheck().catch((e) => {
      console.error(`${LOG_PREFIX} selfcheck 自身异常: ${e && e.message ? e.message : e}`);
      process.exitCode = 1;
    });
  } else {
    main().catch(async (error) => {
      const isConfig = error instanceof GmError && error.type === 'config_missing';
      const msg = error instanceof GmError
        ? error.message
        : `未知错误: ${error && error.message ? error.message : String(error)}`;
      const content = isConfig
        ? msg
        : `❌ 发生异常:执行失败\n\n${noticeSafe(msg)}\n\n👉 排障后请手动重跑: ${RERUN_CMD}`;
      if (isConfig) {
        // 配置缺失是**静态指引**（不含任何凭证），只走非凭证通道。
        // 这里不过 redactLog：否则示例会被打成 `GM_TOKEN:[redacted]'`，反而看不懂该填什么。
        console.error(`${LOG_PREFIX} ${content}`);
      } else {
        logErr('❌ 发生异常:执行失败');
        logErr(msg);
      }
      const push = String(process.env.GM_PUSH ?? '1') !== '0';
      const notifyCfg = { notifyModule: String(process.env.GM_NOTIFY_MODULE ?? '') };
      // 配置缺失与执行失败用不同标题（两者处理动作不同，不能混）
      const failTitle = `${TASK_TITLE} ${isConfig ? '未配置' : '执行失败'}`;
      try {
        if (push) await notify(failTitle, content, notifyCfg);
        else if (!isConfig) log(`\n${failTitle}\n${content}`); // 配置缺失已在上面打印过，不重复
      } catch { /* 通知失败不覆盖原错误 */ }
      process.exitCode = 1;
    });
  }
}

module.exports = {
  GmError,
  // 加密
  encryptPayload,
  decryptPayload,
  looksEncrypted,
  parseBody,
  // 分类与工具
  classify,
  intOrNull,
  maskSecret,
  redactLog,
  noticeSafe,
  matchesAlertRouting,
  safeCode,
  safeMsg,
  ymdShanghai,
  hhmmShanghai,
  jwtExpiry,
  jwtHoursLeft,
  // 配置
  parseAccounts,
  normalizeHosts,
  resolveConfig,
  // 业务
  pickInventory,
  computeLeft,
  isFreebie,
  fetchActivity,
  drawOnce,
  runAccount,
  renderSummary,
  formatProgress,
  newReporter,
  notify,
  main,
  MSG_MISSING,
  constants: {
    ENC_KEY_HEX,
    WEB_ORIGIN,
    CHANNEL_CODE,
    BRAND_ID,
    CONSUME_TYPE,
    DEFAULT_ACTIVITY_ID,
    DEFAULT_INDEX_PATH,
    DEFAULT_DRAW_PATH,
    DEFAULT_HOSTS,
    FORBIDDEN_HOSTS,
    DEFAULT_TIMEOUT_MS,
    DEFAULT_GAP_MS,
    BACKOFF_MS,
    MAX_RETRY_PER_SLOT,
    CALIBRATE_EVERY,
    CALIBRATE_POLL_ATTEMPTS,
    CALIBRATE_POLL_GAP_MS,
    ALERT_KEYWORDS,
  },
};
