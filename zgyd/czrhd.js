#!/usr/bin/env node
// cron: 0 8 * * 3
// new Env('中国移动周三充值日抢券');
// description: 中国移动 App「周三充值日」整点抢充值券（drawPrize），每周三 8:00 换票 → 查状态 → 抢券 → 通知；不碰充值下单
/**
 * 这条活动到底是什么（官方规则原文，2026-11-25 用户截图）
 *   「一、周三充值整点抢 —— 活动期间，每周三 8:00（新疆、西藏 10:00），中国移动用户
 *     （不含中国港澳台地区）进入活动页面可参与领取中国移动 APP 充值福利，
 *     **每用户每周三活动均可参与一次**，有机会领取 2 元至 88 元不等的充值券，
 *     数量有限，先到先得，发完即止。」
 *   → 一周只有一场，每户每周一次；中的是 2~88 元不等的充值立减/折扣/加享券。
 *
 * 范围（有意做窄）
 *   只做这一件事：wx.10086.cn/hlwyxhdhub/api/wedrecharge/drawPrize。
 *   拿到券后请自己到中国移动 App 里用券充值。**不打卡、不领无忧券/权益券、绝不下单支付**
 *   （充值在 App 原生收银台，属资金操作，风险不该由脚本承担）。
 *
 * 环境变量（必需）
 *   CZRHD_ACCOUNTS  每项一个账号的「换票 blob」，多个账号用 & 或换行分隔（保序去重）。
 *     抓法（2026-11-25 实测）:
 *       1. 打开「中国移动」App → 进「周三充值日」活动页
 *       2. 抓包工具里找 POST https://wx.10086.cn/qwhdsso/appTokenLogin?sid=…
 *       3. 「复制为 cURL」，取 body 整个 JSON，再补一个字段 "yx"
 *          （yx 来自同一次请求 cookie 里的 `yx=…`，也出现在活动页 URL 的 `yx=` 参数里）
 *       形如: {"jwtToken":"…","token":"JSESSIONID=…; UID=…; ticketID=…","provinceCode":"571",
 *              "cityCode":"0574","userCheckId":"446d87a0b","carrierOperator":"002",
 *              "appVersionCode":"12.5.7","yx":"9000355298"}
 *     这个 blob 里的 token 可**重放换票**，但寿命很短 —— 实测 2026-11-25 那份只换了几次票就报
 *     「APP登录状态已过期」，之后再也换不出来（连用真 token 也不行）。所以推荐下面这条：
 *
 *     【推荐】把 qwhd 里已经配好的 autoLogin 模板整块拷进本账号的 "mint" 字段：
 *       {"yx":"9000355298","provinceCode":"571",…,"mint":{"xk":"…","reqBody":{"cellNum":"…",…}}}
 *     有 mint 时每次运行先现签一张新 App 会话，永久免人工；
 *     风控纪律与 qwhd 一致：两次至少隔 10 分钟、每天最多 3 次（正好=三场）。
 *     ⚠️ 千万别拿改坏的 token 去试换票 —— 实测会让服务端把整张票作废（连真 token 一起死）。
 *
 * 环境变量（可选，前缀 CZRHD_）
 *   CZRHD_WRITE=1           0 = 只读模式：只查状态、不发抽奖请求（默认 1）
 *   CZRHD_PUSH=1            是否发青龙通知（默认 1）
 *   CZRHD_TIMEOUT_MS=15000  单请求超时（毫秒）
 *   CZRHD_STATE_FILE=<路径>  状态文件，默认 /ql/data/config/.czrhd-state.json（目录不存在则落到脚本目录）
 *   CZRHD_RETRY=20          抢不到时的重试次数（默认 20，配 3s 间隔 ≈ 60s 抢券窗口）
 *   CZRHD_RETRY_MS=3000     重试间隔（默认 3 秒）—— 先到先得，窗口短，靠短间隔磨开闸误差
 *   CZRHD_FORCE=0           1 = 非周三也发写请求（排障用；默认非周三只查不发，省得白消耗）
 *   CZRHD_PAGE_ID / CZRHD_CHANNEL_ID / CZRHD_RED_CODE  活动页参数（一般不用改）
 *
 * 为什么 cron 是「每周三 8:00 一次」而不是高频
 *   官方规则就一场：每周三 8:00（新疆/西藏 10:00），每户每周一次，先到先得。
 *   高频跑没意义（重复参与只会回 160003），在 8:00 之外跑也只是白给风控看。
 *   8:00 触发后靠进程内短间隔重试（默认 3s × 20）磨过开闸瞬间的网络误差与分批放券。
 *   ⚠️ 账号属新疆/西藏的话请自己把 cron 改成 10:00（脚本不探省份时区）。
 *   ⚠️ 前端 bundle 里 seckillTime 兜底 [8,12,18] 曾被误读成「一天三场」—— 那是错的，已作废。
 *
 * 状态机（rdStatus，实测自前端 bundle 的 drawPrize 模块）
 *   0 bargain 砍价 / 1 start 可以开抢 / 2 noChance 无抽奖次数 / 3 grant 发放中 /
 *   4 goUse 已中奖待使用 / 5 used 已使用 / 6 noWeek 非活动日 /
 *   7 countDown 未到开抢时间 / 10 locked 锁定
 *   只有 1(start) 确定可以开抢；3/4/5 也会探一次 drawPrize —— 「周三 8:00 重置后 rdStatus 会不会回到 1」
 *   尚未实测（本周三已在 10:12 用掉），而 160003 是服务端对本周的权威回答、重复探测零副作用。
 *
 * 已实测（2026-11-25，来源见 .trellis/tasks/11-25-cmcc-wed-charge-day/research/wedcz-contract.md）
 *   换票三步: GET /qwhdsso/login → POST /qwhdsso/appTokenLogin → GET <活动页>&token=<sid>
 *             → Set-Cookie: HLWHD_SESSION_TOKEN=<32位>（Max-Age=1800，注意不是 qwhd 的 QWHD_SESSION_TOKEN）
 *   drawPrize 重复参与: {"code":"160003","msg":"已参与过秒杀活动"}
 *   进页面约 7 秒就自动发券 → 说明 drawPrize 不需要先打卡（打卡只加抽奖次数，不是门槛）
 */
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');

const LOG_PREFIX = '[czrhd]';
const TASK_TITLE = '中国移动周三充值日抢券';

const BASE = 'https://wx.10086.cn';
const API_PREFIX = `${BASE}/hlwyxhdhub/api/wedrecharge`;
const ACT_PATH = '/hlwyxhdhub/act-wedrecharge/1024101716';
const DEFAULT_PAGE_ID = '1849008675699650560';
const DEFAULT_CHANNEL_ID = 'P00000139873';
const DEFAULT_RED_CODE = 'rec_NofeedHotZoneApp_P00000139873';
const SESSION_COOKIE = 'HLWHD_SESSION_TOKEN';

// App 内 H5 的 UA；服务端不做强校验，保持一致便于排障
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 '
  + '(KHTML, like Gecko) Mobile/15E148/wkwebview leadeon/12.5.7/CMCCIT';

const DEFAULT_TIMEOUT_MS = 15000;

// ---- App 网关「现签会话」（client.app.coc.10086.cn / autoLogin）------------------
// 与 zgyd/qwhd.js 完全同一套：autoLogin 不校验 cookie，只要请求体里的 cellNum（App 内 RSA 加密的
// 手机号）与签名正确，就换发一张全新会话。配一次 autoLogin 明文模板（account.mint）即可永久免人工。
// 为什么必须要有它：静态 blob 里的 token（JSESSIONID 串）**撑不了多久**——
// 实测 2026-11-25 抓的那份只换了几次票就报「APP登录状态已过期」，之后再也换不出来。
const MINT_URL = 'https://client.app.coc.10086.cn/biz-orange/LN/uamonekeylogin/autoLogin';
const MINT_PATH = '/biz-orange/LN/uamonekeylogin/autoLogin';
const MINT_KEY_REQ = Buffer.from('tVkdaRWRY0ZkV1Vr', 'utf8');
const MINT_KEY_RESP = Buffer.from('RYV0hCV1lV25KYVJ', 'utf8');
const MINT_IV = Buffer.from('VjFSQ1ZtVkQxRTlQ', 'utf8');
const MINT_TOK_KEY = Buffer.from('bAIgvwAuA4tbDr9d', 'utf8');
const MINT_TOK_IV = Buffer.from('9791027341711819', 'utf8');
const MINT_UA = 'ChinaMobile/12.5.7 (iPhone; iOS 27.0.1; Scale/3.00)';

// 风控纪律（与 qwhd 一致）：autoLogin 等于一次「App 一键登录」，调多会触发人脸/封 App
const MINT_MIN_INTERVAL_SEC = 600; // 两次现签至少隔 10 分钟
const MINT_MAX_PER_DAY = 3; // 每天最多 3 次 —— 正好对应 8/12/18 三场
// 注意：213245 **不在**这里 —— 它不是风控。用户在 App 内重新登录后通道立刻恢复，
// 若静默 2 小时，czrhd（一周一场）等于整场报废。2026-12-16 修正，与 qwhd 对齐。
const MINT_RISK_SILENCE_SEC = { 233031: 600, 214100: 7200, 214103: 86400 };

// 下面两个码**不是**风控、也**不是**模板过期（zgyd/sanri.js 2026-11-25/26 实测）：
//   213245 = 一键登录旧通道临时不可用（在 App 内正常做一次账号登录后即恢复；重抓模板没用）
//   110001 = 运营商网络/设备绑定（容器出口做不到）
// 它们属**外部依赖问题**：不判账号失败、不进 invalid、不改退出码；
// 文案里不得出现「已失效 / 重新登录 / 过期」，否则会灌进失效提醒 Bot，诱导用户重抓一个不可能成功的模板。
const MINT_CLOSED_CODES = new Set(['213245']);
const MINT_NETWORK_CODES = new Set(['110001']);
const MINT_EXTERNAL_HINT = {
  213245: '一键登录通道临时不可用（非模板问题，重抓模板无用）',
  110001: '运营商网络/设备绑定拒绝（容器出口做不到，需手机蜂窝网络）',
};
const MINT_EXTERNAL_HOWTO = '下一步: 在手机「中国移动」App 里正常打开一次并完成账号登录，'
  + '通道恢复后下一轮会自动抢（模板无需重抓）';

