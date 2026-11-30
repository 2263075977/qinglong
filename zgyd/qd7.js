#!/usr/bin/env node
// cron: 35 8,20 * * *
// new Env('中国移动7日打卡');
// description: 中国移动 App「7日打卡分百万」每日打卡 + 每日 2 次夺宝抽奖（COC 画布活动；loginCheck 可重放换票，无需每天抓包）
/**
 * 这条活动是什么（规则来自活动页；接口契约见 .trellis/tasks/12-01-cmcc-qd7-checkin/ 与
 * .trellis/spec/qinglong/cmcc-qd7-checkin.md，2026-12-01 真实抓包 + 本机重放实测）
 *   每天打卡 1 次，连续 7 天给 3/5/7 天节点奖励（0.5 元 / 1 元 / 2 元话费券，V4-V5 更高）；
 *   打卡当天额外获得「天天抽奖」次数（每日 2 次，实测每日最多 2 次）。
 *   活动页 https://dev.coc.10086.cn/coc/web6/dailyLoginEvent/index
 *
 * 凭证模型：可重放的 loginCheck（与 zgyd/qwhd.js 的「换票 blob」同一模式）
 *   业务请求的鉴权只有一个 cookie：User-Token=000_<32hex>（Max-Age=1800，30 分钟）。
 *   抓到的 POST /coc/user/loginCheck（body {cocEnContent} + 头 coc-aurora / coc-en-version）
 *   **可原样重放**：2026-12-01 实测连放多次，每次都返回 code=0 与一张**全新的** User-Token，
 *   且响应 data 里直接给出打卡需要的 provinceCode / maskedMobile / userId。
 *   → 抓一次，之后永久自动换票，不需要每天进 App。
 *   blob 失效时（服务端回非 0 业务码）只能人工重抓一次，文案会点名 QD7_ACCOUNTS。
 *
 * 环境变量（必需）
 *   QD7_ACCOUNTS —— 每项一个账号的「换票 blob」，多个账号用 & 或换行分隔（保序去重）。
 *     抓法（2026-12-01 实测，4 步）：
 *       1. 手机打开「中国移动」App → 进「7日打卡分百万」活动页（dev.coc.10086.cn/coc/web6/dailyLoginEvent）
 *       2. 抓包工具把**会话关键词设成 10086.cn**（别写死某个子路径，否则新活动一条都录不到）
 *       3. 找 POST https://dev.coc.10086.cn/coc/user/loginCheck，复制三个东西：
 *            · 请求体里的 cocEnContent（约 280 字符）
 *            · 请求头 coc-aurora（约 344 字符）
 *            · 请求头 coc-en-version（形如 1486234121417629696）
 *       4. 拼成一行填进面板（可选 label 用于日志/通知里的别名）：
 *          QD7_ACCOUNTS='{"cocEnContent":"…","cocAurora":"…","cocEnVersion":"1486234121417629696","label":"主号"}'
 *
 *     可选字段 clockIn —— 想用「重放打卡密文」策略时必须填（见 QD7_CLOCKIN_MODE）：
 *       同一次抓包里找 POST https://dev.coc.10086.cn/coc/activities/prize/clockIn，
 *       复制它的请求体 cocEnContent（约 8895 字符）与请求头 coc-aurora：
 *          "clockIn":{"cocEnContent":"…","cocAurora":"…"}
 *       它内含抓包当天的设备环境信息，**隔日可能失效**；失效时脚本会自动回落到明文策略。
 *
 *     兜底写法 token —— 只含 {"token":"000_…"} 时直接用，不做换票。
 *       30 分钟寿命，仅供本地调试，**不推荐**（每天都得手工更新）。
 *
 * 环境变量（可选，前缀 QD7_）
 *   QD7_CLOCKIN_MODE=auto   auto（默认，有 clockIn blob 先重放再明文）/ plain / replay / off
 *   QD7_DRAW=1              是否抽奖（0 关闭）
 *   QD7_PUSH=1              是否发青龙通知（0 关闭）
 *   QD7_TIMEOUT_MS=15000    单请求超时（毫秒）
 *   QD7_STATE_FILE=<路径>   状态文件，默认 /ql/data/config/qd7-state.json（目录不存在则落脚本目录）
 *   QD7_GAP_MS=1200         多账号之间的间隔（毫秒，避免同 IP 突发）
 *   QD7_DRAW_GAP_MS=800     同一账号连续抽奖之间的间隔（毫秒）
 *   QD7_NOTIFY_MODULE=<路径> 手动指定青龙通知模块位置（默认自动在脚本目录/子目录/cwd 里找）
 *
 * 为什么 cron 是「每天两次」而不是高频
 *   打卡本身没有时间窗口（不像周三充值日要抢 8:00 整点），每次运行都会现签一张新 token，
 *   所以不需要靠高频去撞窗口。8:35 是主班，20:35 只是兜底（白天偶发网络/风控失败时补一次）。
 *   状态文件记录当天结论：**当天已打卡 + 抽奖已有结论 → 后续运行零请求、零通知**。
 *
 * 为什么明文接口就能用（2026-12-01 实测，推翻了 2026-11-25 的旧结论）
 *   前端确实用 wheel_bg.wasm 的 roto()/g_dt() 把 clockIn 请求体加密（body {cocEnContent} +
 *   头 coc-aurora），但**后端不验**：
 *     · 明文 templatePrize {activityId,touchCode}          → code=0（抽中谢谢惠顾），成功
 *     · 明文 drawDayNum                                   → code=0，dayRemainNum 真实递减
 *     · 明文 clockIn（缺 deviceToken）                     → code=50「参数不合法,must not be blank」
 *       ⇒ 请求已进业务参数校验层，不是被加密层拦下
 *     · 明文 clockIn（带 deviceToken:"123456"）            → code=10「领取失败！」（当天已打卡的语义）
 *   所以本脚本不需要 wasm、不需要设备指纹：明文 + 可重放密文两条路都留着，`auto` 自己挑。
 *
 * 打卡判据只认服务端状态（见 spec/error-handling.md「写接口空转」）
 *   打卡是否成功**不看** clockIn 的返回码，而是打完再查一次 consecutiveClockInQuery，
 *   看今天是否真的进了 clockInDateList。返回码只用来解释原因 ——
 *   实测同一天重复打卡会回 code=10「领取失败！」，与「真的失败」在返回码上无法区分。
 */

'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');

const LOG_PREFIX = '[qd7]';
const TASK_TITLE = '中国移动7日打卡';

const ORIGIN = 'https://dev.coc.10086.cn';
const REFERER = `${ORIGIN}/coc/web6/dailyLoginEvent/index?pageId=2090341662452445184&channelId=P00000050508`;
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 '
  + '(KHTML, like Gecko) Mobile/15E148/wkwebview leadeon/12.5.8/CMCCIT';

const LOGIN_PATH = '/coc/user/loginCheck';
const GROWTH_PATH = '/coc/activities/growth/query';
const CLOCKIN_QUERY_PATH = '/coc/activities/prize/consecutiveClockInQuery';
const CLOCKIN_PATH = '/coc/activities/prize/clockIn';
const DRAW_NUM_PATH = '/coc/activities/prize/drawDayNum';
const TEMPLATE_PRIZE_PATH = '/coc/activities/prize/templatePrize';
const ORDER_LIST_PATH = '/coc/activities/prize/activityOrderListNew';

// 四级渠道编码（= 活动页 URL 的 channelId）。growth/query 缺它会被拒（code=50「四级渠道编码不能为空」）。
const TOUCH_CODE = 'P00000001090';

// 生产环境 activityId（从主 bundle 的 [Ys.PRODUCTION] 抠出，与抓包一致）
const ACT_NON_V45 = '2125483965567111168';   // 网龄 V0-V3 的打卡活动
const ACT_V45 = '2125475757811294208';       // 网龄 V4-V5 的打卡活动
const ACT_DRAW = '2125485811118845952';      // 天天抽奖活动

// 两个 coc-en-version：登录与打卡各一个（前端硬编码，不要求用户填）
const LOGIN_EN_VERSION = '1486234121417629696';
const CLOCKIN_EN_VERSION = '1586234121417629696';
// 明文打卡的 deviceToken 占位：前端 DEVELOPMENT 分支硬编码 "123456"。
// 实测（2026-12-01）不带它 → code=50「参数不合法,must not be blank」；带上才进业务层。
const PLAIN_DEVICE_TOKEN = '123456';

const DAILY_DRAW_LIMIT = 2;
const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_GAP_MS = 1200;       // 多账号之间
const DEFAULT_DRAW_GAP_MS = 800;   // 同一账号连续抽奖之间

const NO_PRIZE_SKU = '999999999999';   // 「谢谢惠顾」的 skuCode（主 bundle prizes 表实测）
const WEEK_TARGET_DAYS = 7;

// 业务码表（来源：2026-12-01 实测 + 主 bundle 的 usePrizeRedemption chunk）
const CODE_OK = '0';
// 前端把这两个码也当「今日已打卡」（usePrizeRedemption 的 submitDailyLoginCheckIn 判定）
const CODE_CLOCKIN_DONE = new Set(['0', '1000007038', '1000006006']);
const CODE_CRED = new Set(['40', '0110508104', '0130103113']);   // 无权限 / 统一门户异常 / 登录失败
const CODE_PARAM = new Set(['50']);                              // 参数不合法
const CODE_BUG = new Set(['300']);                               // RSA 解密失败：我们不该带 coc-aurora
const CODE_EXTERNAL = new Set(['203']);                          // 活动太火爆：外部限流
const CODE_DRAW_DONE = new Set(['1000007041']);                   // 当日已无参与机会

// 下游 Node-RED 分流关键词（与 .trellis/spec/qinglong/logging-and-notify.md 一致）
const ALERT_KEYWORDS = '已失效,无效用户,失效,cookie失效,ck失效,登录失效,账号失效,账号过期,重新登录,发生异常,invalid,expired';
const NOTICE_PLACEHOLDER = '步骤失败(详情见面板日志)'; // 占位文案自身必须不含关键词

const RERUN_CMD = 'node zgyd/qd7.js';

/* ------------------------------------------------------------------ */
/* 错误类型                                                            */
/* ------------------------------------------------------------------ */

class Qd7Error extends Error {
  constructor(type, message, details = {}) {
    super(message);
    this.name = 'Qd7Error';
    // config_missing | credential | network | external | business | schema_changed | bug
    // external = 上游限流/活动火爆等外部原因：只提示、不进异常清单、不改退出码
    this.type = type;
    this.details = details;
  }
}

/* ------------------------------------------------------------------ */
/* 日志与脱敏                                                          */
/* ------------------------------------------------------------------ */

// 需要脱敏的键。凭证在服务端响应里分别叫 token（loginCheck 的 data.token）、
// cocEnContent（加密请求体）、cocAurora / coc-aurora（加密头）—— 三种形态都要盖住。
// ⚠️ `User-Token` 与 `token` 是**子串重叠**的（这是预期的，见 logging-and-notify.md）：
//    单删 `User-Token` 不会让自检转红，因为 `token` 仍能匹配 `User-Token=…` 的后半段；
//    真正守住这条的是「裸 000_<32hex> 清洗」那条断言（删掉它自检必红）。三层纵深防御都在。
const SECRET_KEYS = ['User-Token', 'cocEnContent', 'cocAurora', 'coc-aurora', 'token', 'cookie', 'authorization'];
// 既盖 `k=v` / `k: v`，也盖 JSON 的 `"k":"v"`（形态盲区实证见 logging-and-notify.md）
const SECRET_RE = new RegExp(
  `(["']?)(?:${SECRET_KEYS.join('|')})\\1\\s*[:=]\\s*["']?[^"',}\\s]+`, 'gi');