// 瞬时故障（网关 5xx / 空响应 / 解不开响应体）：既不是凭证问题也不是模板问题，重试即可恢复。
// 2026-12-01 qwhd 实测同类：08:30 现签拿到 HTTP 502 → 旧代码归 credential → 推「blob 已失效」灌进失效 Bot，
// 而 09:04 同一模板立刻签到成功。czrhd 在 2026-12-16 复现了同一个病。
const MINT_TRANSIENT_RETRY_SEC = [3, 8]; // 失败后重试间隔：共 3 次尝试
// ⚠️ 这里与 qwhd **不同**：qwhd 每天跑两次、晚上能自愈，所以瞬时故障归 external（普通 Bot、退出码 0）；
// czrhd 是**一周一场**，一次 502 静默就等于丢掉整周机会 —— 所以必须进告警 Bot 且退出码 1。
// 但文案只允许命中 `发生异常`，不得出现 `已失效/失效/重新登录/过期`（否则用户会以为模板坏了）。
const MINT_TRANSIENT_HOWTO = '下一步: 无需操作，通信网关瞬时故障，重跑一次即可（模板无需重抓）';
const MINT_THROTTLE_HOWTO = '下一步: 无需操作，本轮按限频跳过，下一轮会自动重试（模板无需重抓）';

// 换票阶段失败分类（2026-12-16 08:00 二次实测）：
//   现签成功（ticketID=POD9）后，回调 GET <actUrl>&token=<sid> 返回 HTTP 302 且未下发
//   HLWHD_SESSION_TOKEN → 旧版一律抛 credential → 通知写「换票凭证已失效，模板可能已过期」，
//   诱导用户去重抓一个明明有效的模板。
// 判据：appTokenLogin 已 SUCCESS 就证明凭证被服务端**接受**；之后回调缺 cookie 只能是
//   回调/网关/sid 侧瞬时问题。只有「未现签 + 服务端明确拒绝」才是真 credential。
const EXCHANGE_TRANSIENT_RETRY_SEC = [2, 5]; // 共 3 次尝试（总等 7s；8:00 窗口有限，不照抄现签的 [3,8]）
const EXCHANGE_TRANSIENT_HOWTO = '下一步: 无需重抓模板（凭证已被服务端接受，或本次现签已成功），'
  + '重跑一次即可；若反复出现请按面板日志里的 HTTP 状态码 / Location 路径排查';
const EXCHANGE_REJECTED_HOWTO = '下一步: 本次现签已成功（模板有效），换票被服务端明确拒绝，'
  + '请核对账号 yx/provinceCode 等配置是否与模板匹配；勿急着重抓模板';

// 抽奖模块的 rdStatus 语义（照抄前端 bundle，改文案前先核对）
const RD_STATUS = {
  0: 'bargain 砍价中',
  1: 'start 可以开抢',
  2: 'noChance 无抽奖次数',
  3: 'grant 奖励发放中',
  4: 'goUse 已中奖待使用',
  5: 'used 已使用',
  6: 'noWeek 非活动日',
  7: 'countDown 未到开抢时间',
  10: 'locked 锁定',
};

// 业务码
const CODE_OK = '0';
const CODE_ALREADY_JOINED = '160003'; // 已参与过秒杀活动

// 网关限流 / 瞬时故障（**不是失败**，是整点抢券的常态）
// 2026-12-02 08:00 实测：cron 准点触发，`queryDrawPrizeInfo` 直接回
//   {"code":"GWT_LIMITED","msg":"[FL]当前活动太火爆了，请稍后重试吧~"}
// 这时请求**根本没到业务层**（拿不到 rdStatus），但属可重试，绝不能在第一次就放弃。
const CODE_TRANSIENT = new Set(['GWT_LIMITED', 'GWT_BUSY', 'GWT_TIMEOUT', 'GWT_SYSTEM_BUSY']);
function isTransientCode(code) {
  const c = String(code || '').trim().toUpperCase();
  if (!c) return false;
  return CODE_TRANSIENT.has(c) || c.startsWith('GWT_');  // GWT_* = 网关层，未进业务
}

// 需要脱敏的键（日志与通知都要过一遍）
const SECRET_KEYS = ['jwtToken', 'token', 'cookie', 'authorization', SESSION_COOKIE.toLowerCase()];
// 凭证类文案关键词：下游 Node-RED 按这些词分流「需要人工重抓」
// 凭证/告警类关键词：与 Node-RED 侧「双 TG Bot 分流」的关键词表**逐字一致**（表在 Node-RED，不在本仓库）。
// 一定要同步：本文件用它做两件事 —— ① 服务端外部文本进通知前的收口 ② --selfcheck 断言分流结果。
// 2026-12-02 踩过：这里曾是精简版（缺 `发生异常`），导致自检把「失败没进告警」当成正常放过。
const ALERT_KEYWORDS = '已失效,无效用户,失效,cookie失效,ck失效,登录失效,账号失效,账号过期,重新登录,发生异常,invalid,expired';
const NOTICE_PLACEHOLDER = '⚠️ 已省略一段疑似凭证类文本（原文见面板日志）';

class CzrhdError extends Error {
  constructor(type, message, extra = {}) {
    super(message);
    this.name = 'CzrhdError';
    this.type = type; // credential | network | schema_changed | business
    Object.assign(this, extra);
  }
}

/* ------------------------------------------------------------------ */
/* 日志 & 脱敏                                                          */
/* ------------------------------------------------------------------ */

function maskSecret(secret) {
  const s = String(secret ?? '');
  if (s.length <= 20) return '***';
  return `${s.slice(0, 12)}***${s.slice(-4)}`;
}

function redact(text) {
  let out = String(text ?? '');
  for (const key of SECRET_KEYS) {
    out = out.replace(new RegExp(`("?${key}"?\\s*[:=]\\s*"?)([^",;\\s}]{8,})`, 'gi'),
      (_m, head, val) => `${head}${maskSecret(val)}`);
  }
  return out;
}

function log(msg) { console.log(`${LOG_PREFIX} ${redact(msg)}`); }
function logErr(msg) { console.error(`${LOG_PREFIX} ${redact(msg)}`); }
function logWarn(msg) { console.warn(`${LOG_PREFIX} ${redact(msg)}`); }

function matchesAlertRouting(text) {
  const lower = String(text ?? '').toLowerCase();
  const compact = lower.replace(/\s+/g, '');
  return ALERT_KEYWORDS.split(',').map((k) => k.trim()).filter(Boolean)
    .some((k) => lower.includes(k) || compact.includes(k.replace(/\s+/g, '')));
}

// 外部文本（服务端 msg 等）进通知前逐处收口；自有凭证文案不要过这个函数
function noticeSafe(text) {
  const t = redact(String(text ?? ''));
  return matchesAlertRouting(t) ? NOTICE_PLACEHOLDER : t;
}

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function str(value, fallback = '') {
  return typeof value === 'string' && value ? value : fallback;
}

function num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

// 服务端按北京时间判场次；固定 +8 偏移自行换算，避开容器时区
function nowShanghai(date = new Date()) {
  return new Date(date.getTime() + 8 * 3600 * 1000);
}

function hhmmShanghai(date = new Date()) {
  const t = nowShanghai(date);
  return `${String(t.getUTCHours()).padStart(2, '0')}:${String(t.getUTCMinutes()).padStart(2, '0')}`;
}

/* ------------------------------------------------------------------ */
/* 配置                                                                */
/* ------------------------------------------------------------------ */

const ACCOUNT_REQUIRED = ['provinceCode', 'cityCode', 'userCheckId', 'carrierOperator', 'yx'];

const MSG_MISSING = [
  '❌ 未配置环境变量 CZRHD_ACCOUNTS',
  '请按下面步骤取一份账号配置填进面板:',
  '  1. 打开「中国移动」App → 进入「周三充值日」活动页',
  `  2. 抓包工具里找 POST ${BASE}/qwhdsso/appTokenLogin?sid=…`,
  '  3. 复制该请求体（整个 JSON），再补一个字段 "yx"（取同一次请求 cookie 里的 yx=…）',
  '  4. （推荐）把 qwhd 里已配好的 mint 模板对象也整块拷进来，以后就不用手工重抓',
  '  5. 面板里新建环境变量 CZRHD_ACCOUNTS，多个账号用 & 或换行分隔',
].join('\n');

function splitAccounts(raw) {
  return String(raw || '').split(/[\n&]/).map((s) => s.trim()).filter(Boolean);
}

function parseAccounts(raw) {
  const accounts = [];
  const seen = new Set();
  const problems = [];

  splitAccounts(raw).forEach((text, index) => {
    let obj;
    try {
      obj = JSON.parse(text);
    } catch (e) {
      problems.push(`CZRHD_ACCOUNTS[${index}] 不是合法 JSON: ${e.message}`);
      return;
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      problems.push(`CZRHD_ACCOUNTS[${index}] 必须是一个 JSON 对象`);
      return;
    }
    const missing = ACCOUNT_REQUIRED.filter((k) => !str(obj[k]));
    if (missing.length) {
      problems.push(`CZRHD_ACCOUNTS[${index}] 缺少字段: ${missing.join(', ')}`);
      return;
    }
    const mint = obj.mint && typeof obj.mint === 'object' ? obj.mint : null;
    const hasMint = Boolean(mint && str(mint.xk) && mint.reqBody && str(mint.reqBody.cellNum));
    if (!str(obj.token) && !hasMint) {
      problems.push(`CZRHD_ACCOUNTS[${index}] 既没有 token，也没有可用的 mint 模板（需含 xk 与 reqBody.cellNum）`);
      return;
    }
    const key = `${obj.yx}|${obj.userCheckId}`;
    if (seen.has(key)) return; // 保序去重
    seen.add(key);
    accounts.push({
      yx: str(obj.yx),
      mint,
      jwtToken: str(obj.jwtToken),
      ssoToken: str(obj.token),
      provinceCode: str(obj.provinceCode),
      cityCode: str(obj.cityCode),
      userCheckId: str(obj.userCheckId),
      carrierOperator: str(obj.carrierOperator),
      appVersionCode: str(obj.appVersionCode, '12.5.7'),
      took: obj.took,
    });
  });

  return { accounts, problems };
}