function redactLog(text) {
  let out = String(text ?? '');
  out = out.replace(SECRET_RE, (m, q) => {
    const key = m.replace(/^["']?/, '').split(/[:=]/)[0];
    return `${q}${key}${q}:[redacted]`;
  });
  // 没有 key 名的裸凭证（服务端偶尔只回一段 token，或我们自己拼日志时漏了 key）
  out = out.replace(/000_[0-9a-f]{32}/gi, '000_[redacted]');
  out = out.replace(/[0-9a-f]{64,}/gi, '[redacted-hex]');
  return out;
}

function log(msg) { console.log(`${LOG_PREFIX} ${redactLog(msg)}`); }
function logErr(msg) { console.error(`${LOG_PREFIX} ${redactLog(msg)}`); }
function logWarn(msg) { console.warn(`${LOG_PREFIX} ${redactLog(msg)}`); }

function maskSecret(secret) {
  const s = String(secret ?? '');
  if (s.length <= 20) return '***';
  return `${s.slice(0, 12)}***${s.slice(-4)}`;
}

function matchesAlertRouting(text) {
  const lower = String(text ?? '').toLowerCase();
  const compact = lower.replace(/\s+/g, '');
  return ALERT_KEYWORDS.split(',').map((k) => k.trim()).filter(Boolean)
    .some((k) => lower.includes(k) || compact.includes(k.replace(/\s+/g, '')));
}

// 外部文本进通知前逐处收口；凭证类自有文案不要过这个函数
function noticeSafe(text) {
  const t = redactLog(String(text ?? ''));
  return matchesAlertRouting(t) ? NOTICE_PLACEHOLDER : t;
}

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

// 服务端按北京时间判日期；这里用固定 +8 偏移自行换算，避免容器时区/夏令时干扰
function ymdShanghai(date = new Date()) {
  const t = new Date(date.getTime() + 8 * 3600 * 1000);
  const y = t.getUTCFullYear();
  const m = String(t.getUTCMonth() + 1).padStart(2, '0');
  const d = String(t.getUTCDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

function hhmmShanghai(date = new Date()) {
  const t = new Date(date.getTime() + 8 * 3600 * 1000);
  return `${String(t.getUTCHours()).padStart(2, '0')}:${String(t.getUTCMinutes()).padStart(2, '0')}`;
}

function num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

// 「不知道」≠ 0：Number(null) === 0 / Number('') === 0，直接用 Number 会把缺失的
// dayRemainNum 说成「0 次」。所有来自服务端的数值字段都过这个函数，缺失一律回 null。
function numOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function str(value, fallback = '') {
  return typeof value === 'string' && value ? value : fallback;
}

// 进通知的服务端文本一律收口：网龄等级只接受 V0-V5，否则当「未知」
// （动态文本收口契约见 spec/logging-and-notify.md「通知里的动态文本必须逐处收口」）
function safeLevel(level) {
  const lv = String(level ?? '').trim().toUpperCase();
  return /^V[0-5]$/.test(lv) ? lv : '';
}

// 业务码同样是服务端字段：只允许短标识符，其余显示成 unknown（不回显任意文本）
function safeCode(code) {
  const c = String(code ?? '').trim();
  return /^[A-Za-z0-9_-]{1,32}$/.test(c) ? c : 'unknown';
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseJsonLoose(text) {
  try {
    const obj = JSON.parse(text);
    return obj && typeof obj === 'object' ? obj : null;
  } catch {
    return null;
  }
}

function findSetCookie(setCookies, name) {
  for (const line of Array.isArray(setCookies) ? setCookies : []) {
    const m = new RegExp(`${name}=([^;,\\s]+)`).exec(String(line));
    if (m) return m[1];
  }
  return '';
}

/* ------------------------------------------------------------------ */
/* 配置解析                                                            */
/* ------------------------------------------------------------------ */

const MSG_MISSING = [
  '❌ 未配置环境变量 QD7_ACCOUNTS',
  '请按下面步骤取一份「换票 blob」填进面板（抓一次即可长期自动换票）:',
  '  1. 手机打开「中国移动」App → 进「7日打卡分百万」活动页',
  '     (https://dev.coc.10086.cn/coc/web6/dailyLoginEvent/index)',
  '  2. 抓包工具里把会话关键词设成 10086.cn',
  '  3. 找 POST https://dev.coc.10086.cn/coc/user/loginCheck，复制：',
  '       · 请求体里的 cocEnContent',
  '       · 请求头 coc-aurora',
  '       · 请求头 coc-en-version（形如 1486234121417629696）',
  '  4. 面板里新建环境变量:',
  '       QD7_ACCOUNTS=\'{"cocEnContent":"…","cocAurora":"…","cocEnVersion":"1486234121417629696","label":"主号"}\'',
  '     多账号用 & 或换行分隔；想用重放打卡密文时再补 "clockIn":{"cocEnContent":"…","cocAurora":"…"}',
].join('\n');

const REFETCH_HOWTO = [
  '   👉 重新抓一次换票 blob（抓包关键词写 10086.cn）:',
  '      1. 手机打开「中国移动」App → 进「7日打卡分百万」活动页（刷新一次）',
  '      2. 找 POST https://dev.coc.10086.cn/coc/user/loginCheck',
  '      3. 复制请求体 cocEnContent、请求头 coc-aurora 与 coc-en-version，整段替换 QD7_ACCOUNTS 里对应账号',
];

function splitAccounts(raw) {
  return String(raw || '')
    .split(/[\n&]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// 账号指纹：blob 的哈希前 12 位。用途只有两个：
//   ① 多账号保序去重的键 ② 状态文件的键（不落任何明文凭证）
function fingerprint(material) {
  return crypto.createHash('sha256').update(String(material), 'utf8').digest('hex').slice(0, 12);
}

function parseAccounts(raw) {
  const items = splitAccounts(raw);
  const accounts = [];
  const seen = new Set();
  const problems = [];

  items.forEach((text, index) => {
    let obj;
    try {
      obj = JSON.parse(text);
    } catch (e) {
      // ⚠️ 不回显 JSON.parse 原文：V8 的消息会截取输入片段
      //    （实测 `Unexpected token 'S', ..."nContent":SUPERSECRE"... is not valid JSON`），
      //    而 problems 会进通知正文 —— 等于把凭证片段推出去（见 spec/error-handling.md 第七节）。
      //    只保留错误类别 + 行列位置。
      const pos = /position \d+(?: \(line \d+ column \d+\))?/.exec(String(e && e.message ? e.message : ''));
      problems.push(`QD7_ACCOUNTS[${index}] 不是合法 JSON${pos ? `（${pos[0]}）` : ''}，请检查引号与转义`);
      return;
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      problems.push(`QD7_ACCOUNTS[${index}] 必须是一个 JSON 对象`);
      return;
    }

    const cocEnContent = str(obj.cocEnContent);
    const cocAurora = str(obj.cocAurora);
    const token = str(obj.token);
    if (!token && !cocEnContent) {
      problems.push(`QD7_ACCOUNTS[${index}] 既没有 cocEnContent，也没有 token`);
      return;
    }
    if (cocEnContent && !cocAurora) {
      problems.push(`QD7_ACCOUNTS[${index}] 有 cocEnContent 但缺 cocAurora（登录请求头，缺了必然被拒）`);
      return;
    }

    let clockIn = null;
    if (obj.clockIn !== undefined && obj.clockIn !== null) {
      if (typeof obj.clockIn !== 'object' || Array.isArray(obj.clockIn)) {
        problems.push(`QD7_ACCOUNTS[${index}] 的 clockIn 必须是对象`);
        return;
      }
      const ciBody = str(obj.clockIn.cocEnContent);
      const ciAurora = str(obj.clockIn.cocAurora);
      if (!ciBody || !ciAurora) {
        problems.push(`QD7_ACCOUNTS[${index}] 的 clockIn 需要同时有 cocEnContent 与 cocAurora`);
        return;
      }
      clockIn = { cocEnContent: ciBody, cocAurora: ciAurora };
    }

    const fp = fingerprint(cocEnContent || token);
    if (seen.has(fp)) return; // 保序去重
    seen.add(fp);
    accounts.push({
      fp,
      label: str(obj.label),
      cocEnContent,
      cocAurora,
      cocEnVersion: str(obj.cocEnVersion, LOGIN_EN_VERSION),
      clockIn,
      token,
      // 仅 token 兜底模式下才用得到（正常账号这两个值由 loginCheck 响应给出）
      provinceCode: str(obj.provinceCode),
      maskedMobile: str(obj.maskedMobile),
    });
  });

  return { accounts, problems };
}

function resolveConfig(env = process.env) {
  const stateDir = fs.existsSync('/ql/data/config') ? '/ql/data/config' : __dirname;
  const mode = String(str(env.QD7_CLOCKIN_MODE, 'auto')).trim().toLowerCase();
  return {
    raw: str(env.QD7_ACCOUNTS),
    clockInMode: ['auto', 'plain', 'replay', 'off'].includes(mode) ? mode : 'auto',
    draw: String(env.QD7_DRAW ?? '1') !== '0',
    push: String(env.QD7_PUSH ?? '1') !== '0',
    timeoutMs: Math.max(3000, num(env.QD7_TIMEOUT_MS, DEFAULT_TIMEOUT_MS)),
    gapMs: Math.max(0, num(env.QD7_GAP_MS, DEFAULT_GAP_MS)),
    drawGapMs: Math.max(0, num(env.QD7_DRAW_GAP_MS, DEFAULT_DRAW_GAP_MS)),
    maxDraws: DAILY_DRAW_LIMIT,
    stateFile: str(env.QD7_STATE_FILE, path.join(stateDir, 'qd7-state.json')),
  };
}

/* ------------------------------------------------------------------ */
/* 业务码分类（纯函数，便于自检）                                        */
/* ------------------------------------------------------------------ */

// 打卡返回码：0 / 1000007038 / 1000006006 都算「已打卡」（前端同一套判定）
function classifyClockInCode(code) {
  return CODE_CLOCKIN_DONE.has(String(code ?? '').trim()) ? 'ok' : 'business';
}

function classifyApiCode(code) {
  const c = String(code ?? '').trim();
  if (!c) return 'unknown';
  if (c === CODE_OK) return 'ok';
  if (CODE_BUG.has(c)) return 'bug';
  if (CODE_CRED.has(c)) return 'cred';
  if (CODE_PARAM.has(c)) return 'param';
  if (CODE_EXTERNAL.has(c)) return 'external';
  if (CODE_DRAW_DONE.has(c)) return 'done';
  return 'business';
}

// 网龄等级 → 打卡活动 id。V4/V5 用另一套活动（奖励更高），其余（含未知）一律用 V0-V3 那套。
function pickActivityId(level) {
  const lv = String(level ?? '').trim().toUpperCase();
  return (lv === 'V4' || lv === 'V5') ? ACT_V45 : ACT_NON_V45;
}

// clockInDateList 里是否已有今天（服务端给的是 YYYYMMDD 字符串）
function isSignedToday(list, today) {
  if (!Array.isArray(list)) return false;
  return list.map((x) => String(x ?? '').trim()).includes(String(today));
}

// 剩余次数 → 本次实际抽几次：0/未知 → 0；超过上限按上限
function decideDrawCount(remain, limit = DAILY_DRAW_LIMIT) {
  const n = numOrNull(remain);
  if (n === null || n <= 0) return 0;
  return Math.min(Math.floor(n), Math.max(0, limit));
}

function isNoPrize(skuCode) {
  return String(skuCode ?? '').trim() === NO_PRIZE_SKU;
}

/* ------------------------------------------------------------------ */
/* HTTP 层                                                             */
/* ------------------------------------------------------------------ */

function baseHeaders(session, cfg) {
  return {
    'content-type': 'application/json;charset=UTF-8',
    accept: '*/*',
    origin: ORIGIN,
    referer: cfg.referer || REFERER,
    'user-agent': UA,
    cookie: `User-Token=${session.token}`,
  };
}

// 默认网络层。自检会把 transport 换成必抛桩，保证 --selfcheck 全程离线。
function httpRequest({ method = 'POST', url, headers, body, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined || body === null ? null : Buffer.from(String(body), 'utf8');
    const req = https.request(url, {
      method,
      headers: payload ? { ...headers, 'content-length': payload.length } : { ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        httpStatus: res.statusCode,
        setCookies: res.headers['set-cookie'] || [],
        text: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    // unref 定时器：避免未清理句柄与 process.exitCode 碰撞（ydyp 实测踩过退出码 127）
    req.setTimeout(timeoutMs, () => req.destroy(new Qd7Error('network', `请求超时 ${timeoutMs}ms`)));
    req.on('error', (e) => reject(new Qd7Error('network', `请求失败: ${e.code || e.message}`)));
    req.end(payload || undefined);
  });
}

let transport = httpRequest; // 依赖注入点：自检里被替换成抛错桩

// 返回 { httpStatus, setCookies, text, json }：**不抛**业务失败，交给 classify* 分类。
// 业务失败一律 HTTP 200 + body 里的业务码，所以不能拿 HTTP 状态码判活。
async function rawPost(url, headers, bodyObj, cfg, deps = {}, extra = {}) {
  const request = deps.request || transport;
  const body = JSON.stringify(bodyObj);
  const res = await request({ url, ...extra, method: 'POST', headers, body, timeoutMs: cfg.timeoutMs });
  const text = String((res && res.text) || '');
  return {
    httpStatus: num(res && res.httpStatus, 0),
    setCookies: (res && res.setCookies) || [],
    text,
    json: parseJsonLoose(text),
  };
}

async function apiPost(session, cfg, apiPath, bodyObj, deps = {}, extraHeaders = {}) {
  const headers = { ...baseHeaders(session, cfg), ...extraHeaders };
  const out = await rawPost(`${ORIGIN}${apiPath}`, headers, bodyObj, cfg, deps, { path: apiPath });
  if (!out.json) {
    throw new Qd7Error('schema_changed', `${apiPath} 返回不是 JSON（长度 ${out.text.length}）`);
  }
  return out;
}

function credentialError(where, code, message) {
  const msg = str(message);
  return new Qd7Error('credential', `${where} 被拒(code=${code}${msg ? `, ${msg}` : ''})`);
}

/* ------------------------------------------------------------------ */
/* [1] 换票：loginCheck 重放 → User-Token                               */
/* ------------------------------------------------------------------ */

async function mintSession(account, cfg, deps = {}) {
  if (account.token) {
    log(`使用配置里的 User-Token（调试用，30 分钟寿命）`);
    return {
      token: account.token,
      provinceCode: account.provinceCode,
      cityCode: '',
      maskedMobile: account.maskedMobile,
      userId: '',
      source: 'config',
    };
  }

  const headers = {
    'content-type': 'application/json;charset=UTF-8',
    accept: '*/*',
    origin: ORIGIN,
    referer: cfg.referer || REFERER,
    'user-agent': UA,
    'coc-aurora': account.cocAurora,
    'coc-aurora-v': '2',
    'coc-en-version': account.cocEnVersion || LOGIN_EN_VERSION,
  };
  const out = await rawPost(`${ORIGIN}${LOGIN_PATH}`, headers, { cocEnContent: account.cocEnContent },
    cfg, deps, { path: LOGIN_PATH });
  if (!out.json) {
    throw new Qd7Error('schema_changed', `loginCheck 返回不是 JSON（长度 ${out.text.length}）`);
  }

  const code = String(out.json.code ?? '');
  // loginCheck 的输入只有这一份 blob —— 任何非 0 业务码都只能靠「重抓 blob」解决
  // （实测：cocEnContent 被截断 / 不带 coc-aurora 都回 code=50「参数不合法」）。
  // 所以这里不按 50=参数类 分流，统一归凭证类，文案才指向用户该做的动作。
  if (code !== CODE_OK) {
    throw credentialError('loginCheck', code, out.json.message);
  }

  const data = (out.json.data && typeof out.json.data === 'object') ? out.json.data : {};
  const token = str(data.token) || findSetCookie(out.setCookies, 'User-Token');
  if (!token) {
    throw new Qd7Error('credential', `loginCheck 没有下发 User-Token（code=${code}）`);
  }
  return {
    token,
    provinceCode: str(data.provinceCode),
    cityCode: str(data.cityCode),
    // maskedMobile 一律以响应为准（前端打卡传的就是它）
    maskedMobile: str(data.maskedMobile),
    userId: str(data.userId),
    source: 'mint',
  };
}

/* ------------------------------------------------------------------ */
/* [2][3] 网龄等级 / 打卡状态                                           */
/* ------------------------------------------------------------------ */

async function queryGrowth(session, cfg, deps = {}) {
  const out = await apiPost(session, cfg, GROWTH_PATH,
    { touchCode: TOUCH_CODE, provinceCode: session.provinceCode }, deps);
  const code = String(out.json.code ?? '');
  const kind = classifyApiCode(code);
  if (kind === 'cred') throw credentialError('growth/query', code, out.json.message);
  if (code !== CODE_OK) {
    throw new Qd7Error('business', `查询网龄等级失败(code=${code}${str(out.json.message) ? `, ${str(out.json.message)}` : ''})`);
  }
  const data = (out.json.data && typeof out.json.data === 'object') ? out.json.data : {};
  return { level: str(data.level), code };
}

async function queryClockIn(session, cfg, activityId, deps = {}) {
  const out = await apiPost(session, cfg, CLOCKIN_QUERY_PATH, { activityId }, deps);
  const code = String(out.json.code ?? '');
  const kind = classifyApiCode(code);
  if (kind === 'cred') throw credentialError('consecutiveClockInQuery', code, out.json.message);
  if (code !== CODE_OK) {
    throw new Qd7Error('business', `查询打卡记录失败(code=${code})`);
  }
  const data = (out.json.data && typeof out.json.data === 'object') ? out.json.data : {};
  const list = Array.isArray(data.clockInDateList)
    ? data.clockInDateList.map((x) => String(x ?? '').trim()).filter(Boolean)
    : null;
  if (list === null) {
    // 「不知道」≠「没有」：形状变了不能当成「今天没打卡」去发写请求
    throw new Qd7Error('schema_changed', 'consecutiveClockInQuery 缺少 clockInDateList');
  }
  return {
    list,
    days: Math.min(list.length, WEEK_TARGET_DAYS),
    taskCompleted: String(data.taskCompleted ?? ''),
  };
}

/* ------------------------------------------------------------------ */
/* [4] 打卡：明文 / 重放密文 两条策略                                    */
/* ------------------------------------------------------------------ */

// 本次要按什么顺序尝试。auto：有 clockIn blob 就先重放（内含真实设备环境），失败再明文。
function buildClockInPlan(account, cfg) {
  if (cfg.clockInMode === 'off') return [];
  if (cfg.clockInMode === 'plain') return ['plain'];
  if (cfg.clockInMode === 'replay') return account.clockIn ? ['replay'] : [];
  return account.clockIn ? ['replay', 'plain'] : ['plain'];
}

// 两条策略的请求体与头（实测契约，见文件头「为什么明文接口就能用」）
function clockInPayload(mode, account, session, activityId) {
  if (mode === 'replay') {
    if (!account.clockIn) throw new Qd7Error('config_missing', '缺少 clockIn blob，无法使用重放策略');
    return {
      body: { cocEnContent: account.clockIn.cocEnContent },
      headers: {
        'coc-aurora': account.clockIn.cocAurora,
        'coc-aurora-v': '2',
        'coc-en-version': CLOCKIN_EN_VERSION,
      },
    };
  }
  // plain：与前端 He({mobile: i.mobile}) 完全一致 —— mobile 传**脱敏串**（服务端认这个）
  // mobile 优先取换票响应里的 maskedMobile，只有 token 兜底账号才回落到配置值
  const mobile = session.maskedMobile || account.maskedMobile;
  const provinceCode = session.provinceCode || account.provinceCode;
  return {
    body: {
      lotteryId: activityId,
      mobile,
      deviceToken: PLAIN_DEVICE_TOKEN,
      provinceCode,
      jsonExtParam: JSON.stringify({ touchCode: TOUCH_CODE }),
    },
    headers: {},
  };
}

async function submitClockIn(account, session, cfg, activityId, deps = {}) {
  const plan = buildClockInPlan(account, cfg);
  const attempts = [];
  for (const mode of plan) {
    const payload = clockInPayload(mode, account, session, activityId);
    let out;
    try {
      out = await apiPost(session, cfg, CLOCKIN_PATH, payload.body, deps, payload.headers);
    } catch (e) {
      if (e instanceof Qd7Error && e.type === 'network') {
        attempts.push({ mode, code: 'network', kind: 'network', message: e.message });
        continue;
      }
      throw e;
    }
    const code = String(out.json.code ?? '');
    const kind = classifyApiCode(code);
    attempts.push({ mode, code, kind, message: str(out.json.message) });
    log(`${mode} 打卡返回 code=${code}${str(out.json.message) ? `(${str(out.json.message)})` : ''}`);
    if (kind === 'bug') {
      // code=300 说明我们主动带了不该带的 coc-aurora，属脚本 bug，不是用户问题
      throw new Qd7Error('bug', `打卡返回 code=${code}（RSA 解密失败：不该带 coc-aurora 头）`);
    }
    if (kind === 'cred') throw credentialError('clockIn', code, out.json.message);
    if (code === CODE_OK) break;
  }
  return attempts;
}

// 打卡是否真的生效：只认服务端状态（clockInDateList 里有没有今天）
async function verifyClockIn(session, cfg, activityId, today, deps = {}) {
  try {
    const after = await queryClockIn(session, cfg, activityId, deps);
    return { signed: isSignedToday(after.list, today), days: after.days, error: null };
  } catch (e) {
    if (e instanceof Qd7Error && e.type === 'credential') throw e;
    return { signed: null, days: null, error: e };
  }
}

function describeAttempts(attempts) {
  return attempts.map((a) => `${a.mode}=${safeCode(a.code)}`).join(' / ') || '无';
}

/* ------------------------------------------------------------------ */
/* [6] 抽奖                                                            */
/* ------------------------------------------------------------------ */

async function queryDrawNum(session, cfg, deps = {}) {
  const out = await apiPost(session, cfg, DRAW_NUM_PATH, { activityId: ACT_DRAW }, deps);
  const code = String(out.json.code ?? '');
  const kind = classifyApiCode(code);
  if (kind === 'cred') throw credentialError('drawDayNum', code, out.json.message);
  if (code !== CODE_OK) {
    throw new Qd7Error('business', `查询剩余抽奖次数失败(code=${code})`);
  }
  const data = (out.json.data && typeof out.json.data === 'object') ? out.json.data : {};
  const remain = numOrNull(data.dayRemainNum);
  if (remain === null) throw new Qd7Error('schema_changed', 'drawDayNum 缺少 dayRemainNum');
  return { remain, monthRemain: numOrNull(data.monthRemainNum) };
}

async function runDraws(session, cfg, deps = {}) {
  const sleepFn = deps.sleep || sleep;
  const { remain } = await queryDrawNum(session, cfg, deps);
  const count = decideDrawCount(remain, cfg.maxDraws);
  const prizes = [];
  let done = count === 0;   // 剩余为 0 → 今天已有结论（已抽完）

  for (let i = 0; i < count; i += 1) {
    if (i > 0) await sleepFn(cfg.drawGapMs);
    const out = await apiPost(session, cfg, TEMPLATE_PRIZE_PATH,
      { activityId: ACT_DRAW, touchCode: TOUCH_CODE }, deps);
    const code = String(out.json.code ?? '');
    const kind = classifyApiCode(code);
    if (code === CODE_OK) {
      const data = (out.json.data && typeof out.json.data === 'object') ? out.json.data : {};
      prizes.push({
        skuCode: str(data.skuCode),
        skuName: str(data.skuName),
        prizeId: str(data.prizeId),
        prizeCode: str(data.prizeCode),
      });
      log(`第 ${i + 1} 次抽奖：${str(data.skuName) || (isNoPrize(data.skuCode) ? '谢谢惠顾' : `skuCode=${str(data.skuCode)}`)}`);
      continue;
    }
    if (kind === 'cred') throw credentialError('templatePrize', code, out.json.message);
    if (kind === 'done') {
      // 1000007041：当日已无参与机会 —— 正常结束，不是故障
      log(`抽奖提示: ${str(out.json.message, '当日已无参与机会')}（code=${code}）`);
      done = true;
      break;
    }
    if (kind === 'external') {
      throw new Qd7Error('external', `抽奖被限流(code=${code})`);
    }
    throw new Qd7Error('business', `抽奖失败(code=${code}${str(out.json.message) ? `, ${str(out.json.message)}` : ''})`);
  }

  if (count > 0 && prizes.length === count) done = true;
  return { remain, count, prizes, done };
}

async function queryOrders(session, cfg, activityIds, deps = {}) {
  const out = await apiPost(session, cfg, ORDER_LIST_PATH, { activityIds }, deps);
  const code = String(out.json.code ?? '');
  const kind = classifyApiCode(code);
  if (kind === 'cred') throw credentialError('activityOrderListNew', code, out.json.message);
  if (code !== CODE_OK) throw new Qd7Error('business', `查询我的奖品失败(code=${code})`);
  const data = (out.json.data && typeof out.json.data === 'object') ? out.json.data : {};
  const dto = (data.activityOrderDTO && typeof data.activityOrderDTO === 'object') ? data.activityOrderDTO : {};
  const items = [];
  for (const [activityId, list] of Object.entries(dto)) {
    for (const it of Array.isArray(list) ? list : []) {
      if (!it || typeof it !== 'object') continue;
      items.push({
        activityId,
        skuCode: str(it.skuCode),
        skuName: str(it.skuName),
        createTime: str(it.createTime),
        status: numOrNull(it.status),
      });
    }
  }
  return { total: numOrNull(data.total) ?? items.length, items };
}

// 抽奖结果的展示文案：把「谢谢惠顾」与真奖品分开数，名字用订单列表里的 skuName 补全
function describePrizes(prizes, orders) {
  if (!Array.isArray(prizes) || prizes.length === 0) return '无';
  const nameOf = (p) => {
    if (isNoPrize(p.skuCode)) return '谢谢惠顾';
    if (p.skuName) return p.skuName;
    const hit = orders && Array.isArray(orders.items)
      ? orders.items.find((o) => o.skuCode && o.skuCode === p.skuCode)
      : null;
    if (hit && hit.skuName) return hit.skuName;
    return `奖品(skuCode=${p.skuCode || '未知'})`;
  };
  const counts = new Map();
  for (const p of prizes) {
    const name = noticeSafe(nameOf(p));
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  return [...counts.entries()].map(([name, n]) => (n > 1 ? `${name} ×${n}` : name)).join('、');
}

/* ------------------------------------------------------------------ */
/* 单账号流程                                                          */
/* ------------------------------------------------------------------ */

async function runAccount(account, index, cfg, deps = {}) {
  const tag = noticeSafe(account.label) || `账号${index + 1}`;
  const reporter = {
    tag,
    fp: account.fp,
    ok: false,
    signed: false,
    skippedClockIn: false,
    unverified: false,
    signedDays: 0,
    draws: 0,
    drawDone: false,
    lines: [],
    invalid: [],
    errors: [],
    external: [],
    warnings: [],
  };
  log(`—— ${tag} 开始（fp=${account.fp}）`);
  const today = ymdShanghai();

  // [1] 换票
  let session;
  try {
    session = await mintSession(account, cfg, deps);
  } catch (e) {
    if (e instanceof Qd7Error && e.type === 'credential') {
      logErr(`${tag} ❌ 换票失败: ${e.message}`);
      reporter.invalid.push(`${tag} 换票 blob 已失效`);
      reporter.lines.push('❌ 换票失败(loginCheck 拒绝了这份 blob)');
      return reporter;
    }
    if (e instanceof Qd7Error && e.type === 'network') {
      logWarn(`${tag} ⚠️ 换票未完成: ${e.message}`);
      reporter.external.push(noticeSafe(e.message));
      reporter.lines.push(`⚠️ 换票未完成: ${noticeSafe(e.message)}`);
      return reporter;
    }
    throw e;
  }
  reporter.lines.push(`🔑 换票成功（令牌 ${maskSecret(session.token)}，有效期 30 分钟）`);

  try {
    // [2] 网龄等级 → 选活动
    let level = '';
    let activityId = ACT_NON_V45;
    try {
      const growth = await queryGrowth(session, cfg, deps);
      // 等级是服务端文本，进通知前只接受 V0-V5（pickActivityId 自己容错未知值）
      level = safeLevel(growth.level);
      activityId = pickActivityId(growth.level);
    } catch (e) {
      if (e instanceof Qd7Error && (e.type === 'credential' || e.type === 'network')) throw e;
      const safe = noticeSafe(e && e.message ? e.message : String(e));
      reporter.warnings.push(safe);
      reporter.lines.push(`⚠️ 网龄等级未取到（按 V0-V3 处理）: ${safe}`);
      logWarn(`${tag} ⚠️ 网龄等级未取到: ${e && e.message ? e.message : e}`);
    }
    reporter.lines.push(`📅 网龄 ${level || '未知'} → 打卡活动 ${activityId}`);

    // [3] 打卡状态
    const before = await queryClockIn(session, cfg, activityId, deps);
    const signedNow = isSignedToday(before.list, today);

    if (signedNow) {
      reporter.signed = true;
      reporter.signedDays = before.days;
      log(`${tag} ✅ 今日已打卡（第 ${before.days} 天 / 共 ${WEEK_TARGET_DAYS} 天），本轮不发写请求`);
      reporter.lines.push(`✅ 今日已打卡（第 ${before.days} 天 / 共 ${WEEK_TARGET_DAYS} 天，无需操作）`);
    } else {
      // [4] 打卡
      const plan = buildClockInPlan(account, cfg);
      if (!plan.length) {
        if (cfg.clockInMode === 'off') {
          // 用户显式关掉了打卡（QD7_CLOCKIN_MODE=off）：这是「跳过」，不是失败
          reporter.skippedClockIn = true;
          reporter.warnings.push('已按 QD7_CLOCKIN_MODE 跳过打卡');
          reporter.lines.push('⏭️ 已按 QD7_CLOCKIN_MODE 跳过打卡');
        } else {
          // 指定了 replay 却没配 clockIn blob：这是**配置不全**，不是「跳过」。
          // 旧实现把它当 skipped 处理（ok=true），用户会收到「成功」而实际一次都没打
          // —— 与 spec/error-handling.md「写接口空转」同一个病。
          const msg = `QD7_CLOCKIN_MODE=${cfg.clockInMode} 但该账号没有 clockIn blob`
            + '（请按文件头注释重抓一次打卡请求，或改成 QD7_CLOCKIN_MODE=auto）';
          reporter.errors.push(noticeSafe(msg));
          reporter.lines.push(`❌ ${noticeSafe(msg)}`);
          logErr(`${tag} ❌ ${msg}`);
        }
      } else {
        log(`${tag} 今日未打卡，按 ${plan.join('→')} 策略尝试`);
        const attempts = await submitClockIn(account, session, cfg, activityId, deps);
        const allNetwork = attempts.length > 0 && attempts.every((a) => a.kind === 'network');
        if (allNetwork) {
          throw new Qd7Error('network', `打卡请求全部网络失败（${describeAttempts(attempts)}）`);
        }

        // [5] 复核：只认服务端状态
        const verify = await verifyClockIn(session, cfg, activityId, today, deps);
        const codes = describeAttempts(attempts);
        if (verify.signed === true) {
          reporter.signed = true;
          reporter.signedDays = verify.days;
          log(`${tag} ✅ 打卡生效（返回码 ${codes}，复核第 ${verify.days} 天）`);
          reporter.lines.push(`✅ 今日打卡成功（第 ${verify.days} 天 / 共 ${WEEK_TARGET_DAYS} 天；返回码 ${codes}）`);
          if (attempts.some((a) => classifyClockInCode(a.code) === 'ok')) {
            reporter.lines.push(`🎁 打卡奖励已随打卡下发（服务端未回具体券名）`);
          }
        } else if (verify.signed === null) {
          // 复核查询本身失败：**不**把「返回成功」当成功（写接口空转的反模式）。
          // 只如实报告未确认；下一轮 cron 会先查状态，真签上了就零写请求跳过。
          // ⚠️ 必须让 ok=false（unverified），否则「未确认」会被静默当成成功。
          reporter.unverified = true;
          const vErr = verify.error;
          const vType = vErr instanceof Qd7Error ? vErr.type : 'business';
          const vSafe = noticeSafe(vErr && vErr.message ? vErr.message : String(vErr));
          if (vType === 'network') {
            // 外部服务故障（超时/DNS/TLS）：只记提示 + 进度，不进异常清单、不改退出码
            // （spec/error-handling.md「外部服务故障不该污染退出码」）
            reporter.external.push(`打卡复核查询未完成: ${vSafe}`);
            reporter.lines.push('⚠️ 打卡请求已发出，但复核查询未完成（网络问题，非配置问题），下一轮会自动复核');
          } else {
            reporter.warnings.push('打卡请求已发出但复核查询失败，未能二次确认（下一轮会自动复核）');
            reporter.lines.push('⚠️ 打卡请求已发出，但复核查询失败，未能确认是否生效');
          }
        } else {
          throw new Qd7Error('business', `打卡未生效（返回码 ${codes}），服务端仍显示今天未打卡`);
        }
      }
    }

    // [6] 抽奖
    if (!cfg.draw) {
      reporter.lines.push('⏭️ 已按 QD7_DRAW=0 跳过抽奖');
      reporter.drawDone = true;
    } else {
      try {
        const draws = await runDraws(session, cfg, deps);
        reporter.draws = draws.prizes.length;
        reporter.drawDone = draws.done;
        let orders = null;
        try {
          orders = await queryOrders(session, cfg, [activityId, ACT_DRAW], deps);
        } catch (e) {
          reporter.warnings.push(noticeSafe(e && e.message ? e.message : String(e)));
        }
        if (draws.count === 0) {
          reporter.lines.push(`🎰 抽奖 0 次（今日剩余 ${draws.remain} 次，已抽完）`);
        } else {
          reporter.lines.push(`🎰 抽奖 ${draws.count} 次：${describePrizes(draws.prizes, orders)}`);
        }
        if (orders) {
          const wins = orders.items.filter((o) => !isNoPrize(o.skuCode)).length;
          reporter.lines.push(`📦 我的奖品累计 ${orders.total} 件（其中中奖 ${wins} 件）`);
        }
      } catch (e) {
        if (e instanceof Qd7Error && e.type === 'credential') throw e;
        if (e instanceof Qd7Error && (e.type === 'network' || e.type === 'external')) {
          // 网络/限流都是上游问题：只提示、不进异常清单、不改退出码
          reporter.external.push(noticeSafe(e.message));
          reporter.lines.push(`⚠️ 抽奖未完成: ${noticeSafe(e.message)}`);
        } else {
          const safe = noticeSafe(e && e.message ? e.message : String(e));
          reporter.errors.push(safe);
          reporter.lines.push(`❌ 抽奖未完成: ${safe}`);
          logErr(`${tag} ❌ 抽奖未完成: ${e && e.message ? e.message : e}`);
        }
      }
    }

    // verdict 在所有子步骤跑完之后才定稿（不允许「先置成功、后续异常只追加一行字」）
    // 「复核未确认」也算未完成：否则一次查询失败就被静默当成成功（写接口空转）。
    reporter.ok = (reporter.signed || reporter.skippedClockIn)
      && reporter.errors.length === 0
      && reporter.unverified === false;
  } catch (e) {
    if (e instanceof Qd7Error && e.type === 'credential') {
      logErr(`${tag} ❌ 会话已失效: ${e.message}`);
      reporter.invalid.push(`${tag} 会话已失效`);
      reporter.lines.push('❌ 会话已失效(需要重新换票)');
    } else if (e instanceof Qd7Error && (e.type === 'network' || e.type === 'external')) {
      logWarn(`${tag} ⚠️ ${e.message}`);
      reporter.external.push(noticeSafe(e.message));
      reporter.lines.push(`⚠️ ${noticeSafe(e.message)}`);
    } else {
      const safe = noticeSafe(e && e.message ? e.message : String(e));
      reporter.errors.push(safe);
      reporter.lines.push(`❌ ${safe}`);
      logErr(`${tag} ❌ ${e && e.message ? e.message : e}`);
    }
    reporter.ok = false;
  }

  return reporter;
}

/* ------------------------------------------------------------------ */
/* 状态文件                                                            */
/*   键 = 账号指纹（sha256 前 12 位，不含任何明文凭证）                   */
/*   按 date 隔离，跨日自动重置                                          */
/* ------------------------------------------------------------------ */

function emptyState(today = ymdShanghai()) {
  return { version: 1, date: today, accounts: {} };
}

function loadState(file, today = ymdShanghai()) {
  try {
    const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (obj && typeof obj === 'object' && obj.date === today && obj.accounts && typeof obj.accounts === 'object') {
      return { version: 1, date: today, accounts: obj.accounts };
    }
  } catch { /* 文件不存在/损坏/跨日 → 空状态 */ }
  return emptyState(today);
}

function saveState(file, state) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  } catch (e) {
    logWarn(`⚠️ 状态文件写入失败(${e && e.message ? e.message : e})：本轮仍继续，但幂等会失效。`
      + ' 请把 QD7_STATE_FILE 指到持久可写路径（青龙建议 /ql/data/config/qd7-state.json）');
  }
}

function entryFor(state, fp) {
  if (!state.accounts || typeof state.accounts !== 'object') state.accounts = {};
  const cur = state.accounts[fp];
  if (!cur || typeof cur !== 'object') state.accounts[fp] = {};
  return state.accounts[fp];
}

// 当天是否已完成：已打卡 + （抽奖已关闭 或 抽奖已有结论）
// 「跳过打卡」（QD7_CLOCKIN_MODE=off）不算完成 —— 否则调试模式会把自己记成「今天已签」。
function isDayComplete(entry, today, opts = {}) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.date !== today || !entry.signed) return false;
  if (opts.draw === false) return true;
  return entry.drawDone === true;
}

// 把本轮进度归并进状态（只记事实，**不**碰 notified 标记）。
// 用途：多账号循环里每跑完一个就落盘，中途被打断时已完成的部分不会白跑。
// ⚠️ 必须与 applyResults 分开：如果循环里就调 applyResults，它会把 notified.cred 置 true，
//    于是循环结束后那次「决定发不发通知」的调用会判定「今天已告警过」——
//    凭证类失败的通知就被自己吃掉了（实测踩过：坏 blob 退出码 0、一条通知都没有）。
// 本轮已经累计过抽奖次数的 reporter（见 mergeResult 的去重注释）
const mergedReporters = new WeakSet();

function mergeResult(state, reporter, today = ymdShanghai()) {
  const entry = entryFor(state, reporter.fp);
  entry.date = today;
  if (reporter.signed) {
    entry.signed = true;
    entry.signedDays = numOrNull(reporter.signedDays);
  }
  if (reporter.drawDone) entry.drawDone = true;
  // 抽奖次数是累计值，而 main 的循环里已经 merge 过一次（本轮中途落盘），
  // 之后 applyResults 还会再 merge 一次 —— 必须去重，否则 drawn 每轮翻倍
  if (reporter.draws > 0 && !mergedReporters.has(reporter)) {
    entry.drawn = num(entry.drawn, 0) + reporter.draws;
    mergedReporters.add(reporter);
  }
  return entry;
}

// 把本轮结果归并进状态，并决定哪些失败值得发通知（每个账号每天每类最多一次）
function applyResults(state, accounts, reporters, today = ymdShanghai()) {
  const alert = [];
  const errors = [];
  const external = [];
  for (const r of reporters) {
    const entry = mergeResult(state, r, today);
    if (!entry.notified || typeof entry.notified !== 'object') entry.notified = {};

    if (r.invalid.length) {
      if (!entry.notified.cred) { entry.notified.cred = true; alert.push(r); }
    } else if (r.external.length) {
      if (!entry.notified.ext) { entry.notified.ext = true; external.push(r); }
    } else if (!r.ok) {
      if (!entry.notified.err) { entry.notified.err = true; errors.push(r); }
    }
  }
  const allDone = accounts.every((a) => isDayComplete(state.accounts[a.fp], today, { draw: true }));
  return { alert, errors, external, allDone };
}

/* ------------------------------------------------------------------ */
/* 通知                                                                */
/* ------------------------------------------------------------------ */

function buildCandidates() {
  const fixed = [];
  const explicit = str(process.env.QD7_NOTIFY_MODULE);
  if (explicit) fixed.push(explicit);
  let dir = __dirname;
  for (let i = 0; i < 3; i += 1) {
    fixed.push(path.join(dir, 'sendNotify.js'), path.join(dir, 'notify.js'));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  fixed.push(
    path.join(process.cwd(), 'sendNotify.js'),
    path.join(process.cwd(), 'notify.js'),
    path.join(process.cwd(), 'function', 'sendNotify.js'),
    path.join(process.cwd(), 'function', 'notify.js'),
    path.join('/ql', 'data', 'scripts', 'sendNotify.js'),
    path.join('/ql', 'data', 'scripts', 'notify.js'),
    path.join('/ql', 'data', 'scripts', 'function', 'sendNotify.js'),
    path.join('/ql', 'data', 'scripts', 'function', 'notify.js'),
    path.join('/ql', 'scripts', 'sendNotify.js'),
    path.join('/ql', 'scripts', 'notify.js'),
  );
  // 第二遍：对最近两代做子目录展开（独立预算，避免把固定位置挤掉）
  const expanded = [];
  for (const root of [path.dirname(__dirname), process.cwd()].slice(0, 2)) {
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

function loadSendNotify() {
  if (sendNotifyLoaded) return sendNotifyFn;
  sendNotifyLoaded = true;
  for (const file of buildCandidates()) {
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

async function notify(title, content) {
  const fn = loadSendNotify();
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
    logWarn(`⚠️ 未找到青龙通知模块(已搜索 ${buildCandidates().length} 个候选路径)，本次未发送通知；`
      + '请把 sendNotify.js 放到脚本目录或 /ql/data/scripts/ 下。');
  }
  console.log(`\n${title}\n${content}`);
  return false;
}

// 通知正文：标题 + 正文整体必须自洽（成功路径不得命中失效关键词）
// options.problems = 被跳过的 QD7_ACCOUNTS 格式问题（已在 parseAccounts 里收口，不含输入片段）
function renderSummary(reporters, options = {}) {
  const list = Array.isArray(reporters) ? reporters : [];
  const problems = Array.isArray(options.problems) ? options.problems : [];
  const okCount = list.filter((r) => r.ok).length;
  const invalid = list.filter((r) => r.invalid.length);
  const external = list.filter((r) => !r.invalid.length && r.external.length);
  const failed = list.filter((r) => !r.ok && !r.invalid.length && !r.external.length);

  const head = invalid.length
    ? `⚠️ 有 ${invalid.length} 个账号需要重新抓取换票信息`
    : failed.length
      ? `⚠️ ${failed.length} 个账号未完成`
      : external.length
        ? `⚠️ ${external.length} 个账号因外部依赖未完成（通道/网络，非配置问题）`
        : `完成 ${okCount}/${list.length}`;

  const lines = [head, ''];
  if (problems.length) {
    // 被跳过的条目必须写进通知：否则「两个账号里一个填错」会被「完成 1/1」说成全部成功
    lines.push(`⚠️ 另有 ${problems.length} 个 QD7_ACCOUNTS 条目格式有误，本轮已跳过:`);
    for (const p of problems) lines.push(`  - ${p}`);
    lines.push('');
  }
  for (const r of list) {
    lines.push(`【${r.tag}】${r.ok ? '成功' : '失败'}`);
    for (const line of r.lines) lines.push(`  ${line}`);
    if (r.invalid.length) {
      // 凭证类自有文案：必须覆盖「已失效」「重新登录」并点名变量（不过 noticeSafe）
      lines.push(`  ❌ 换票 blob 已失效，请重新登录「中国移动」App 进「7日打卡分百万」页，重新抓 loginCheck 后更新 QD7_ACCOUNTS`);
      for (const h of REFETCH_HOWTO) lines.push(h);
    }
    for (const w of r.warnings) lines.push(`  ⚠️ ${w}`);
    for (const e of r.errors) lines.push(`  ❌ ${e}`);
    lines.push('');
  }
  lines.push(`执行时间: ${hhmmShanghai()}（北京时间）`);

  // 标题以 invalid（凭证类）为最优先：它决定这条推送进哪个 Bot，也决定面板上的可读性
  const title = invalid.length
    ? `${TASK_TITLE} ${okCount}/${list.length} 需要处理`
    : `${TASK_TITLE} ${okCount}/${list.length}`;
  return { title, content: lines.join('\n').trim() };
}

/* ------------------------------------------------------------------ */
/* 入口                                                                */
/* ------------------------------------------------------------------ */

async function main() {
  const cfg = resolveConfig();
  log(`启动 ${TASK_TITLE}（${hhmmShanghai()} 北京时间）`);

  const { accounts, problems } = parseAccounts(cfg.raw);
  if (!accounts.length) {
    // 配置缺失属非凭证类：只给指引，不发任何请求
    const lines = [MSG_MISSING];
    if (problems.length) lines.push('', '另外发现这些条目的格式问题:', ...problems.map((p) => `  - ${p}`));
    const content = lines.join('\n');
    // 这段是我们自己的模板（只含 … 占位），不走 redactLog —— 否则示例里的键名会被打歪
    console.error(`${LOG_PREFIX} ${content}`);
    if (cfg.push && loadSendNotify()) await notify(`${TASK_TITLE} 未配置`, content);
    process.exitCode = 1;
    return;
  }
  for (const p of problems) logWarn(`⚠️ ${p}（该条目已跳过）`);

  const today = ymdShanghai();
  const state = loadState(cfg.stateFile, today);
  log(`状态文件: ${cfg.stateFile}（日期 ${today}，已有 ${Object.keys(state.accounts).length} 条记录）`);

  const pending = [];
  accounts.forEach((account, originalIndex) => {
    if (!isDayComplete(state.accounts[account.fp], today, { draw: cfg.draw })) {
      // 保留原始下标：跳过已完成的账号后，通知里的「账号N」不能错位
      pending.push({ account, index: originalIndex });
    }
  });
  if (!pending.length) {
    log(`今日(${today})全部 ${accounts.length} 个账号已完成，本轮零请求、零通知直接跳过`);
    return;
  }

  log(`共 ${accounts.length} 个账号，其中 ${pending.length} 个待执行`);
  const reporters = [];
  for (let i = 0; i < pending.length; i += 1) {
    reporters.push(await runAccount(pending[i].account, pending[i].index, cfg, {}));
    // 每跑完一个就落盘（只记进度，不消耗通知节流）：中途被打断时已完成的部分不会白跑
    mergeResult(state, reporters[i], today);
    saveState(cfg.stateFile, state);
    if (i < pending.length - 1) await sleep(cfg.gapMs);
  }

  const { alert, errors, external } = applyResults(state, accounts, reporters, today);
  saveState(cfg.stateFile, state);

  // 通知正文总是渲染**全部**本轮账号（renderSummary 自己会根据 invalid/failed/external 决定标题），
  // 这样「好号已成功 + 坏号失效」的推送里两个账号都看得到。
  // 是否发送由下面四个分支（alert / errors / external / 全成功）决定，每账号每天每类最多一次。
  const send = async (list, exitCode) => {
    const { title, content } = renderSummary(list, { problems });
    if (cfg.push) await notify(title, content);
    else log(`\n${title}\n${content}`);
    // 有条目因格式错误被跳过时，即使本批都成功也置 1：
    // 否则「少跑了一个账号」会被静默当成全成功（配置缺失属非凭证类 → 退出码 1）
    process.exitCode = problems.length ? 1 : exitCode;
  };

  // 1) 凭证类失败：该进失效提醒 Bot（文案已自洽：标题与正文都指向重新抓 blob）
  if (alert.length) return send(reporters, 1);

  // 2) 全部成功：成功汇总
  if (reporters.every((r) => r.ok)) return send(reporters, 0);

  // 3) 外部依赖（网络/限流）：提醒一次，但不改退出码（不是用户能修的东西）
  if (external.length && !errors.length) return send(reporters, 0);

  // 4) 非凭证类失败：每账号每天最多告警一次
  if (errors.length || external.length) return send(reporters, errors.length ? 1 : 0);

  log('本轮未完成，但今日已告警过，静默等待下一轮');
}

/* ------------------------------------------------------------------ */
/* 离线自检（--selfcheck）：全程不发网络请求                             */
/* ------------------------------------------------------------------ */

async function selfcheck() {
  let pass = 0;
  const fail = [];
  const check = (name, actual, expected) => {
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    if (ok) pass += 1;
    else fail.push(`${name}: 期望 ${JSON.stringify(expected)} 实际 ${JSON.stringify(actual)}`);
  };
  const checkTrue = (name, cond) => check(name, Boolean(cond), true);

  // 0) 离线守卫：默认网络层换成必抛桩。
  //    验证方法：把下面两行注释掉，自检里任何漏传 deps 的调用都会真的发请求。
  const netHits = [];
  const realTransport = transport;
  const realFetch = globalThis.fetch;
  transport = (req) => { netHits.push(req && req.path); throw new Qd7Error('network', '自检禁止联网'); };
  globalThis.fetch = () => { throw new Error('自检禁止联网(fetch)'); };

  try {
    // 1) 日期按北京时间换算（不受宿主机时区影响）
    check('ymd-01:00Z', ymdShanghai(new Date('2026-12-01T01:00:00Z')), '20261201');
    check('ymd-15:59Z', ymdShanghai(new Date('2026-11-30T15:59:00Z')), '20261130');
    check('ymd-16:01Z', ymdShanghai(new Date('2026-11-30T16:01:00Z')), '20261201');

    // 2) 配置解析：多账号分隔、保序去重、缺字段指出下标、非法 JSON
    const acc = (n, extra = {}) => JSON.stringify({
      cocEnContent: `FakeCipherBody${n}`, cocAurora: `FakeAurora${n}`, label: `账号${n}`, ...extra,
    });
    const p1 = parseAccounts(`${acc(1)}&${acc(2)}\n${acc(1)}`);
    check('parse-count', p1.accounts.length, 2);
    check('parse-order', p1.accounts.map((a) => a.label), ['账号1', '账号2']);
    check('parse-fp-no-plaintext', /^[0-9a-f]{12}$/.test(p1.accounts[0].fp), true);
    const p2 = parseAccounts('{"label":"x"}');
    check('parse-missing-idx', p2.problems.length === 1 && p2.problems[0].includes('QD7_ACCOUNTS[0]'), true);
    check('parse-missing-nothing', p2.accounts.length, 0);
    const p3 = parseAccounts('not-json');
    check('parse-badjson', p3.accounts.length === 0 && p3.problems.length === 1, true);
    const p4 = parseAccounts('{"cocEnContent":"x"}');
    check('parse-aurora-required', p4.problems.length === 1 && p4.problems[0].includes('cocAurora'), true);
    const p5 = parseAccounts('{"token":"000_fakefakefakefakefakefakefakefake"}');
    check('parse-token-only', p5.accounts.length === 1 && p5.accounts[0].token.startsWith('000_'), true);
    const p6 = parseAccounts('{"cocEnContent":"x","cocAurora":"y","clockIn":{"cocEnContent":"z"}}');
    check('parse-clockin-incomplete', p6.problems.length === 1 && p6.problems[0].includes('clockIn'), true);
    // 配置 JSON 语法错误不得回显输入片段（problems 会进通知；V8 会截取 `..."cocEnContent":LEAKVALUE`）。
    // ⚠️ 断言用**短**标记（'LEAK' 4 字符）：V8 的片段只回显 9-10 字符，
    //    拿长标记（如 SUPERSECRETVALUE）做断言时片段恰好被截断，断言就变成空转
    //    （变异测证过：把 e.message 塞回 problems，长标记那版仍然全绿）。
    const p7 = parseAccounts('{"cocEnContent":LEAKVALUE}');
    check('parse-badjson-no-echo', p7.problems.length === 1 && /LEAK/.test(p7.problems[0]), false);
    checkTrue('parse-badjson-neutral', p7.problems[0].includes('不是合法 JSON'));
    // 能拿到位置时把位置带上（便于定位），但依旧不含输入片段
    const p8 = parseAccounts('[1,2');
    check('parse-badjson-position', /position \d+/.test(p8.problems[0]), true);

    // 3) 网龄 → 活动 id
    check('pick-V4', pickActivityId('V4'), ACT_V45);
    check('pick-V5', pickActivityId('V5'), ACT_V45);
    check('pick-V2', pickActivityId('V2'), ACT_NON_V45);
    check('pick-undefined', pickActivityId(undefined), ACT_NON_V45);
    check('pick-lowercase', pickActivityId('v4'), ACT_V45);

    // 4) 今日已打卡判定
    check('signed-true', isSignedToday(['20261201'], '20261201'), true);
    check('signed-false', isSignedToday([], '20261201'), false);
    check('signed-otherday', isSignedToday(['20261130'], '20261201'), false);
    check('signed-unknown', isSignedToday(undefined, '20261201'), false);

    // 5) 打卡返回码
    check('clockin-0', classifyClockInCode('0'), 'ok');
    check('clockin-1000007038', classifyClockInCode('1000007038'), 'ok');
    check('clockin-1000006006', classifyClockInCode('1000006006'), 'ok');
    check('clockin-10', classifyClockInCode('10'), 'business');

    // 6) 业务码分类（三档互不重叠）
    check('api-0', classifyApiCode('0'), 'ok');
    check('api-40', classifyApiCode('40'), 'cred');
    check('api-0110508104', classifyApiCode('0110508104'), 'cred');
    check('api-300', classifyApiCode('300'), 'bug');
    check('api-50', classifyApiCode('50'), 'param');
    check('api-203', classifyApiCode('203'), 'external');
    check('api-1000007041', classifyApiCode('1000007041'), 'done');
    check('api-10', classifyApiCode('10'), 'business');
    check('api-empty', classifyApiCode(''), 'unknown');

    // 7) 脱敏：三种形态都要盖住（裸 k=v / k: v / JSON "k":"v"）+ 无 key 的裸 token
    const leaked = [
      'User-Token=000_0123456789abcdef0123456789abcdef',
      'cookie: User-Token=000_0123456789abcdef0123456789abcdef',
      '{"cocEnContent":"AAAABBBBCCCCDDDDEEEEFFFF"}',
      '"coc-aurora":"rXpa1E90tXORzwCLYvF2EOzXur5q"',
      'cocAurora: rXpa1E90tXORzwCLYvF2EOzXur5q',
      'naked 000_0123456789abcdef0123456789abcdef here',
    ];
    for (const raw of leaked) {
      const out = redactLog(raw);
      check(`redact:${raw.slice(0, 16)}`, /0123456789abcdef|AAAABBBBCCCC|rXpa1E90tXOR/.test(out), false);
    }
    check('mask-short', maskSecret('abc'), '***');
    check('noticeSafe-hit', noticeSafe('upstream says token expired'), NOTICE_PLACEHOLDER);
    check('noticeSafe-miss', noticeSafe('今日打卡成功'), '今日打卡成功');

    // 8) 数值收口
    check('num-bad', num('invalid'), 0);
    check('numOrNull-missing', numOrNull(null), null);
    check('numOrNull-empty', numOrNull(''), null);
    check('numOrNull-ok', numOrNull('2'), 2);
    // 服务端文本收敛：网龄只接受 V0-V5，其他一律当未知（否则任意文本会进通知正文）
    check('safe-level-ok', safeLevel('v2'), 'V2');
    check('safe-level-bad', safeLevel('invalid-level'), '');
    check('safe-level-empty', safeLevel(undefined), '');
    check('safe-code-ok', safeCode('1000007038'), '1000007038');
    check('safe-code-bad', safeCode('expired token'), 'unknown');

    // 9) 抽奖次数上限
    check('draw-0', decideDrawCount(0), 0);
    check('draw-1', decideDrawCount(1), 1);
    check('draw-5', decideDrawCount(5), 2);
    check('draw-null', decideDrawCount(null), 0);
    check('draw-negative', decideDrawCount(-3), 0);
    check('draw-limit-1', decideDrawCount(5, 1), 1);
    check('noprize-yes', isNoPrize('999999999999'), true);
    check('noprize-no', isNoPrize('130000011348'), false);

    // 10) maskedMobile 必须取换票响应里的值，而不是配置里的
    const cfg = {
      clockInMode: 'auto', draw: true, push: false, timeoutMs: 1000,
      gapMs: 0, drawGapMs: 0, maxDraws: DAILY_DRAW_LIMIT,
      stateFile: path.join(require('node:os').tmpdir(), 'qd7-selfcheck-unused.json'),
      referer: REFERER,
    };
    const fakeAccount = {
      fp: 'fakefp000001',
      label: '账号1',
      cocEnContent: 'FakeCipherBody',
      cocAurora: 'FakeAurora',
      cocEnVersion: LOGIN_EN_VERSION,
      clockIn: { cocEnContent: 'FakeClockInBody', cocAurora: 'FakeClockInAurora' },
      token: '',
      provinceCode: '571',
      maskedMobile: '138****0001',   // 配置里的号（不得被使用）
    };
    const fakeSession = { token: '000_fakefakefakefakefakefakefakefake', provinceCode: '572', maskedMobile: '139****0002' };
    const plainPayload = clockInPayload('plain', fakeAccount, fakeSession, ACT_NON_V45);
    check('plain-mobile-from-response', plainPayload.body.mobile, '139****0002');
    check('plain-province-from-response', plainPayload.body.provinceCode, '572');
    check('plain-has-deviceToken', typeof plainPayload.body.deviceToken === 'string' && plainPayload.body.deviceToken.length > 0, true);
    check('plain-jsonExtParam', JSON.parse(plainPayload.body.jsonExtParam).touchCode, TOUCH_CODE);
    const replayPayload = clockInPayload('replay', fakeAccount, fakeSession, ACT_NON_V45);
    check('replay-body', replayPayload.body.cocEnContent, 'FakeClockInBody');
    check('replay-en-version', replayPayload.headers['coc-en-version'], CLOCKIN_EN_VERSION);
    checkTrue('replay-has-aurora', replayPayload.headers['coc-aurora'] === 'FakeClockInAurora');

    // 11) 打卡策略组合
    check('plan-auto-with-blob', buildClockInPlan(fakeAccount, { ...cfg, clockInMode: 'auto' }), ['replay', 'plain']);
    check('plan-auto-no-blob', buildClockInPlan({ ...fakeAccount, clockIn: null }, { ...cfg, clockInMode: 'auto' }), ['plain']);
    check('plan-plain', buildClockInPlan(fakeAccount, { ...cfg, clockInMode: 'plain' }), ['plain']);
    check('plan-replay', buildClockInPlan(fakeAccount, { ...cfg, clockInMode: 'replay' }), ['replay']);
    check('plan-replay-no-blob', buildClockInPlan({ ...fakeAccount, clockIn: null }, { ...cfg, clockInMode: 'replay' }), []);
    check('plan-off', buildClockInPlan(fakeAccount, { ...cfg, clockInMode: 'off' }), []);

    // 12) 通知自洽：标题+正文拼接后过分流，成功路径不得命中、凭证类必须命中
    const okRep = [{
      tag: '账号1', fp: 'f1', ok: true, signed: true, signedDays: 3, draws: 1, drawDone: true,
      lines: ['✅ 今日已打卡（第 3 天 / 共 7 天，无需操作）', '🎰 抽奖 1 次：谢谢惠顾', '📦 我的奖品累计 1 件（其中中奖 0 件）'],
      invalid: [], errors: [], external: [], warnings: [],
    }];
    const s1 = renderSummary(okRep);
    check('notify-ok-no-alert', matchesAlertRouting(`${s1.title}\n${s1.content}`), false);
    check('notify-ok-title', s1.title.includes('1/1'), true);
    const badRep = [{
      tag: '账号1', fp: 'f1', ok: false, signed: false, signedDays: 0, draws: 0, drawDone: false,
      lines: ['❌ 换票失败(loginCheck 拒绝了这份 blob)'],
      invalid: ['账号1 换票 blob 已失效'], errors: [], external: [], warnings: [],
    }];
    const s2 = renderSummary(badRep);
    check('notify-cred-alert', matchesAlertRouting(`${s2.title}\n${s2.content}`), true);
    check('notify-cred-title', s2.title.includes('需要处理'), true);
    check('notify-cred-names-var', s2.content.includes('QD7_ACCOUNTS'), true);
    const errRep = [{
      tag: '账号1', fp: 'f1', ok: false, signed: true, signedDays: 3, draws: 0, drawDone: false,
      lines: ['✅ 今日打卡成功（第 3 天 / 共 7 天；返回码 replay=0）', '❌ 抽奖未完成: 抽奖失败(code=500)'],
      invalid: [], errors: ['抽奖失败(code=500)'], external: [], warnings: [],
    }];
    const s3 = renderSummary(errRep);
    // 凭证类标题不能被「非凭证类失败」的 需要处理 拖下水 —— 否则「处理」含义含糊
    check('notify-business-title-plain', s3.title.includes('需要处理'), false);
    check('notify-business-no-alert', matchesAlertRouting(`${s3.title}\n${s3.content}`), false);
    // 混合账号（好 + 坏）：通知必须同时列出两者，且整体命中失效分流
    const mixed = renderSummary([okRep[0], badRep[0]]);
    check('notify-mixed-alert', matchesAlertRouting(`${mixed.title}\n${mixed.content}`), true);
    check('notify-mixed-title', mixed.title.includes('1/2'), true);
    checkTrue('notify-mixed-has-ok', mixed.content.includes('【账号1】成功'));
    checkTrue('notify-mixed-has-bad', mixed.content.includes('【账号1】失败'));
    check('notify-config-missing-no-alert', matchesAlertRouting(MSG_MISSING), false);
    check('notify-network-no-alert', matchesAlertRouting('请求失败: 超时 15000ms'), false);
    // 被跳过的格式错误条目必须出现在通知里（否则「一个填错」会被说成全成功）
    const s4 = renderSummary(okRep, { problems: ['QD7_ACCOUNTS[1] 不是合法 JSON，请检查引号与转义'] });
    check('notify-problems-listed', s4.content.includes('格式有误'), true);
    check('notify-problems-count', s4.content.includes('1 个'), true);
    check('notify-problems-no-alert', matchesAlertRouting(`${s4.title}\n${s4.content}`), false);

    // 13) 状态：跨日重置 / 幂等判定 / 通知节流
    const os = require('node:os');
    const tmpState = path.join(os.tmpdir(), `qd7-selfcheck-${process.pid}.json`);
    fs.writeFileSync(tmpState, JSON.stringify({ version: 1, date: '19700101', accounts: { f1: { signed: true, drawDone: true } } }));
    check('state-rollover-clear', Object.keys(loadState(tmpState, '20261201').accounts).length, 0);
    fs.writeFileSync(tmpState, JSON.stringify({ version: 1, date: '20261201', accounts: { f1: { signed: true, drawDone: true } } }));
    check('state-same-day-keep', loadState(tmpState, '20261201').accounts.f1.signed, true);
    fs.unlinkSync(tmpState);

    check('complete-yes', isDayComplete({ date: '20261201', signed: true, drawDone: true }, '20261201', { draw: true }), true);
    check('complete-no-draw', isDayComplete({ date: '20261201', signed: true }, '20261201', { draw: true }), false);
    check('complete-draw-off', isDayComplete({ date: '20261201', signed: true }, '20261201', { draw: false }), true);
    check('complete-otherday', isDayComplete({ date: '20261130', signed: true, drawDone: true }, '20261201', { draw: true }), false);
    check('complete-unsigned', isDayComplete({ date: '20261201', drawDone: true }, '20261201', { draw: true }), false);

    const accs = [{ fp: 'f1' }];
    const st = emptyState('20261201');
    const r1 = applyResults(st, accs, [okRep[0]], '20261201');
    check('apply-signed', st.accounts.f1.signed, true);
    check('apply-drawn', st.accounts.f1.drawn, 1);
    check('apply-allDone', r1.allDone, true);
    check('apply-no-alert', r1.alert.length, 0);

    const st2 = emptyState('20261201');
    const b1 = applyResults(st2, accs, [badRep[0]], '20261201');
    const b2 = applyResults(st2, accs, [badRep[0]], '20261201');
    check('throttle-cred-first', b1.alert.length, 1);
    check('throttle-cred-second', b2.alert.length, 0);
    check('throttle-not-signed', st2.accounts.f1.signed, undefined);

    const st3 = emptyState('20261201');
    const e1 = applyResults(st3, accs, [errRep[0]], '20261201');
    const e2 = applyResults(st3, accs, [errRep[0]], '20261201');
    check('throttle-err-first', e1.errors.length, 1);
    check('throttle-err-second', e2.errors.length, 0);

    // 13.1) 循环内只落进度，不消耗通知节流 —— 否则凭证类失败永远发不出通知
    const st4 = emptyState('20261201');
    mergeResult(st4, badRep[0], '20261201');
    check('merge-no-notified', st4.accounts.f1.notified, undefined);
    const afterMerge = applyResults(st4, accs, [badRep[0]], '20261201');
    check('merge-then-apply-alert', afterMerge.alert.length, 1);
    const afterMerge2 = applyResults(st4, accs, [badRep[0]], '20261201');
    check('merge-then-apply-second-silent', afterMerge2.alert.length, 0);

    // 13.2) 同一个 reporter 被 merge 两次（main 循环 + applyResults）不得把 drawn 翻倍
    const stD = emptyState('20261201');
    const drawRep = { ...okRep[0], fp: 'fdraw', draws: 2 };
    mergeResult(stD, drawRep, '20261201');
    mergeResult(stD, drawRep, '20261201');
    check('merge-drawn-once', stD.accounts.fdraw.drawn, 2);

    // 14) 端到端夹具：换票 → 网龄 → 查状态(空) → 重放打卡 → 复核(已签) → 抽奖 → 订单
    const hits = [];
    const route = (json) => ({ httpStatus: 200, text: JSON.stringify(json), setCookies: [] });
    const mkRequest = (overrides = {}) => async (req) => {
      hits.push(req.path);
      if (overrides[req.path]) return overrides[req.path](req);
      switch (req.path) {
        case LOGIN_PATH:
          return {
            httpStatus: 200,
            setCookies: [`User-Token=000_fakefakefakefakefakefakefakefake; Max-Age=1800; Path=/`],
            text: JSON.stringify({
              code: '0', message: '成功',
              data: { token: '000_fakefakefakefakefakefakefakefake', provinceCode: '571', cityCode: '574', maskedMobile: '139****0002', userId: 'fakeUser' },
            }),
          };
        case GROWTH_PATH:
          return route({ code: '0', message: '成功', data: { level: 'V2' } });
        case CLOCKIN_QUERY_PATH:
          // 第一次查：今天没打卡；第二次查（复核）：今天已打卡
          return route(hits.filter((p) => p === CLOCKIN_QUERY_PATH).length === 1
            ? { code: '0', message: '成功', data: { clockInDateList: ['20261130'], taskCompleted: '1' } }
            : { code: '0', message: '成功', data: { clockInDateList: ['20261130', ymdShanghai()], taskCompleted: '1' } });
        case CLOCKIN_PATH:
          return route({ code: '0', message: '成功', data: { skuCode: null } });
        case DRAW_NUM_PATH:
          return route({ code: '0', message: '成功', data: { dayRemainNum: 1, monthRemainNum: 60 } });
        case TEMPLATE_PRIZE_PATH:
          return route({ code: '0', message: '成功', data: { skuCode: '999999999999', prizeId: '1', prizeCode: 'p1' } });
        case ORDER_LIST_PATH:
          return route({ code: '0', message: '成功', data: { total: 2, activityOrderDTO: { [ACT_DRAW]: [{ skuCode: '999999999999', skuName: '谢谢惠顾' }] } } });
        default:
          throw new Error(`自检夹具没有覆盖的接口: ${req.path}`);
      }
    };

    const runReporter = await runAccount(fakeAccount, 0, cfg, { request: mkRequest(), sleep: () => {} });
    check('e2e-ok', runReporter.ok, true);
    check('e2e-signed', runReporter.signed, true);
    check('e2e-days', runReporter.signedDays, 2);
    check('e2e-draws', runReporter.draws, 1);
    check('e2e-drawDone', runReporter.drawDone, true);
    check('e2e-no-invalid', runReporter.invalid.length, 0);
    check('e2e-no-errors', runReporter.errors.length, 0);
    checkTrue('e2e-log-clockin', runReporter.lines.some((l) => l.includes('今日打卡成功')));
    checkTrue('e2e-log-prize', runReporter.lines.some((l) => l.includes('谢谢惠顾')));
    checkTrue('e2e-notice-clean', !matchesAlertRouting(`${renderSummary([runReporter]).title}\n${renderSummary([runReporter]).content}`));
    check('e2e-hits', hits, [LOGIN_PATH, GROWTH_PATH, CLOCKIN_QUERY_PATH, CLOCKIN_PATH, CLOCKIN_QUERY_PATH, DRAW_NUM_PATH, TEMPLATE_PRIZE_PATH, ORDER_LIST_PATH]);

    // 14.1) 幂等：状态里今天已签完 → 零请求（main 里的 pending 过滤就是这条）
    const stDone = emptyState(ymdShanghai());
    applyResults(stDone, [{ fp: fakeAccount.fp }], [runReporter], ymdShanghai());
    check('e2e-state-complete', isDayComplete(stDone.accounts[fakeAccount.fp], ymdShanghai(), { draw: true }), true);

    // 14.2) 已签的账号：只查状态，不发 clockIn 写请求
    const hits2 = [];
    const req2 = async (req) => {
      hits2.push(req.path);
      if (req.path === LOGIN_PATH) {
        return { httpStatus: 200, setCookies: [], text: JSON.stringify({ code: '0', data: { token: '000_fakefakefakefakefakefakefakefake', provinceCode: '571', maskedMobile: '139****0002' } }) };
      }
      if (req.path === GROWTH_PATH) return route({ code: '0', data: { level: 'V4' } });
      if (req.path === CLOCKIN_QUERY_PATH) return route({ code: '0', data: { clockInDateList: [ymdShanghai()], taskCompleted: '1' } });
      if (req.path === DRAW_NUM_PATH) return route({ code: '0', data: { dayRemainNum: 0 } });
      if (req.path === ORDER_LIST_PATH) return route({ code: '0', data: { total: 0, activityOrderDTO: {} } });
      throw new Error(`已签账号不该发写请求: ${req.path}`);
    };
    const rep2 = await runAccount({ ...fakeAccount, clockIn: null }, 0, cfg, { request: req2, sleep: () => {} });
    check('idem-no-clockin-write', hits2.includes(CLOCKIN_PATH), false);
    check('idem-no-template-prize', hits2.includes(TEMPLATE_PRIZE_PATH), false);
    check('idem-ok', rep2.ok, true);
    check('idem-used-v45', hits2.includes(CLOCKIN_QUERY_PATH), true);

    // 14.3) 打卡 code=10（今天已签的语义）+ 复核已签 → 判成功
    const hits3 = [];
    const req3 = async (req) => {
      hits3.push(req.path);
      if (req.path === LOGIN_PATH) return { httpStatus: 200, setCookies: [], text: JSON.stringify({ code: '0', data: { token: '000_fakefakefakefakefakefakefakefake', provinceCode: '571', maskedMobile: '139****0002' } }) };
      if (req.path === GROWTH_PATH) return route({ code: '0', data: { level: 'V2' } });
      if (req.path === CLOCKIN_QUERY_PATH) {
        return route(hits3.filter((p) => p === CLOCKIN_QUERY_PATH).length === 1
          ? { code: '0', data: { clockInDateList: [], taskCompleted: '1' } }
          : { code: '0', data: { clockInDateList: [ymdShanghai()], taskCompleted: '1' } });
      }
      if (req.path === CLOCKIN_PATH) return route({ code: '10', message: '领取失败！' });
      if (req.path === DRAW_NUM_PATH) return route({ code: '0', data: { dayRemainNum: 0 } });
      if (req.path === ORDER_LIST_PATH) return route({ code: '0', data: { total: 0, activityOrderDTO: {} } });
      throw new Error(`夹具未覆盖: ${req.path}`);
    };
    const rep3 = await runAccount(fakeAccount, 0, cfg, { request: req3, sleep: () => {} });
    check('code10-but-signed-ok', rep3.ok, true);
    check('code10-both-modes-tried', hits3.filter((p) => p === CLOCKIN_PATH).length, 2);

    // 14.4) 换票被拒 → 凭证类，文案必须命中失效分流
    const req4 = async (req) => {
      if (req.path === LOGIN_PATH) return route({ code: '50', message: '参数不合法' });
      throw new Error(`换票失败后不该再发请求: ${req.path}`);
    };
    const rep4 = await runAccount(fakeAccount, 0, cfg, { request: req4, sleep: () => {} });
    check('mint-rejected-invalid', rep4.invalid.length, 1);
    check('mint-rejected-not-ok', rep4.ok, false);
    checkTrue('mint-rejected-alert', matchesAlertRouting(`${renderSummary([rep4]).title}\n${renderSummary([rep4]).content}`));

    // 14.5) 抽奖次数为 0 → 零抽奖请求（不白扣次数）
    const hits5 = [];
    const req5 = async (req) => {
      hits5.push(req.path);
      if (req.path === LOGIN_PATH) return { httpStatus: 200, setCookies: [], text: JSON.stringify({ code: '0', data: { token: '000_fakefakefakefakefakefakefakefake', provinceCode: '571', maskedMobile: '139****0002' } }) };
      if (req.path === GROWTH_PATH) return route({ code: '0', data: { level: 'V2' } });
      if (req.path === CLOCKIN_QUERY_PATH) return route({ code: '0', data: { clockInDateList: [ymdShanghai()], taskCompleted: '1' } });
      if (req.path === DRAW_NUM_PATH) return route({ code: '0', data: { dayRemainNum: 0 } });
      if (req.path === ORDER_LIST_PATH) return route({ code: '0', data: { total: 0, activityOrderDTO: {} } });
      throw new Error(`剩余 0 次不该抽奖: ${req.path}`);
    };
    const rep5 = await runAccount(fakeAccount, 0, cfg, { request: req5, sleep: () => {} });
    check('draw0-no-request', hits5.includes(TEMPLATE_PRIZE_PATH), false);
    check('draw0-ok', rep5.ok, true);
    check('draw0-drawDone', rep5.drawDone, true);

    // 14.6) 打卡返回 0 但复核查询失败 → **不得**判成功（写接口空转的反模式）
    const hits6 = [];
    const req6 = async (req) => {
      hits6.push(req.path);
      if (req.path === LOGIN_PATH) return { httpStatus: 200, setCookies: [], text: JSON.stringify({ code: '0', data: { token: '000_fakefakefakefakefakefakefakefake', provinceCode: '571', maskedMobile: '139****0002' } }) };
      if (req.path === GROWTH_PATH) return route({ code: '0', data: { level: 'V2' } });
      if (req.path === CLOCKIN_QUERY_PATH) {
        if (hits6.filter((p) => p === CLOCKIN_QUERY_PATH).length === 1) {
          return route({ code: '0', data: { clockInDateList: [], taskCompleted: '1' } });
        }
        // 复核那一次返回非 JSON → schema_changed（非凭证类）
        return { httpStatus: 200, text: '<html>gateway error</html>', setCookies: [] };
      }
      if (req.path === CLOCKIN_PATH) return route({ code: '0', message: '成功', data: {} });
      if (req.path === DRAW_NUM_PATH) return route({ code: '0', data: { dayRemainNum: 0 } });
      if (req.path === ORDER_LIST_PATH) return route({ code: '0', data: { total: 0, activityOrderDTO: {} } });
      throw new Error(`夹具未覆盖: ${req.path}`);
    };
    const rep6 = await runAccount(fakeAccount, 0, cfg, { request: req6, sleep: () => {} });
    check('verify-fail-not-signed', rep6.signed, false);
    check('verify-fail-not-ok', rep6.ok, false);
    check('verify-fail-unverified', rep6.unverified, true);
    checkTrue('verify-fail-warns', rep6.warnings.some((w) => w.includes('复核')));
    check('verify-fail-not-complete', isDayComplete(entryFor(emptyState(ymdShanghai()), fakeAccount.fp), ymdShanghai(), { draw: true }), false);
    // 「未确认」必须进通知（归 errors 通道），且不得命中失效关键词
    const stV = emptyState('20261201');
    const vRes = applyResults(stV, [{ fp: 'f1' }], [rep6], '20261201');
    check('verify-fail-notifies', vRes.errors.length, 1);
    check('verify-fail-not-alert', vRes.alert.length, 0);
    const sV = renderSummary([rep6]);
    check('verify-fail-notice-no-alert', matchesAlertRouting(`${sV.title}\n${sV.content}`), false);
    checkTrue('verify-fail-notice-says-unfinished', sV.content.includes('未完成'));

    // 14.7) 打卡返回 0 但复核仍显示今天未打卡 → 必须判失败（写接口空转）
    const hits7 = [];
    const req7 = async (req) => {
      hits7.push(req.path);
      if (req.path === LOGIN_PATH) return { httpStatus: 200, setCookies: [], text: JSON.stringify({ code: '0', data: { token: '000_fakefakefakefakefakefakefakefake', provinceCode: '571', maskedMobile: '139****0002' } }) };
      if (req.path === GROWTH_PATH) return route({ code: '0', data: { level: 'V2' } });
      if (req.path === CLOCKIN_QUERY_PATH) return route({ code: '0', data: { clockInDateList: [], taskCompleted: '1' } });
      if (req.path === CLOCKIN_PATH) return route({ code: '0', message: '成功', data: {} });
      throw new Error(`夹具未覆盖: ${req.path}`);
    };
    const rep7 = await runAccount(fakeAccount, 0, cfg, { request: req7, sleep: () => {} });
    check('empty-after-clockin-not-ok', rep7.ok, false);
    check('empty-after-clockin-not-signed', rep7.signed, false);
    check('empty-after-clockin-errors', rep7.errors.length, 1);

    // 14.8) QD7_CLOCKIN_MODE=off：跳过打卡不算失败，也不记「已签」
    const hits8 = [];
    const req8 = async (req) => {
      hits8.push(req.path);
      if (req.path === LOGIN_PATH) return { httpStatus: 200, setCookies: [], text: JSON.stringify({ code: '0', data: { token: '000_fakefakefakefakefakefakefakefake', provinceCode: '571', maskedMobile: '139****0002' } }) };
      if (req.path === GROWTH_PATH) return route({ code: '0', data: { level: 'V2' } });
      if (req.path === CLOCKIN_QUERY_PATH) return route({ code: '0', data: { clockInDateList: [], taskCompleted: '1' } });
      if (req.path === DRAW_NUM_PATH) return route({ code: '0', data: { dayRemainNum: 0 } });
      if (req.path === ORDER_LIST_PATH) return route({ code: '0', data: { total: 0, activityOrderDTO: {} } });
      throw new Error(`QD7_CLOCKIN_MODE=off 不该写打卡: ${req.path}`);
    };
    const rep8 = await runAccount(fakeAccount, 0, { ...cfg, clockInMode: 'off' }, { request: req8, sleep: () => {} });
    check('clockin-off-skipped', rep8.skippedClockIn, true);
    check('clockin-off-not-signed', rep8.signed, false);
    check('clockin-off-ok', rep8.ok, true);
    check('clockin-off-no-write', hits8.includes(CLOCKIN_PATH), false);
    const stOff = emptyState(ymdShanghai());
    mergeResult(stOff, rep8, ymdShanghai());
    check('clockin-off-not-complete', isDayComplete(stOff.accounts[fakeAccount.fp], ymdShanghai(), { draw: true }), false);

    // 14.9) QD7_CLOCKIN_MODE=replay 但没配 clockIn blob → 配置不全，**不得**当「跳过=成功」
    const mkBase = (extra = {}) => async (req) => {
      if (req.path === LOGIN_PATH) return { httpStatus: 200, setCookies: [], text: JSON.stringify({ code: '0', data: { token: '000_fakefakefakefakefakefakefakefake', provinceCode: '571', maskedMobile: '139****0002' } }) };
      if (req.path === GROWTH_PATH) return route({ code: '0', data: { level: 'V2' } });
      if (req.path === CLOCKIN_QUERY_PATH) return route({ code: '0', data: { clockInDateList: [], taskCompleted: '1' } });
      if (extra[req.path]) return extra[req.path](req);
      throw new Error(`夹具未覆盖: ${req.path}`);
    };
    const rep9 = await runAccount({ ...fakeAccount, clockIn: null }, 0,
      { ...cfg, clockInMode: 'replay', draw: false }, { request: mkBase(), sleep: () => {} });
    check('replay-no-blob-not-ok', rep9.ok, false);
    check('replay-no-blob-not-skipped', rep9.skippedClockIn, false);
    check('replay-no-blob-errors', rep9.errors.length, 1);
    checkTrue('replay-no-blob-names-var', rep9.errors[0].includes('QD7_CLOCKIN_MODE'));
    const stR9 = emptyState('20261201');
    const r9 = applyResults(stR9, [{ fp: 'f1' }], [rep9], '20261201');
    check('replay-no-blob-notify-error', r9.errors.length, 1);
    check('replay-no-blob-no-alert', r9.alert.length, 0);
    checkTrue('replay-no-blob-notice-no-alert', !matchesAlertRouting(`${
      renderSummary([rep9]).title}\n${renderSummary([rep9]).content}`));

    // 14.10) 打卡后复核查询遇网络故障 → 归外部（不计入异常清单、不改退出码），但不得判成功
    const req10 = mkBase({
      [CLOCKIN_PATH]: () => route({ code: '0', message: '成功', data: {} }),
      // 第二次查询（复核）抛网络错
    });
    let q10 = 0;
    const req10w = async (req) => {
      if (req.path === CLOCKIN_QUERY_PATH) {
        q10 += 1;
        if (q10 > 1) throw new Qd7Error('network', '请求失败: ECONNRESET');
      }
      return req10(req);
    };
    const rep10 = await runAccount(fakeAccount, 0, { ...cfg, draw: false },
      { request: req10w, sleep: () => {} });
    check('verify-net-not-ok', rep10.ok, false);
    check('verify-net-unverified', rep10.unverified, true);
    check('verify-net-external', rep10.external.length, 1);
    check('verify-net-no-errors', rep10.errors.length, 0);
    const st10 = emptyState('20261201');
    const r10 = applyResults(st10, [{ fp: 'f1' }], [rep10], '20261201');
    check('verify-net-aggregate-external', r10.external.length, 1);
    check('verify-net-aggregate-no-errors', r10.errors.length, 0);
    checkTrue('verify-net-notice-no-alert', !matchesAlertRouting(`${
      renderSummary([rep10]).title}\n${renderSummary([rep10]).content}`));

    // 14.11) 账号名（用户自填 label）也是外部动态文本，命中关键词必须收口成中性占位
    //        （否则「成功」通知会被用户自己的别名拖进失效 Bot）
    const rep11 = await runAccount({ ...fakeAccount, label: 'invalid号' }, 0,
      { ...cfg, clockInMode: 'off', draw: false }, { request: mkBase(), sleep: () => {} });
    check('tag-sanitized', rep11.tag, NOTICE_PLACEHOLDER);
    checkTrue('tag-sanitized-notice-no-alert', !matchesAlertRouting(`${
      renderSummary([rep11]).title}\n${renderSummary([rep11]).content}`));

    // 14.12) 抽奖被限流(203) → 归外部（不污染异常清单/退出码）
    const hits12 = [];
    const req12 = async (req) => {
      hits12.push(req.path);
      if (req.path === LOGIN_PATH) return { httpStatus: 200, setCookies: [], text: JSON.stringify({ code: '0', data: { token: '000_fakefakefakefakefakefakefakefake', provinceCode: '571', maskedMobile: '139****0002' } }) };
      if (req.path === GROWTH_PATH) return route({ code: '0', data: { level: 'V2' } });
      if (req.path === CLOCKIN_QUERY_PATH) return route({ code: '0', data: { clockInDateList: [ymdShanghai()], taskCompleted: '1' } });
      if (req.path === DRAW_NUM_PATH) return route({ code: '0', data: { dayRemainNum: 1 } });
      if (req.path === TEMPLATE_PRIZE_PATH) return route({ code: '203', message: '活动太火爆' });
      throw new Error(`夹具未覆盖: ${req.path}`);
    };
    const rep12 = await runAccount(fakeAccount, 0, cfg, { request: req12, sleep: () => {} });
    check('draw-203-external', rep12.external.length, 1);
    check('draw-203-no-errors', rep12.errors.length, 0);
    check('draw-203-not-done', rep12.drawDone, false);
    const st12 = emptyState('20261201');
    const r12 = applyResults(st12, [{ fp: 'f1' }], [rep12], '20261201');
    check('draw-203-aggregate-external', r12.external.length, 1);
    check('draw-203-aggregate-no-errors', r12.errors.length, 0);
    checkTrue('draw-203-notice-no-alert', !matchesAlertRouting(`${
      renderSummary([rep12]).title}\n${renderSummary([rep12]).content}`));

    // 15) 自检全程离线：上面的真实网络层一次都没被调用
    check('offline-no-transport-hit', netHits.length, 0);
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

if (require.main === module) {
  if (process.argv.includes('--selfcheck')) {
    selfcheck().catch((e) => {
      console.error(`${LOG_PREFIX} selfcheck 自身异常: ${e && e.message ? e.message : e}`);
      process.exitCode = 1;
    });
  } else {
    main().catch(async (error) => {
      const msg = error instanceof Qd7Error
        ? error.message
        : `未知错误: ${error && error.message ? error.message : String(error)}`;
      const isConfig = error instanceof Qd7Error && error.type === 'config_missing';
      logErr(`❌ ${isConfig ? '配置缺失' : '发生异常:执行失败'}`);
      logErr(msg);
      const content = isConfig
        ? msg
        : `❌ 发生异常:执行失败\n\n${noticeSafe(msg)}\n\n👉 排障后请手动重跑: ${RERUN_CMD}`;
      try { await notify(`${TASK_TITLE} 执行失败`, content); } catch { /* 通知失败不覆盖原错误 */ }
      process.exitCode = 1;
    });
  }
}

module.exports = {
  Qd7Error,
  ymdShanghai,
  maskSecret,
  redactLog,
  noticeSafe,
  matchesAlertRouting,
  safeLevel,
  safeCode,
  parseAccounts,
  resolveConfig,
  pickActivityId,
  isSignedToday,
  classifyClockInCode,
  classifyApiCode,
  decideDrawCount,
  isNoPrize,
  buildClockInPlan,
  clockInPayload,
  mintSession,
  queryClockIn,
  submitClockIn,
  runDraws,
  queryOrders,
  describePrizes,
  runAccount,
  loadState,
  saveState,
  isDayComplete,
  mergeResult,
  applyResults,
  renderSummary,
  MSG_MISSING,
  constants: {
    ORIGIN, LOGIN_PATH, GROWTH_PATH, CLOCKIN_QUERY_PATH, CLOCKIN_PATH,
    DRAW_NUM_PATH, TEMPLATE_PRIZE_PATH, ORDER_LIST_PATH,
    TOUCH_CODE, ACT_NON_V45, ACT_V45, ACT_DRAW,
    LOGIN_EN_VERSION, CLOCKIN_EN_VERSION, NO_PRIZE_SKU, DAILY_DRAW_LIMIT,
  },
};