function readConfig() {
  const env = process.env;
  const write = str(env.CZRHD_WRITE, '1') !== '0';
  const stateDir = fs.existsSync('/ql/data/config') ? '/ql/data/config' : __dirname;
  return {
    accountsRaw: str(env.CZRHD_ACCOUNTS),
    write,
    push: str(env.CZRHD_PUSH, '1') !== '0',
    timeoutMs: Math.max(3000, num(env.CZRHD_TIMEOUT_MS, DEFAULT_TIMEOUT_MS)),
    stateFile: str(env.CZRHD_STATE_FILE, path.join(stateDir, '.czrhd-state.json')),
    retry: Math.max(0, num(env.CZRHD_RETRY, 20)),
    retryMs: Math.max(1000, num(env.CZRHD_RETRY_MS, 3000)),
    force: str(env.CZRHD_FORCE, '0') === '1',
    pageId: str(env.CZRHD_PAGE_ID, DEFAULT_PAGE_ID),
    channelId: str(env.CZRHD_CHANNEL_ID, DEFAULT_CHANNEL_ID),
    redCode: str(env.CZRHD_RED_CODE, DEFAULT_RED_CODE),
  };
}

function activityUrl(account, cfg) {
  const q = [
    `lc_traceid=${encodeURIComponent(`czrhd${Date.now().toString(36)}`)}`,
    `pageId=${encodeURIComponent(cfg.pageId)}`,
    `channelId=${encodeURIComponent(cfg.channelId)}`,
    `yx=${encodeURIComponent(account.yx)}`,
    `redCode=${encodeURIComponent(cfg.redCode)}`,
  ].join('&');
  return `${BASE}${ACT_PATH}?${q}`;
}

/* ------------------------------------------------------------------ */
/* 状态文件（当天已抽中的记录，避免重复换票撞接口）                        */
/* ------------------------------------------------------------------ */

function loadState(file) {
  try {
    const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
    return obj && typeof obj === 'object' ? obj : {};
  } catch {
    return {};
  }
}

function saveState(file, state) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  } catch (e) {
    logWarn(`⚠️ 状态文件写入失败(${e.message})，本次结果不落盘，不影响主流程`);
  }
}

/* ------------------------------------------------------------------ */
/* HTTP 层                                                             */
/* ------------------------------------------------------------------ */

function baseHeaders(extra = {}) {
  return {
    'user-agent': UA,
    'content-type': 'application/json;charset=UTF-8',
    origin: BASE,
    ...extra,
  };
}

async function httpFetch(url, options = {}) {
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    const res = await fetch(url, { ...options, signal: controller.signal, redirect: 'manual' });
    const text = await res.text();
    return { status: res.status, headers: res.headers, text };
  } catch (e) {
    throw new CzrhdError('network', `请求失败: ${e.name === 'AbortError' ? `超时 ${timeoutMs}ms` : e.message}`);
  } finally {
    clearTimeout(timer);
  }
}

function getSetCookies(headers) {
  if (typeof headers.getSetCookie === 'function') return headers.getSetCookie();
  const raw = headers.get('set-cookie');
  return raw ? [raw] : [];
}

function findCookie(headers, name) {
  for (const line of getSetCookies(headers)) {
    const m = new RegExp(`${name}=([^;,\\s]+)`).exec(line);
    if (m) return m[1];
  }
  return null;
}

function parseJson(text, where) {
  try {
    return JSON.parse(text);
  } catch {
    throw new CzrhdError('schema_changed', `${where} 返回不是 JSON（长度 ${text.length}）`);
  }
}

/* ------------------------------------------------------------------ */
/* App 网关现签会话（autoLogin）—— 免人工的关键                          */
/* ------------------------------------------------------------------ */

const md5hex = (text) => crypto.createHash('md5').update(text, 'utf8').digest('hex');

function aesEncryptB64(key, iv, text) {
  const c = crypto.createCipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([c.update(text, 'utf8'), c.final()]).toString('base64');
}

function aesDecryptB64(key, iv, b64) {
  const d = crypto.createDecipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([d.update(Buffer.from(b64, 'base64')), d.final()]).toString('utf8');
}

// client.app.coc.10086.cn 要求 legacy renegotiation；Node 的 fetch(undici) 无法配置，
// 会报 ERR_SSL_UNSAFE_LEGACY_RENEGOTIATION_DISABLED。这里用 node:https 显式放开该开关。
function httpsPostJson(urlStr, { headers = {}, body = '', timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request(urlStr, {
      method: 'POST',
      secureOptions: crypto.constants.SSL_OP_LEGACY_SERVER_CONNECT,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        setCookies: res.headers['set-cookie'] || [],
        text: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`超时 ${timeoutMs}ms`)));
    req.on('error', (e) => reject(new CzrhdError('network', `请求失败: ${e.code || e.message}`)));
    req.end(body);
  });
}

// 把服务端 Set-Cookie 收敛成 appTokenLogin 需要的 token 串。
// 实测：必须是**完整**形态（含 Comment=SessionServer-unity / Path / HTTPOnly / Secure），
// 只留 JSESSIONID+UID+ticketID 会被判「APP登录状态已过期」。
function buildAppToken(setCookieValue) {
  const parts = String(setCookieValue || '').split(';').map((x) => x.trim()).filter(Boolean);
  const keep = parts.filter((x) => /^(JSESSIONID|UID|ticketID)=/.test(x));
  if (!keep.some((x) => x.startsWith('JSESSIONID='))) return null;
  return `${keep.join('; ')}; Comment=SessionServer-unity; Path=/;HTTPOnly; ${''}Secure`
    .replace('; ; ', '; ').replace('  ', ' ');
}

function mintState(state, yx) {
  if (!state.mint) state.mint = {};
  if (!state.mint[yx]) state.mint[yx] = { lastTs: 0, count: 0, blockedUntil: 0, blockedCode: '' };
  return state.mint[yx];
}

// 静默闸门（纯函数，便于自检）：blocked=true 表示仍在真静默期内；
// cleared=true 表示清掉了一条「该码已不再静默」的历史记录（旧版曾把 213245 也写进来）。
function mintBlockGate(ms, now) {
  if (!(ms.blockedUntil > now)) return { blocked: false, cleared: false };
  if (MINT_RISK_SILENCE_SEC[ms.blockedCode]) return { blocked: true, cleared: false };
  const clearedCode = ms.blockedCode;
  ms.blockedUntil = 0;
  ms.blockedCode = '';
  return { blocked: false, cleared: true, clearedCode };
}

// 现签一张 App 网关会话，返回 appTokenLogin 需要的 token 串
//
// 分类判据是「服务端有没有给出明确的拒绝码」，而不是「有没有拿到 cookie」：
//   有 retCode 且 213245     → mint_closed    （外部依赖，普通 Bot，退出码 0）
//   有 retCode 且 110001     → mint_network   （同上）
//   有 retCode 且命中静默表  → credential     （真风控，用户需等待/重登）
//   有 retCode 但未知        → credential     （兜底：真模板过期必须还能进失效 Bot）
//   无 retCode 且无 cookie   → 瞬时故障，就地重试 3 次，耗尽 → mint_transient（告警 Bot，退出码 1）
async function mintAppSession(account, cfg, state) {
  const tpl = account.mint;
  if (!tpl || !tpl.xk) {
    throw new CzrhdError('config_missing', '缺少 autoLogin 模板（account.mint）');
  }
  const ms = mintState(state, account.yx);
  const now = Math.floor(Date.now() / 1000);
  const gate = mintBlockGate(ms, now);
  if (gate.blocked) {
    throw new CzrhdError('mint_throttle', `现签静默中（${ms.blockedCode}，剩余 ${Math.ceil((ms.blockedUntil - now) / 60)} 分钟）`);
  }
  if (gate.cleared) {
    log(`状态文件里有一条旧版写入的静默记录（code=${gate.clearedCode}），该码已不再静默，已自动清除`);
  }
  if (now - ms.lastTs < MINT_MIN_INTERVAL_SEC) {
    throw new CzrhdError('mint_throttle', `距上次现签不足 ${MINT_MIN_INTERVAL_SEC / 60} 分钟，本轮跳过`);
  }
  if (ms.count >= MINT_MAX_PER_DAY) {
    throw new CzrhdError('mint_throttle', `今日现签已达上限 ${MINT_MAX_PER_DAY} 次，本轮跳过`);
  }

  const prevLastTs = ms.lastTs;
  const prevCount = ms.count;
  ms.count += 1; // 整轮只计一次（重试不额外消耗当天配额）
  let lastFail = '';
  let token = null;

  for (let attempt = 0; attempt <= MINT_TRANSIENT_RETRY_SEC.length; attempt += 1) {
    if (attempt > 0) {
      const waitSec = MINT_TRANSIENT_RETRY_SEC[attempt - 1];
      logWarn(`⚠️ 现签瞬时故障（${lastFail}），${waitSec}s 后重试（第 ${attempt + 1}/${MINT_TRANSIENT_RETRY_SEC.length + 1} 次）`);
      await sleep(waitSec * 1000);
    }

    const ts = String(Date.now());
    const nonce = String(Math.floor(10000000 + Math.random() * 90000000));
    const plain = JSON.stringify(tpl);
    const body = aesEncryptB64(MINT_KEY_REQ, MINT_IV, plain);
    const xToken = aesEncryptB64(MINT_TOK_KEY, MINT_TOK_IV, `${tpl.xk}_${MINT_PATH}_${ts}_${nonce}`);
    const xs = md5hex(`${MINT_URL}_${plain}_Leadeon/SecurityOrganization`);
    const jsid = crypto.randomUUID();
    const xSign = md5hex(`${xToken}_${ts}_${nonce}_${jsid}`);

    const res = await httpsPostJson(MINT_URL, {
      timeoutMs: cfg.timeoutMs,
      headers: {
        'content-type': 'application/Json',
        'x-qen': '14',
        xs,
        'x-sign': xSign,
        'x-nonce': nonce,
        'x-time': ts,
        'x-token': xToken,
        'user-agent': MINT_UA,
        'content-length': Buffer.byteLength(body),
        cookie: `JSESSIONID=${jsid}; UID=mhrz${crypto.randomBytes(16).toString('hex')}; Comment=SessionServer-unity`,
      },
      body,
    });

    let retCode = '';
    let retDesc = '';
    try {
      const j = JSON.parse(aesDecryptB64(MINT_KEY_RESP, MINT_IV, res.text.replace(/[^A-Za-z0-9+/=]/g, '')));
      retCode = String(j.retCode || '');
      retDesc = String(j.retDesc || '');
    } catch { /* 解不开就只靠 Set-Cookie 判断 */ }

    if (retCode && retCode !== '000000') {
      // 明确的服务端拒绝码：分类是确定的，不重试
      const silence = MINT_RISK_SILENCE_SEC[retCode];
      if (silence) {
        ms.blockedUntil = now + silence;
        ms.blockedCode = retCode;
      }
      if (MINT_CLOSED_CODES.has(retCode)) {
        throw new CzrhdError('mint_closed', `${MINT_EXTERNAL_HINT[retCode]}（retCode=${retCode}）`);
      }
      if (MINT_NETWORK_CODES.has(retCode)) {
        throw new CzrhdError('mint_network', `${MINT_EXTERNAL_HINT[retCode]}（retCode=${retCode}）`);
      }
      throw new CzrhdError('credential', `现签失败 retCode=${retCode}(${retDesc})`);
    }

    const setCookie = (res.setCookies || []).find((x) => /JSESSIONID=/.test(x)) || '';
    token = buildAppToken(setCookie);
    if (token) {
      ms.lastTs = now; // 只在成功时写：否则 10 分钟最小间隔会锁死重试
      const ticket = (/(?:^|;\s*)ticketID=([^;]+)/.exec(setCookie) || [])[1] || '?';
      log(`✅ 现签网关会话成功（ticketID=${ticket}，今日第 ${ms.count} 次）`);
      return token;
    }

    // 没有可用会话又没给明确拒绝码 —— 只可能是网关/网络抖动，重试
    lastFail = `HTTP ${res.status}${retCode ? `, retCode=${retCode}` : ''}`;
  }

  // 全部尝试都没成功：回滚限频计数（这不是账号问题，不该耗尽当天次数）
  ms.count = prevCount;
  ms.lastTs = prevLastTs;
  throw new CzrhdError('mint_transient', `通信网关暂时不可用（${lastFail}）`);
}

/* ------------------------------------------------------------------ */
/* 换票（与 qwhd 同构，只是 cookie 名不同）                              */
/* ------------------------------------------------------------------ */

// Location 头只留 pathname（query 里可能带 sid/token），并过 redact；只进面板日志，不进通知
function locationPath(loc) {
  const raw = String(loc || '').trim();
  if (!raw) return '';
  let p = raw;
  try {
    p = new URL(raw, BASE).pathname;
  } catch {
    p = raw.replace(/[?#].*$/, '');
  }
  return redact(p).slice(0, 120);
}

// 换票失败分类（纯函数，便于自检）。输入：
//   { minted, stage: 'login'|'appTokenLogin'|'callback', status?, code?, detail? }
// 返回 { type, message, howto?, code? }。
// ⚠️ message 不拼服务端 msg（可能含 invalid/过期 等分流词），服务端原文只进面板日志。
function classifyExchangeFailure(f) {
  const minted = Boolean(f.minted);
  const http = f.status === undefined || f.status === null ? '' : `HTTP ${f.status}`;
  // ① appTokenLogin 给出明确拒绝码
  if (f.stage === 'appTokenLogin' && f.code) {
    if (minted) {
      return {
        type: 'exchange_rejected',
        message: `appTokenLogin 明确拒绝（code=${f.code}）；本次现签已成功，模板有效`,
        howto: EXCHANGE_REJECTED_HOWTO,
        code: f.code,
      };
    }
    return { type: 'credential', message: `换票被拒(${f.detail || '未知原因'})`, code: f.code };
  }
  // ② 回调阶段：appTokenLogin 已 SUCCESS = 凭证被服务端接受，缺 cookie 不可能是模板过期
  if (f.stage === 'callback') {
    return {
      type: 'exchange_transient',
      message: `换票回调没有下发 ${SESSION_COOKIE}（${http || '无状态码'}）`,
      howto: EXCHANGE_TRANSIENT_HOWTO,
    };
  }
  // ③ 登录页取 sid
  if (f.stage === 'login') {
    if (f.status === 200) {
      if (minted) {
        return {
          type: 'exchange_transient',
          message: '/qwhdsso/login 页面未含 sid（HTTP 200）；本次现签已成功，非模板问题',
          howto: EXCHANGE_TRANSIENT_HOWTO,
        };
      }
      return { type: 'credential', message: '/qwhdsso/login 没拿到 sid（HTTP 200）' };
    }
    return {
      type: 'exchange_transient',
      message: `/qwhdsso/login 响应异常（${http || f.detail || '无状态码'}）`,
      howto: EXCHANGE_TRANSIENT_HOWTO,
    };
  }
  // ④ 其余（appTokenLogin 非 JSON / 网络失败等，无明确拒绝码）→ 瞬时
  return {
    type: 'exchange_transient',
    message: `${f.stage || '换票'} ${f.detail || http || '异常'}`,
    howto: EXCHANGE_TRANSIENT_HOWTO,
  };
}

async function exchangeSessionOnce(account, cfg, appTokenOverride, minted) {
  const actUrl = activityUrl(account, cfg);
  const loginUrl = `${BASE}/qwhdsso/login?dlwmh=true&actUrl=${encodeURIComponent(actUrl)}`;
  const fail = (f) => {
    const c = classifyExchangeFailure({ ...f, minted });
    throw new CzrhdError(c.type, c.message, { stage: f.stage, minted, code: c.code, howto: c.howto });
  };

  // 1. 登录页里取 sid
  let page;
  try {
    page = await httpFetch(loginUrl, {
      method: 'GET',
      timeoutMs: cfg.timeoutMs,
      headers: baseHeaders({ cookie: `qwhd_center_router=ly; yx=${account.yx}` }),
    });
  } catch (e) {
    return fail({ stage: 'login', detail: e.message });
  }
  const sidMatch = page.status === 200 ? /QWHDSSOD[0-9A-Za-z]+/.exec(page.text) : null;
  if (page.status !== 200 || !sidMatch) {
    return fail({ stage: 'login', status: page.status });
  }
  const sid = sidMatch[0];

  // 2. 重放 blob/现签 token 换票
  const body = {
    token: appTokenOverride || account.ssoToken,
    provinceCode: account.provinceCode,
    cityCode: account.cityCode,
    userCheckId: account.userCheckId,
    carrierOperator: account.carrierOperator,
    appVersionCode: account.appVersionCode,
  };
  if (account.jwtToken) body.jwtToken = account.jwtToken;
  if (account.took !== undefined && account.took !== null) body.took = account.took;

  let login;
  try {
    login = await httpFetch(`${BASE}/qwhdsso/appTokenLogin?sid=${encodeURIComponent(sid)}`, {
      method: 'POST',
      timeoutMs: cfg.timeoutMs,
      headers: baseHeaders({ referer: loginUrl, cookie: `qwhd_center_router=ly; yx=${account.yx}` }),
      body: JSON.stringify(body),
    });
  } catch (e) {
    return fail({ stage: 'appTokenLogin', detail: e.message });
  }
  let loginJson;
  try {
    loginJson = JSON.parse(login.text);
  } catch {
    return fail({
      stage: 'appTokenLogin',
      status: login.status,
      detail: `响应非 JSON（HTTP ${login.status}，长度 ${String(login.text || '').length}）`,
    });
  }
  const loginCode = loginJson && loginJson.code !== undefined && loginJson.code !== null
    ? String(loginJson.code) : '';
  if (loginCode !== 'SUCCESS') {
    if (loginCode) {
      // 服务端原文只进面板日志；通知里用自有文案
      logWarn(`⚠️ appTokenLogin 被拒 yx=${account.yx} code=${loginCode} msg=${str(loginJson.msg, '无')}`);
      return fail({ stage: 'appTokenLogin', code: loginCode, detail: str(loginJson.msg, '未知原因') });
    }
    return fail({ stage: 'appTokenLogin', status: login.status, detail: `响应缺少 code（HTTP ${login.status}）` });
  }

  // 3. 回跳页面拿 session cookie
  let back;
  try {
    back = await httpFetch(`${actUrl}&token=${encodeURIComponent(sid)}`, {
      method: 'GET',
      timeoutMs: cfg.timeoutMs,
      headers: baseHeaders({ cookie: `qwhd_center_router=ly; yx=${account.yx}` }),
    });
  } catch (e) {
    return fail({ stage: 'callback', detail: e.message });
  }
  const sessionToken = findCookie(back.headers, SESSION_COOKIE);
  if (!sessionToken) {
    const locRaw = String(back.headers.get('location') || '');
    logWarn(`⚠️ 换票回调未下发 ${SESSION_COOKIE}（HTTP ${back.status}${locRaw ? `, Location=${locationPath(locRaw)}` : ''}）`);
    return fail({ stage: 'callback', status: back.status });
  }
  log(`✅ 换票成功 yx=${account.yx} token=${maskSecret(sessionToken)}`);
  return { sessionToken, actUrl };
}

async function mintSessionToken(account, cfg, appTokenOverride, opts = {}) {
  const minted = Boolean(opts.minted);
  const maxAttempt = EXCHANGE_TRANSIENT_RETRY_SEC.length;
  let lastErr = null;
  for (let attempt = 0; attempt <= maxAttempt; attempt += 1) {
    if (attempt > 0) {
      const waitSec = EXCHANGE_TRANSIENT_RETRY_SEC[attempt - 1];
      logWarn(`⚠️ 换票瞬时故障（${lastErr.message}），${waitSec}s 后重试（第 ${attempt + 1}/${maxAttempt + 1} 次）`);
      await sleep(waitSec * 1000);
    }
    try {
      // 每次重试都重新走完整三步（重新取 sid），不在旧 sid 上重放
      return await exchangeSessionOnce(account, cfg, appTokenOverride, minted);
    } catch (e) {
      if (!(e instanceof CzrhdError) || e.type !== 'exchange_transient') throw e;
      lastErr = e;
    }
  }
  throw new CzrhdError('exchange_transient', `${lastErr.message}（已重试 ${maxAttempt} 次）`, {
    stage: lastErr.stage,
    minted,
    howto: lastErr.howto || EXCHANGE_TRANSIENT_HOWTO,
  });
}

/* ------------------------------------------------------------------ */
/* 业务请求                                                            */
/* ------------------------------------------------------------------ */

async function apiPost(account, cfg, ctx, apiPath, bodyObj = {}) {
  const res = await httpFetch(`${API_PREFIX}/${apiPath}`, {
    method: 'POST',
    timeoutMs: cfg.timeoutMs,
    headers: baseHeaders({
      'login-check': '1',
      referer: ctx.actUrl,
      cookie: `qwhd_center_router=ly; ${SESSION_COOKIE}=${ctx.sessionToken}; yx=${account.yx}`,
    }),
    body: JSON.stringify(bodyObj),
  });
  const json = parseJson(res.text, apiPath);
  // 失败回 HTTP 200、错误只在 body：判活只看业务码
  if (json.code === 'GOTO_LOGIN' || json.status === 'GOTO_LOGIN') {
    throw new CzrhdError('credential', `${apiPath} 需要重新登录`, { httpStatus: res.status });
  }
  return json;
}

/* ------------------------------------------------------------------ */
/* 抽奖                                                                */
/* ------------------------------------------------------------------ */

function describePrize(prize) {
  if (!prize || typeof prize !== 'object') return null;
  const name = str(prize.name, '未知奖品');
  const short = str(prize.shortName);
  const threshold = str(prize.subTitle);
  const expire = str(prize.countdown) || (prize.expire ? `${prize.expire}天` : '');
  const title = short && !name.includes(short) ? `${name}（${short}）` : name;
  const bits = [title];
  if (threshold) bits.push(threshold);
  if (expire) bits.push(`有效期 ${expire}`);
  return bits.join('｜');
}

// 从各种响应形状里挖出奖品（drawPrize / queryDrawPrizeInfo 的 data 结构不统一）
function pickPrize(data) {
  if (!data || typeof data !== 'object') return null;
  if (data.getPrize && typeof data.getPrize === 'object') return data.getPrize;
  if (Array.isArray(data.actPrize) && data.actPrize.length) return data.actPrize[0];
  return null;
}

async function drawOnce(account, cfg, ctx, post = apiPost) {
  const before = await post(account, cfg, ctx, 'queryDrawPrizeInfo');
  if (before.code !== CODE_OK) {
    // 网关限流：请求没进业务层，rdStatus 未知 → 整段重试（8:00 撞门是常态）
    if (isTransientCode(before.code)) {
      return {
        kind: 'throttled',
        status: before.code,
        detail: `网关限流（code=${str(before.code)}），请求未进业务层`,
        retryable: true,
      };
    }
    return {
      kind: 'error',
      status: before.code,
      detail: `queryDrawPrizeInfo code=${str(before.code, '空')} ${noticeSafe(str(before.msg))}`,
    };
  }
  const rdStatus = num(before.data && before.data.rdStatus, -1);
  const label = RD_STATUS[rdStatus] || `未知状态 ${rdStatus}`;
  log(`抽奖状态 rdStatus=${rdStatus}（${label}）`);

  // 只有 1(start) 确定可以开抢；3/4/5(已中奖/发放中/已用) 也要探一次 ——
  // 「场次重置后 rdStatus 会不会回到 1」未实测（2026-11-25 只验证了 10:12 那场），
  // 而 160003「已参与过秒杀活动」是服务端对本场次的权威回答，重复探测零副作用（实测不消耗奖品）。
  const canDraw = rdStatus === 1;
  const maybeNewRound = rdStatus === 3 || rdStatus === 4 || rdStatus === 5;
  if (canDraw || maybeNewRound) {
    if (!cfg.write) {
      return { kind: 'readonly', status: rdStatus, detail: `只读模式：状态=${label}，未发 drawPrize` };
    }
    const res = await post(account, cfg, ctx, 'drawPrize', {});
    log(`drawPrize → code=${str(res.code, '空')} msg=${str(res.msg)}`);

    if (res.code === CODE_OK) {
      const prize = pickPrize(res.data);
      return { kind: 'won', status: rdStatus, prize, detail: describePrize(prize) || '抽奖成功（响应里没有奖品字段）' };
    }
    if (res.code === CODE_ALREADY_JOINED) {
      const prize = pickPrize(before.data);
      return {
        kind: 'already',
        status: rdStatus,
        detail: `本场次已参与（160003）${describePrize(prize) ? `，持有：${describePrize(prize)}` : ''}`,
      };
    }
    // 没到点之类：状态是 1/7 说明还在抢券窗口内，值得短间隔重试（分批放券/开闸误差）；
    // 网关限流同理（整点撞门，业务层根本没收到）
    const transient = isTransientCode(res.code);
    return {
      kind: transient ? 'throttled' : 'error',
      status: res.code,
      detail: transient
        ? `网关限流（code=${str(res.code)}），请求未进业务层`
        : `drawPrize code=${str(res.code, '空')} ${noticeSafe(str(res.msg))}`,
      retryable: transient || rdStatus === 1 || rdStatus === 7,
    };
  }

  if (rdStatus === 2) return { kind: 'nochance', status: rdStatus, detail: '无抽奖次数（打卡/浏览任务可加次数）' };
  if (rdStatus === 6) return { kind: 'closed', status: rdStatus, detail: '非活动日（noWeek）' };
  if (rdStatus === 0) return { kind: 'closed', status: rdStatus, detail: '砍价/bargain 状态，非抽奖阶段' };
  if (rdStatus === 10) return { kind: 'closed', status: rdStatus, detail: '抽奖被锁定（locked）' };

  return { kind: 'error', status: rdStatus, detail: `无法识别的 rdStatus=${rdStatus}（前端契约可能已变，先别当成失败重试）` };
}

async function collectUnusedPrizes(account, cfg, ctx) {
  try {
    const res = await apiPost(account, cfg, ctx, 'getPrizeList');
    if (res.code !== CODE_OK || !res.data || !Array.isArray(res.data.prizeList)) return [];
    return res.data.prizeList
      .filter((p) => p && ['UNUSED', 'TOSEND'].includes(str(p.sendStatus)) && num(p.expire, 1) !== 0)
      .map((p) => describePrize(p))
      .filter(Boolean);
  } catch (e) {
    logWarn(`⚠️ 拉取「我的奖品」失败（不影响抽奖结论）: ${e.message}`);
    return [];
  }
}

/* ------------------------------------------------------------------ */
/* 通知                                                                */
/* ------------------------------------------------------------------ */

function buildCandidates() {
  const fixed = [];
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
      const entries = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).slice(0, 50);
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
  if (process.env.CZRHD_PUSH === '0') {
    log('（CZRHD_PUSH=0，未发送通知）');
    return false;
  }
  const fn = loadSendNotify();
  if (fn) {
    try {
      await Promise.resolve(fn(title, content));
      return true;
    } catch (e) {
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

/* ------------------------------------------------------------------ */
/* 单账号流程                                                          */
/* ------------------------------------------------------------------ */

// 把「换票/现签阶段抛出的错误」分流到 reporter 的对应通道（纯函数，便于自检）。
// 返回 true 表示已处理（调用方直接 return reporter）；false 表示不认识，应往上抛。
//
// 判据是「重跑这一轮有没有可能成功」，不是「是不是外部依赖」：
//   重跑能好的 → 告警（值得让你点重跑）；重跑也不会好的 → 普通（点了也白点）。
function classifyAccountError(e, reporter, account) {
  if (!(e instanceof CzrhdError)) return false;

  // ① 本地限频 / 静默期 / 配额用尽：本轮没做，下轮再来 —— 正常跳过，不进任何告警通道
  if (e.type === 'throttled' || e.type === 'mint_throttle') {
    log(`ℹ️ ${e.message}`);
    reporter.kind = 'skipped';
    reporter.lines.push(`ℹ️ 本次跳过：${noticeSafe(e.message)}`);
    return true;
  }

  // ② 外部依赖（213245 一键登录通道 / 110001 运营商网络）：重跑一定同样失败 →
  //   不进告警 Bot、不改退出码（否则会训练用户忽略告警），但必须说清「本轮未抢到 + 下一步」
  if (e.type === 'mint_closed' || e.type === 'mint_network') {
    logWarn(`${reporter.tag} ⚠️ 本轮未抢到: ${e.message}`);
    reporter.external = true;
    reporter.kind = 'external';
    reporter.lines.push(`⚠️ 本轮未抢到：${noticeSafe(e.message)}`);
    reporter.lines.push(`   ${MINT_EXTERNAL_HOWTO}`);
    return true;
  }

  // ③ 瞬时故障（网关 5xx / 空响应 / 换票回调缺 cookie / 已现签后的换票拒绝）：
  //    **重跑有意义**，而 czrhd 一周只有一场 —— 必须进告警 Bot（`❌ 发生异常:`）+ 退出码 1，
  //    否则整周静默丢券。但文案不得含失效词族，否则用户会以为模板坏了。
  if (e.type === 'mint_transient' || e.type === 'exchange_transient' || e.type === 'exchange_rejected') {
    logErr(`${reporter.tag} ❌ 本轮未抢到: ${e.message}`);
    reporter.failed = true;
    reporter.kind = 'transient';
    reporter.lines.push(`❌ 本轮未抢到：${noticeSafe(e.message)}`);
    reporter.lines.push(`   ${e.howto || MINT_TRANSIENT_HOWTO}`);
    return true;
  }

  // ④ 真凭证失效：进失效提醒 Bot（`已失效` + `重新登录`）
  if (e.type === 'credential') {
    logErr(`${reporter.tag} ❌ 换票失败: ${e.message}`);
    reporter.invalid = true;
    // 凭证类失败必须覆盖「已失效」「重新登录」——下游 Node-RED 靠这两个词分流到人工
    const howto = account && account.mint && account.mint.xk
      ? 'autoLogin 模板可能已过期：请重新在头像页抓一次 autoLogin 请求体，更新 CZRHD_ACCOUNTS 里的 mint'
      : '请重新登录「中国移动」App 进周三充值日页，重新抓 appTokenLogin 后更新 CZRHD_ACCOUNTS，'
        + '或干脆补上 mint 模板（以后就不用再抓了）';
    reporter.lines.push(`❌ 换票凭证已失效，${howto}`);
    return true;
  }

  return false;
}

async function runAccount(account, index, cfg) {
  const tag = `账号${index + 1}(yx=${account.yx})`;
  log(`—— ${tag} 开始（${hhmmShanghai()}，${cfg.write ? '写入模式' : '只读模式'}）`);
  const reporter = { tag, yx: account.yx, kind: null, lines: [], prizes: [], invalid: false, failed: false, external: false };

  // 活动只在周三 8:00（新疆/西藏 10:00）开闸，非周三发写请求纯属白消耗：默认只查不发
  const today = nowShanghai().getUTCDay();
  const isWednesday = today === 3;
  const write = cfg.write && (isWednesday || cfg.force);
  if (cfg.write && !write) {
    log('ℹ️ 今天不是周三（且未设 CZRHD_FORCE=1），本次只查状态不抢券');
  }

  let ctx;
  try {
    // 有 autoLogin 模板就现签一张新会话（免人工）；否则退回静态 blob
    let appToken = account.ssoToken;
    let minted = false;
    if (account.mint && account.mint.xk) {
      appToken = await mintAppSession(account, cfg, cfg.state);
      minted = true;
      saveState(cfg.stateFile, cfg.state);
    }
    ctx = await mintSessionToken(account, cfg, appToken, { minted });
  } catch (e) {
    // 分流逻辑抽成纯函数 classifyAccountError，便于自检驱动**真实装配**而不是手写 reporter
    const handled = classifyAccountError(e, reporter, account);
    if (handled) return reporter;
    throw e;
  }

  let result = null;
  let attempts = 0;
  for (let attempt = 0; attempt <= cfg.retry; attempt += 1) {
    attempts = attempt + 1;
    result = await drawOnce(account, { ...cfg, write }, ctx);
    if (!result.retryable || attempt === cfg.retry) break;
    // 抖动：8:00 所有实例在同一毫秒撞门，固定间隔会一直踩在同一波限流上
    const wait = cfg.retryMs + Math.floor(Math.random() * 1000);
    log(`第 ${attempts} 次未成（${result.detail}），${(wait / 1000).toFixed(1)}s 后重试`);
    await sleep(wait);
  }
  // 重试耗尽仍被限流：本次确实没抢到。不是凭证问题，但确实是失败 → 必须进告警
  if (result.kind === 'throttled' && attempts > 0) {
    result = {
      ...result,
      detail: `连续 ${attempts} 次被网关限流（code=${str(result.status)}），本次未抢到`,
    };
  }

  reporter.kind = result.kind;
  const mark = { won: '✅', already: 'ℹ️', nochance: 'ℹ️', closed: 'ℹ️', readonly: 'ℹ️', error: '❌', throttled: '❌' }[result.kind] || '·';
  // detail 里可能夹着服务端下发的奖品名/门槛文案 → 进通知前收口
  reporter.lines.push(`${mark} ${noticeSafe(result.detail)}`);

  if (result.kind === 'won' || result.kind === 'already') {
    reporter.prizes = await collectUnusedPrizes(account, cfg, ctx);
  }
  if (result.kind === 'error' || result.kind === 'throttled') reporter.failed = true;

  // 状态文件：只记「今天出过券」，供人工复盘；不承担幂等判定（幂等靠服务端 rdStatus/160003）
  cfg.state[account.yx] = {
    at: new Date().toISOString(),
    rdStatus: result.status,
    kind: result.kind,
    detail: redact(result.detail),
  };
  return reporter;
}

/* ------------------------------------------------------------------ */
/* 通知正文                                                            */
/* ------------------------------------------------------------------ */

function buildNotice(reporters, cfg) {
  const lines = [];
  const won = reporters.filter((r) => r.kind === 'won');
  const already = reporters.filter((r) => r.kind === 'already');
  const problems = reporters.filter((r) => r.failed || r.invalid);
  const externals = reporters.filter((r) => r.external);
  const quiet = reporters.filter((r) => !won.length && !problems.length && !r.external
    && ['nochance', 'closed', 'already', 'readonly', 'skipped'].includes(r.kind));
  const skipped = reporters.filter((r) => r.kind === 'skipped');

  for (const r of reporters) {
    lines.push(`【${r.tag}】`);
    for (const l of r.lines) lines.push(`  ${l}`);
    if (r.prizes.length) {
      lines.push('  🎟 待使用券:');
      for (const p of r.prizes) lines.push(`    · ${noticeSafe(p)}`);
      lines.push('  👉 请到「中国移动」App 用券充值（本脚本不下单）');
    }
    lines.push('');
  }

  // 下游 Node-RED 分流只看「标题+正文」里的关键词（表在 Node-RED 侧，不在本仓库）：
  //   命中 → 失效提醒 Bot（且不再发普通 Bot）；未命中 → 普通 Bot（= 用户说的「正常通知」）
  // 所以**真失败必须在正文里留一个告警关键词**，否则会静默混进普通通知。
  // 非凭证类失败沿用仓库既有约定：以 `❌ 发生异常:` 开头（与 qwhd / qd7 一致）。
  const failed = reporters.filter((r) => r.failed || r.invalid);
  if (failed.length) {
    const why = failed.every((r) => r.invalid) ? '换票凭证失效' : '本次未完成';
    lines.push(`❌ 发生异常:${why}（${failed.length} 个账号，详见上方明细）`);
  }

  // verdict 最后定稿：标题与正文必须一致，不能「标题成功、正文说已失效」
  let verdict;
  if (problems.length) verdict = '❌ 有账号失败';
  else if (won.length) verdict = '✅ 抢到新券';
  else if (already.length) verdict = 'ℹ️ 本周已参与';
  else if (skipped.length) verdict = 'ℹ️ 限频跳过';
  else if (externals.length) verdict = '⚠️ 本轮未完成（外部依赖）';
  else if (quiet.length === reporters.length) verdict = 'ℹ️ 只读检查完成';
  else verdict = 'ℹ️ 已完成';

  if (!cfg.write) lines.push('（只读模式 CZRHD_WRITE=0，未发送任何写请求）');
  lines.push(`执行时间: ${hhmmShanghai()}（北京时间）`);
  return { title: `${TASK_TITLE} ${verdict}`, content: lines.join('\n') };
}

/* ------------------------------------------------------------------ */
/* 入口                                                                */
/* ------------------------------------------------------------------ */

async function main() {
  const cfg = readConfig();
  cfg.state = loadState(cfg.stateFile);
  log(`启动 ${TASK_TITLE}（${hhmmShanghai()}）`);

  if (!cfg.accountsRaw) {
    for (const line of MSG_MISSING.split('\n')) logErr(line);
    logErr('❌ 未配置环境变量 CZRHD_ACCOUNTS，本次跳过');
    process.exitCode = 1;
    return;
  }

  const { accounts, problems } = parseAccounts(cfg.accountsRaw);
  for (const p of problems) logWarn(`⚠️ ${p}`);
  if (!accounts.length) {
    logErr(`❌ CZRHD_ACCOUNTS 里没有可用账号（问题 ${problems.length} 条，见上）`);
    process.exitCode = 1;
    return;
  }
  log(`待处理账号 ${accounts.length} 个`);

  const reporters = [];
  for (let i = 0; i < accounts.length; i += 1) {
    try {
      reporters.push(await runAccount(accounts[i], i, cfg));
    } catch (e) {
      const tag = `账号${i + 1}(yx=${accounts[i].yx})`;
      logErr(`${tag} ❌ 异常: ${e.message}`);
      reporters.push({
        tag, yx: accounts[i].yx, kind: 'error', invalid: /credential/.test(e.type || ''), failed: true,
        lines: [`❌ 发生异常: ${noticeSafe(e.message)}`], prizes: [],
      });
    }
    saveState(cfg.stateFile, cfg.state);
    if (i < accounts.length - 1) await sleep(1200);
  }

  const { title, content } = buildNotice(reporters, cfg);
  log(`\n${title}\n${content}`);
  await notify(title, content);

  if (reporters.some((r) => r.failed || r.invalid)) process.exitCode = 1;
}

/* ------------------------------------------------------------------ */
/* 离线自检（node zgyd/czrhd.js --selfcheck）—— 不联网、不发写请求        */
/* ------------------------------------------------------------------ */

function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) {
    console.error(`FAIL  ${name}: got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);
    process.exitCode = 1;
  } else {
    console.log(`PASS  ${name}`);
  }
  return ok;
}

// 造一个只会按脚本返回业务码/数据的假 post
function fakePost(script) {
  const calls = [];
  const fn = async (account, cfg, ctx, apiPath, body) => {
    calls.push(apiPath);
    const r = script[apiPath];
    if (typeof r === 'function') return r(calls.length, body);
    if (r) return r;
    return { code: '0', data: {} };
  };
  fn.calls = calls;
  return fn;
}

async function selfcheck() {
  console.log('czrhd 离线自检');
  // 夹具一律用**虚构值**（quality-guidelines.md：自检里不得出现真实账号值）
  const account = { yx: '1000000001' };
  const cfg = { write: true, retry: 2, retryMs: 1 };

  // 1) 限流码识别
  check('isTransientCode(GWT_LIMITED)', isTransientCode('GWT_LIMITED'), true);
  check('isTransientCode(gwt_limited 小写)', isTransientCode('gwt_limited'), true);
  check('isTransientCode(160003) 不算瞬时', isTransientCode('160003'), false);
  check('isTransientCode(空)', isTransientCode(''), false);

  // 2) 查状态被限流 → 必须可重试（核心回归：2026-12-02 08:00 就死在这一步）
  let p = fakePost({ queryDrawPrizeInfo: { code: 'GWT_LIMITED', msg: '[FL]当前活动太火爆了，请稍后重试吧~' } });
  let r = await drawOnce(account, cfg, {}, p);
  check('查状态被限流 → kind', r.kind, 'throttled');
  check('查状态被限流 → retryable', r.retryable, true);
  check('查状态被限流 → 不冒充失败文案', /未抢到|限流/.test(r.detail), true);

  // 3) 抢券时被限流 → 也可重试
  p = fakePost({
    queryDrawPrizeInfo: { code: '0', data: { rdStatus: 1 } },
    drawPrize: { code: 'GWT_LIMITED', msg: '活动太火爆' },
  });
  r = await drawOnce(account, cfg, {}, p);
  check('抢券被限流 → kind', r.kind, 'throttled');
  check('抢券被限流 → retryable', r.retryable, true);

  // 4) 正常抢到 / 已参与 仍走原逻辑
  p = fakePost({
    queryDrawPrizeInfo: { code: '0', data: { rdStatus: 1 } },
    drawPrize: { code: '0', data: { getPrize: { name: '7元充值立减券', shortName: '7元', subTitle: '满50元及以上可用', expire: 5 } } },
  });
  r = await drawOnce(account, cfg, {}, p);
  check('抢到券 → kind', r.kind, 'won');
  check('抢到券 → 描述带门槛', /满50元/.test(r.detail), true);

  p = fakePost({ queryDrawPrizeInfo: { code: '0', data: { rdStatus: 4, getPrize: { name: '券', shortName: '7元' } } }, drawPrize: { code: '160003' } });
  r = await drawOnce(account, cfg, {}, p);
  check('已参与 → kind', r.kind, 'already');

  // 5) 分流：真失败必须命中告警关键词（否则混进「正常通知」，2026-12-02 就是这样漏的）
  const mk = (kind, failed) => ({
    tag: '账号1(yx=1)', yx: '1', kind, failed,
    lines: [kind === 'throttled' ? '❌ 连续 21 次被网关限流（code=GWT_LIMITED），本次未抢到' : '✅ 抢到'],
    prizes: [],
  });
  const nFail = buildNotice([mk('throttled', true)], cfg);
  check('限流失败 → 命中告警分流', matchesAlertRouting(nFail.title + nFail.content), true);
  check('限流失败 → 标题不写成功', /✅/.test(nFail.title), false);

  const nWon = buildNotice([{ tag: '账号1(yx=1)', yx: '1', kind: 'won', failed: false, lines: ['✅ 抢到券'], prizes: ['7元充值立减券｜满50元及以上可用'] }], cfg);
  check('成功 → 不进告警分流', matchesAlertRouting(nWon.title + nWon.content), false);

  const nAlready = buildNotice([{ tag: '账号1(yx=1)', yx: '1', kind: 'already', failed: false, lines: ['ℹ️ 本周已参与（160003）'], prizes: [] }], cfg);
  check('已参与 → 不进告警分流', matchesAlertRouting(nAlready.title + nAlready.content), false);

  const nSkip = buildNotice([{ tag: '账号1(yx=1)', yx: '1', kind: 'skipped', failed: false, lines: ['ℹ️ 本次跳过：距上次现签不足 10 分钟，本轮跳过'], prizes: [] }], cfg);
  check('限频跳过 → 不进告警分流', matchesAlertRouting(nSkip.title + nSkip.content), false);

  // 6) 凭证失效仍必须命中（回归保护）
  const nInvalid = buildNotice([{ tag: '账号1(yx=1)', yx: '1', kind: 'error', invalid: true, failed: true, lines: ['❌ 换票凭证已失效，请重新登录…'], prizes: [] }], cfg);
  check('凭证失效 → 命中告警分流', matchesAlertRouting(nInvalid.title + nInvalid.content), true);

  // ---- 7) 现签失败分类（2026-12-16 新增）---------------------------------
  // 判据是「服务端有没有给明确拒绝码」，不是「有没有拿到 cookie」。

  // 7.1 码表本身：213245/110001 必须归外部依赖，且 213245 不得再进静默表
  check('213245 归 mint_closed', MINT_CLOSED_CODES.has('213245'), true);
  check('110001 归 mint_network', MINT_NETWORK_CODES.has('110001'), true);
  check('213245 已移出风控静默表', MINT_RISK_SILENCE_SEC['213245'], undefined);
  check('真风控码 214103 仍在静默表', MINT_RISK_SILENCE_SEC['214103'], 86400);

  // 7.2 静默闸门：纯函数三态
  const now0 = 1000000;
  check('gate: 无静默 → 放行', mintBlockGate({ blockedUntil: 0, blockedCode: '' }, now0), { blocked: false, cleared: false });
  check('gate: 真风控静默 → 拦截', mintBlockGate({ blockedUntil: now0 + 60, blockedCode: '214103' }, now0), { blocked: true, cleared: false });
  check('gate: 静默已过期 → 放行', mintBlockGate({ blockedUntil: now0 - 1, blockedCode: '214103' }, now0), { blocked: false, cleared: false });
  // 旧版曾把 213245 写进静默表（2 小时）；升级后必须自动自愈，否则用户重登后还得干等
  const staleMs = { blockedUntil: now0 + 3600, blockedCode: '213245' };
  const staleGate = mintBlockGate(staleMs, now0);
  check('gate: 213245 旧记录 → 自愈放行', [staleGate.blocked, staleGate.cleared, staleGate.clearedCode], [false, true, '213245']);
  check('gate: 自愈后状态已清空', [staleMs.blockedUntil, staleMs.blockedCode], [0, '']);

  // 7.3 文案隔离：外部依赖类不得命中分流关键词（否则用户会被引去重抓没用的模板）
  check('外部提示 213245 不含分流词', matchesAlertRouting(MINT_EXTERNAL_HINT['213245']), false);
  check('外部提示 110001 不含分流词', matchesAlertRouting(MINT_EXTERNAL_HINT['110001']), false);
  check('外部 howto 不含分流词', matchesAlertRouting(MINT_EXTERNAL_HOWTO), false);
  check('瞬时 howto 不含分流词', matchesAlertRouting(MINT_TRANSIENT_HOWTO), false);
  check('限频 howto 不含分流词', matchesAlertRouting(MINT_THROTTLE_HOWTO), false);

  // 7.4 external（213245/110001）：普通 Bot + 退出码 0
  const nExternal = buildNotice([{
    tag: '账号1(yx=1)', yx: '1', kind: 'external', external: true, failed: false, invalid: false,
    lines: [`⚠️ 本轮未抢到：${MINT_EXTERNAL_HINT['213245']}（retCode=213245）`, `   ${MINT_EXTERNAL_HOWTO}`],
    prizes: [],
  }], cfg);
  check('external → 不进告警分流', matchesAlertRouting(nExternal.title + nExternal.content), false);
  check('external → verdict 写未完成', /未完成/.test(nExternal.title), true);
  check('external → 标题不写成功', /✅/.test(nExternal.title), false);
  check('external → 正文无发生异常段', nExternal.content.includes('发生异常'), false);

  // 7.5 transient（502/空响应）：**必须**进告警 Bot（一周一场，静默丢不起）
  const nTransient = buildNotice([{
    tag: '账号1(yx=1)', yx: '1', kind: 'transient', failed: true, invalid: false, external: false,
    lines: ['❌ 本轮未抢到：通信网关暂时不可用（HTTP 502）', `   ${MINT_TRANSIENT_HOWTO}`],
    prizes: [],
  }], cfg);
  const trAll = nTransient.title + nTransient.content;
  check('transient → 命中告警分流', matchesAlertRouting(trAll), true);
  check('transient → 命中词只有发生异常', matchesAlertRouting(trAll) && /发生异常/.test(trAll), true);
  check('transient → 不得写「已失效」', trAll.includes('已失效'), false);
  check('transient → 不得写「失效」', trAll.includes('失效'), false);
  check('transient → 不得写「重新登录」', trAll.includes('重新登录'), false);
  check('transient → 不得写「过期」', trAll.includes('过期'), false);
  check('transient → 标题不写成功', /✅/.test(nTransient.title), false);

  // 7.6 三档文案不串味：同一份文案不能既像模板坏了又像网关抖动
  check('三档分流结果互斥', [
    matchesAlertRouting(nExternal.title + nExternal.content),
    matchesAlertRouting(trAll),
    matchesAlertRouting(nInvalid.title + nInvalid.content),
  ], [false, true, true]);

  // 7.7 「错误 → reporter → buildNotice」全链路（驱动真实装配，不是手写 reporter）
  // 这一跳最容易漏测：手动构造 reporter 的断言在把 classifyAccountError 改错时仍会全绿。
  const mkRep = () => ({ tag: '账号1(yx=1)', yx: '1', kind: null, lines: [], prizes: [], invalid: false, failed: false, external: false });
  const drive = (err, account) => {
    const rep = mkRep();
    const handled = classifyAccountError(err, rep, account);
    return { handled, rep };
  };

  const dClosed = drive(new CzrhdError('mint_closed', `${MINT_EXTERNAL_HINT['213245']}（retCode=213245）`), { mint: { xk: 'x' } });
  check('装配 closed → 已处理', dClosed.handled, true);
  check('装配 closed → kind', dClosed.rep.kind, 'external');
  check('装配 closed → external 标记', [dClosed.rep.external, dClosed.rep.failed, dClosed.rep.invalid], [true, false, false]);

  const dTrans = drive(new CzrhdError('mint_transient', '通信网关暂时不可用（HTTP 502）'), { mint: { xk: 'x' } });
  check('装配 transient → 已处理', dTrans.handled, true);
  check('装配 transient → kind', dTrans.rep.kind, 'transient');
  // ⚠️ 这三条是核心：transient 必须置 failed（否则退出码 0 + 不进告警），且不得碰 external/invalid
  check('装配 transient → failed 必须为 true', dTrans.rep.failed, true);
  check('装配 transient → 不得算 external', dTrans.rep.external, false);
  check('装配 transient → 不得算 invalid', dTrans.rep.invalid, false);

  const dCred = drive(new CzrhdError('credential', '现签失败 retCode=214103(登录过于频繁)'), { mint: { xk: 'x' } });
  check('装配 credential → kind/invalid', [dCred.rep.kind, dCred.rep.invalid, dCred.rep.failed, dCred.rep.external], [null, true, false, false]);

  const dThrottle = drive(new CzrhdError('mint_throttle', '距上次现签不足 10 分钟，本轮跳过'), { mint: { xk: 'x' } });
  check('装配 throttle → kind', [dThrottle.handled, dThrottle.rep.kind, dThrottle.rep.failed], [true, 'skipped', false]);

  check('装配：非 CzrhdError 不接管', drive(new Error('boom'), { mint: { xk: 'x' } }).handled, false);
  check('装配：未知 type 不接管', drive(new CzrhdError('schema_changed', 'x'), { mint: { xk: 'x' } }).handled, false);

  // 7.8 退出码语义：只有 failed/invalid 置 1（与 main() 末尾的判定式一致）
  const exitOf = (rep) => (rep.failed || rep.invalid ? 1 : 0);
  check('退出码 external=0', exitOf(dClosed.rep), 0);
  check('退出码 transient=1', exitOf(dTrans.rep), 1);
  check('退出码 credential=1', exitOf(dCred.rep), 1);
  check('退出码 throttle=0', exitOf(dThrottle.rep), 0);

  // ---- 8) 换票阶段失败分类（2026-12-16 08:00 二次修正）-------------------
  // 现签成功证明模板有效；appTokenLogin 已 SUCCESS 证明凭证被服务端接受 →
  // 之后回调缺 cookie 不可能是「模板过期」。
  const ex = (f) => classifyExchangeFailure(f);
  const hasExpiryWords = (s) => ['已失效', '失效', '重新登录', '过期'].some((w) => s.includes(w));

  const exCb302 = ex({ minted: true, stage: 'callback', status: 302 });
  check('exchange: 已现签+回调302 → exchange_transient', exCb302.type, 'exchange_transient');
  check('exchange: 回调302 文案不含失效词族', hasExpiryWords(exCb302.message + (exCb302.howto || '')), false);
  check('exchange: 回调302 文案不命中告警词', matchesAlertRouting(exCb302.message), false);
  check('exchange: 未现签+回调302（凭证已被接受）也归 transient',
    ex({ minted: false, stage: 'callback', status: 302 }).type, 'exchange_transient');
  check('exchange: 回调502 → exchange_transient',
    ex({ minted: true, stage: 'callback', status: 502 }).type, 'exchange_transient');

  const exRejMinted = ex({ minted: true, stage: 'appTokenLogin', code: '999999', detail: 'whatever invalid text' });
  check('exchange: 已现签+明确拒绝 → exchange_rejected', exRejMinted.type, 'exchange_rejected');
  check('exchange: rejected 文案不带服务端原文', exRejMinted.message.includes('whatever'), false);
  check('exchange: rejected 文案不命中告警词', matchesAlertRouting(exRejMinted.message), false);
  const exRejBlob = ex({ minted: false, stage: 'appTokenLogin', code: '999999', detail: 'mock rejected' });
  check('exchange: 未现签+明确拒绝 → credential', exRejBlob.type, 'credential');

  check('exchange: 登录页502 → exchange_transient',
    ex({ minted: true, stage: 'login', status: 502 }).type, 'exchange_transient');
  check('exchange: 已现签但登录页200无sid → exchange_transient',
    ex({ minted: true, stage: 'login', status: 200 }).type, 'exchange_transient');
  check('exchange: 未现签且登录页200无sid → credential',
    ex({ minted: false, stage: 'login', status: 200 }).type, 'credential');
  check('exchange: appTokenLogin 非JSON → exchange_transient',
    ex({ minted: true, stage: 'appTokenLogin', status: 502, detail: '响应非 JSON（HTTP 502，长度 12）' }).type, 'exchange_transient');
  check('exchange: 网络失败 → exchange_transient',
    ex({ minted: true, stage: 'login', detail: '请求失败: 超时 15000ms' }).type, 'exchange_transient');

  check('exchange howto(transient) 不含分流词', matchesAlertRouting(EXCHANGE_TRANSIENT_HOWTO), false);
  check('exchange howto(rejected) 不含分流词', matchesAlertRouting(EXCHANGE_REJECTED_HOWTO), false);
  check('exchange 重试表非空', EXCHANGE_TRANSIENT_RETRY_SEC.length > 0, true);
  check('exchange 重试总等待 < 60s 抽奖窗口',
    EXCHANGE_TRANSIENT_RETRY_SEC.reduce((a, b) => a + b, 0) < 60, true);
  check('exchange 重试表引脚', EXCHANGE_TRANSIENT_RETRY_SEC, [2, 5]);

  // 8.1 全链路：classifyAccountError 真实装配 + buildNotice
  const dExCb = drive(new CzrhdError('exchange_transient', `${exCb302.message}（已重试 2 次）`, { howto: exCb302.howto }), { mint: { xk: 'x' } });
  check('装配 exchange_transient → 已处理', dExCb.handled, true);
  check('装配 exchange_transient → failed/invalid/kind',
    [dExCb.rep.failed, dExCb.rep.invalid, dExCb.rep.kind], [true, false, 'transient']);
  const nExCb = buildNotice([dExCb.rep], cfg);
  const exCbAll = nExCb.title + nExCb.content;
  check('装配 exchange_transient → 命中告警分流', matchesAlertRouting(exCbAll), true);
  check('装配 exchange_transient → 命中词仅发生异常、无失效词族',
    [/发生异常/.test(exCbAll), hasExpiryWords(exCbAll)], [true, false]);
  check('装配 exchange_transient → 退出码 1', exitOf(dExCb.rep), 1);

  const dExRej = drive(new CzrhdError('exchange_rejected', exRejMinted.message, { howto: exRejMinted.howto }), { mint: { xk: 'x' } });
  check('装配 exchange_rejected → failed/invalid/kind',
    [dExRej.rep.failed, dExRej.rep.invalid, dExRej.rep.kind], [true, false, 'transient']);
  const nExRej = buildNotice([dExRej.rep], cfg);
  const exRejAll = nExRej.title + nExRej.content;
  check('装配 exchange_rejected → 命中告警分流且无失效词族',
    [matchesAlertRouting(exRejAll), hasExpiryWords(exRejAll)], [true, false]);
  check('装配 exchange_rejected → 退出码 1', exitOf(dExRej.rep), 1);

  // 8.2 回归保护：未现签 / 真拒绝仍必须进失效 Bot
  const dExCred = drive(new CzrhdError('credential', exRejBlob.message, { code: '999999' }), { ssoToken: 'x', provinceCode: '1' });
  check('装配 blob 凭证被拒 → invalid/failed', [dExCred.rep.invalid, dExCred.rep.failed], [true, false]);
  const nExCred = buildNotice([dExCred.rep], cfg);
  const exCredAll = nExCred.title + nExCred.content;
  check('装配 blob 凭证被拒 → 命中失效分流', matchesAlertRouting(exCredAll), true);
  check('装配 blob 凭证被拒 → 含已失效+重新登录',
    [/已失效/.test(exCredAll), /重新登录/.test(exCredAll)], [true, true]);
  check('装配 blob 凭证被拒 → 退出码 1', exitOf(dExCred.rep), 1);

  if (!process.exitCode) console.log('全部通过');
}

if (require.main === module) {
  if (process.argv.includes('--selfcheck')) {
    selfcheck();
  } else {
    main().catch(onFatal);
  }
}

async function onFatal(e) {
  const msg = e && e.message ? e.message : String(e);
  logErr('❌ 发生异常: ' + msg);
  process.exitCode = 1;
  // 顶层兜底也必须发通知，否则「跑挂了」在面板里静默
  try {
    await notify(TASK_TITLE + ' ❌ 发生异常',
      '❌ 发生异常: ' + noticeSafe(msg) + '\n执行时间: ' + hhmmShanghai() + '（北京时间）');
  } catch { /* 通知本身失败就只剩日志 */ }
}

module.exports = {
  drawOnce,
  buildNotice,
  classifyAccountError,
  classifyExchangeFailure,
  CzrhdError,
  isTransientCode,
  matchesAlertRouting,
  mintBlockGate,
  MINT_CLOSED_CODES,
  MINT_NETWORK_CODES,
  MINT_RISK_SILENCE_SEC,
  MINT_EXTERNAL_HINT,
  MINT_EXTERNAL_HOWTO,
  MINT_TRANSIENT_HOWTO,
  MINT_THROTTLE_HOWTO,
  EXCHANGE_TRANSIENT_RETRY_SEC,
  EXCHANGE_TRANSIENT_HOWTO,
  EXCHANGE_REJECTED_HOWTO,
  selfcheck,
};
