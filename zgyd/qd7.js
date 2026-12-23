#!/usr/bin/env node
// cron: 40 8,20 * * *
// new Env('中国移动7日打卡');
// description: 中国移动 App「7日打卡分百万」每日打卡 + 每日 2 次夺宝抽奖（COC 画布活动；autoLogin 现签 + templatePrize 打卡，无需抓包）
/**
 * 这条活动是什么（规则来自活动页；接口契约见 .trellis/spec/qinglong/cmcc-qd7-checkin.md，
 * 2026-12-01 真实抓包 + 2026-12-02 真机验证）
 *   每天打卡 1 次，连续 7 天给 3/5/7 天节点奖励（0.5 元 / 1 元 / 2 元话费券，V4-V5 更高）；
 *   打卡当天额外获得「天天抽奖」次数（每日 2 次，实测每日最多 2 次）。
 *   活动页 https://dev.coc.10086.cn/coc/web6/dailyLoginEvent/index
 *
 * 凭证模型：autoLogin 现签 → UID → loginCheck(verifyType=3) → User-Token
 *   业务请求的鉴权只有一个 cookie：User-Token=000_<32hex>（Max-Age=1800，30 分钟）。
 *   早期靠「重放一份 loginCheck 密文 blob」，**实测 blob 约 24 小时就失效**（2026-12-02：
 *   12-01 06:22 抓的 blob，12-02 08:35 起稳定回 0110508102「统一门户认证系统异常」）。
 *   现在改为脚本自己现签（复用 zgyd/qwhd.js 已逆出并每日验证的 App 网关签名）：
 *     POST https://client.app.coc.10086.cn/biz-orange/LN/uamonekeylogin/autoLogin
 *       → Set-Cookie 里取 UID（mhrz<hex>）
 *     POST /coc/user/loginCheck  {cocEnContent: AES-128-ECB({uid, verifyType:3})}
 *       头 coc-aurora: RSA_PKCS1(AES密钥, 前端登录公钥) / coc-aurora-v:2 / coc-en-version:<登录版>
 *       → data.token = 000_<32hex>
 *   verifyType 实测穷举（2026-12-02）：1→0110508104、2→登录失败、**3→code=0+token**、18→登录失败。
 *   → 面板里存一份 autoLogin 模板，此后**永久自动换票**，不需要每天进 App / 抓包。
 *
 * 环境变量（必需）
 *   QD7_ACCOUNTS —— 每项一个账号，多个账号用 & 或换行分隔（保序去重）。两种写法：
 *
 *     【推荐】autoLogin 模板（与 QWHD_ACCOUNTS 里的 mint 同构，长期有效）
 *       {"mint":{…整份 autoLogin 模板…},"label":"主号"}
 *       取法：抓包（关键词设成 10086.cn）找
 *         POST client.app.coc.10086.cn/biz-orange/LN/uamonekeylogin/autoLogin
 *       复制它的**请求体明文**（AES 解密后的 JSON，含 xk / cellNum 等字段，整份照抄）。
 *       最快的做法：把面板里 QWHD_ACCOUNTS 的 "mint" 整份复制过来（同一账号、同一网关）。
 *
 *     【兼容】旧换票 blob（实测约 24 小时失效，仅供过渡）
 *       {"cocEnContent":"…","cocAurora":"…","cocEnVersion":"1486234121417629696"}
 *
 *     兜底写法 token —— 只含 {"token":"000_…"} 时直接用，不做换票。
 *       30 分钟寿命，仅供本地调试，**不推荐**（每天都得手工更新）。
 *
 *     判定优先级：mint > cocEnContent > token。
 *
 * 环境变量（可选，前缀 QD7_）
 *   QD7_CLOCKIN=1           是否打卡（0 关闭；关闭时只做抽奖）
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
 *   所以不需要靠高频去撞窗口。8:40 是主班，20:40 只是兜底（白天偶发网络/风控失败时补一次）。
 *   状态文件记录当天结论：**当天已打卡 + 抽奖已有结论 → 后续运行零请求、零通知**。
 *
 * 为什么是 :40 而不是 :35（2026-12-23 现网 233031 后定稿）
 *   同一号码的 autoLogin 现签被 sanri.js / qwhd.js / 本脚本共用，服务端按「同号 1 分钟内
 *   重复现签 → 233031」判风控。三个脚本原来的 cron 是 qwhd :30 / sanri :35 / 本脚本 :35 ——
 *   :35 那一分钟 sanri 与本脚本**同时**打现签，必中 233031，而本脚本一天只有两轮，
 *   上午撞掉就得等 12 小时后，20:35 还会原样再撞一次。
 *   现在排成阶梯 qwhd :30 → sanri :35 → qd7 :40（间隔 5 分钟 > 1 分钟窗口）。
 *   ⚠️ 三者共用同一服务端额度，今后任何新脚本只要走 autoLogin，必须错开分钟。
 *   ⚠️ 各脚本的限频状态是**各存各的**（本脚本 qd7-state.json），本地闸门拦不住跨脚本撞车。
 *
 * 为什么打卡改走 templatePrize（2026-12-02 实测，推翻了 12-01 的「明文 clockIn 可用」）
 *   clockIn 是 WASM 加密闸门：明文无论怎么调都回 code=10「领取失败！」（当天已打卡也是它），
 *   跑真 wasm 生成的密文也只到 code=50「参数不合法,must not be blank」—— 那条路堵死。
 *   而 **templatePrize 在打卡 activityId 上执行的就是打卡**，明文可用，
 *   不需要 deviceToken、不需要 coc-aurora：
 *     POST /coc/activities/prize/templatePrize
 *     {"activityId":<打卡活动id>,"touchCode":"P00000001090",
 *      "jsonExtParam":"{\"touchCode\":\"P00000001090\"}"}
 *   三重因果验证：调用前 clockInDateList=["20261201"] → 调用后 ["20261202","20261201"]；
 *   同一请求再调一次 → 1000007034「当日已签到」（幂等回执）；
 *   换成 V4-V5 活动 id → 1000007074「不符合网龄活动参与条件」（活动维度校验生效）。
 *
 * 打卡判据只认服务端状态（见 spec/error-handling.md「写接口空转」）
 *   打卡是否成功**不看** templatePrize 的返回码，而是打完再查一次 consecutiveClockInQuery，
 *   看今天是否真的进了 clockInDateList。返回码只用来解释原因。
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
const DRAW_NUM_PATH = '/coc/activities/prize/drawDayNum';
const TEMPLATE_PRIZE_PATH = '/coc/activities/prize/templatePrize';
const ORDER_LIST_PATH = '/coc/activities/prize/activityOrderListNew';
const TASK_PATH = '/coc/activities/task/task';        // 分享任务（完成后 +1 次抽奖）

// 四级渠道编码（= 活动页 URL 的 channelId）。growth/query 缺它会被拒（code=50「四级渠道编码不能为空」）。
const TOUCH_CODE = 'P00000001090';

// 生产环境 activityId（从主 bundle 的 [Ys.PRODUCTION] 抠出，与抓包一致）
const ACT_NON_V45 = '2125483965567111168';   // 网龄 V0-V3 的打卡活动
const ACT_V45 = '2125475757811294208';       // 网龄 V4-V5 的打卡活动
const ACT_DRAW = '2125485811118845952';      // 天天抽奖活动
const SHARE_TASK_ID = '2125493622409601024'; // 抽奖页的每日分享任务（完成 +1 次）

// 登录（loginCheck）的 coc-en-version：前端硬编码，不要求用户填。
// 打卡现在也走 templatePrize（明文），**不再需要**打卡专用 en-version 与 deviceToken。
const LOGIN_EN_VERSION = '1486234121417629696';

// loginCheck 的凭据来源与校验类型（2026-12-02 穷举实测）：
//   1 → 0110508104「统一门户认证系统异常」；2 → 10「登录失败」；**3 → code=0 + User-Token**；18 → 10「登录失败」。
// 因此现签后用 uid + verifyType=3（贴近前端 appLogin 分支的语义）。
const LOGIN_VERIFY_TYPE = 3;
// 前端登录用的 RSA 公钥（从主 bundle 抠出）。只用于把本轮随机的 AES 密钥交给服务端，
// 不是账号凭证 —— 所有客户端都一样，可以硬编码在脚本里。
const LOGIN_PUB_KEY = 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA0a66eNBd/ioaGnEM2AV+ctQX8VYt6dszzI8zOv26Kc1A7ex/cu/txmbB6WrU5ARoTeS0gk3KS21e/xP1BR1FUqL/+YJ4v8gpFY21/2gWuEPVBoHEd34FMpDRuiQkpmrvuuRF+QJQIg5ASEBpwz4n15ltl7Fd4E+NLp/JRJxzNR55ZeVLLFaucWYe8FIvX5BKx8i+sJWZYDoxTbjrBTy2CZDZObT+PxhOBXsCkolsG8Ux+tIAoU+UAVSQ0qT62z/sHPVPngHAqmLP/sF3IM6Mrub7BqhwJe3rvddqrw+Q2Jg8upZ/oUlZvXtQZCxJXtg0eJVdKTmnE6hD+/M99ukEoQIDAQAB';

// ---- App 网关「现签会话」（client.app.coc.10086.cn / autoLogin）-----------------------
// 与 zgyd/qwhd.js 完全同构（2026-11-23 本地逐字节复现成功，之后每日运行验证）。
// ⚠️ 单脚本自包含（spec/directory-structure.md）：代码是**复制**进来的，不 require qwhd.js。
//
// autoLogin 不校验 cookie 里的 JSESSIONID（随机 UUID 也行），靠请求体里的 reqBody.cellNum
// （App 内 RSA 加密的手机号）+ 网关签名识别用户，返回一张全新的 App 网关会话。
// 所以只要**一次性**抓到 autoLogin 请求体明文（模板），之后可无限现签，无需再抓包。
const MINT_URL = 'https://client.app.coc.10086.cn/biz-orange/LN/uamonekeylogin/autoLogin';
const MINT_PATH = '/biz-orange/LN/uamonekeylogin/autoLogin';
const MINT_KEY_REQ = Buffer.from('tVkdaRWRY0ZkV1Vr', 'utf8');      // 请求体 AES-128-CBC
const MINT_KEY_RESP = Buffer.from('RYV0hCV1lV25KYVJ', 'utf8');     // 响应体 AES-128-CBC
const MINT_IV = Buffer.from('VjFSQ1ZtVkQxRTlQ', 'utf8');           // 请求/响应共用的 IV
const MINT_TOK_KEY = Buffer.from('bAIgvwAuA4tbDr9d', 'utf8');      // x-token 的 AES key
const MINT_TOK_IV = Buffer.from('9791027341711819', 'utf8');       // x-token 的 IV
const MINT_UA = 'ChinaMobile/12.5.7 (iPhone; iOS 27.0.1; Scale/3.00)';
// 限频/风控：autoLogin 本质就是一次「App 一键登录」
const MINT_MIN_INTERVAL_SEC = 600;
const MINT_MAX_PER_DAY = 3;
// 233031 = 同号 1 分钟内重复现签；214100 = 请求疑似存在风险；214103 = 登录过于频繁（需人脸，可能连带封 App）
const MINT_RISK_SILENCE_SEC = { '233031': 600, '214100': 7200, '214103': 86400 };
// 下面两个码**不是**风控、也**不是**模板过期（zgyd/sanri.js + qwhd.js 2026-11-25/26 实测）：
//   213245 = 一键登录旧通道临时不可用（在 App 内正常做一次账号登录后即恢复；重抓模板没用）
//   110001 = 运营商网络/设备绑定（容器出口做不到）
// 它们属外部依赖问题：不判账号失败、不进 errors、不改退出码；
// 文案里不得出现「已失效 / 重新登录 / 过期」，否则会灌进失效提醒 Bot。
const MINT_CLOSED_CODES = new Set(['213245']);
const MINT_NETWORK_CODES = new Set(['110001']);
const MINT_EXTERNAL_HINT = {
  '213245': '一键登录通道临时不可用（非模板问题，重抓模板无用）',
  '110001': '运营商网络/设备绑定拒绝（容器出口做不到，需手机蜂窝网络）',
};
const MINT_EXTERNAL_HOWTO = '下一步: 在手机「中国移动」App 里正常打开一次并完成账号登录，'
  + '通道恢复后下一轮会自动打卡（模板无需重抓）';
// 瞬时故障（网关 5xx / 空响应 / 连接断）：既不是凭证问题也不是模板问题，重试即可恢复。
// 「没拿到 cookie」不是「凭证无效」的证据 —— 分类必须看服务端明确给出的拒绝码（见 spec/error-handling.md）。
const MINT_TRANSIENT_RETRY_SEC = [3, 8];   // 失败后重试间隔：共 3 次尝试
const MINT_TRANSIENT_HOWTO = '下一步: 无需操作，通信网关瞬时故障，下一轮（每天 08:40 / 20:40）会自动重试（模板无需重抓）';
const MINT_THROTTLE_HOWTO = '下一步: 无需操作，本轮按限频静默跳过，下一轮会自动重试（模板无需重抓）';

const DAILY_DRAW_LIMIT = 2;
const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_GAP_MS = 1200;       // 多账号之间
const DEFAULT_DRAW_GAP_MS = 800;   // 同一账号连续抽奖之间

const NO_PRIZE_SKU = '999999999999';   // 「谢谢惠顾」的 skuCode（主 bundle prizes 表实测）
const WEEK_TARGET_DAYS = 7;

// 业务码表（来源：2026-12-01/02 实测 + 主 bundle 的 usePrizeRedemption chunk）
const CODE_OK = '0';
// 前端把这两个码也当「今日已打卡」（usePrizeRedemption 的 submitDailyLoginCheckIn 判定）
const CODE_CLOCKIN_OK = new Set(['0', '1000007038', '1000006006']);
const CODE_CRED = new Set(['40', '0110508104', '0130103113']);   // 无权限 / 统一门户异常 / 登录失败
const CODE_PARAM = new Set(['50']);                              // 参数不合法
const CODE_BUG = new Set(['300']);                               // RSA 解密 AES 密钥失败：我们的 coc-aurora 不对
const CODE_EXTERNAL = new Set(['203']);                          // 活动太火爆：外部限流
const CODE_DRAW_DONE = new Set(['1000007041']);                  // 当日已无参与机会
// 2026-12-02 实测：templatePrize 在打卡 activityId 上是幂等的，今天已打过就回这个（不是故障）
const CODE_ALREADY_SIGNED = new Set(['1000007034']);
// 2026-12-02 实测：换成 V4-V5 活动 id 打 V0-V3 账号会回这个（活动维度校验生效）
const CODE_NOT_ELIGIBLE = new Set(['1000007074']);
// 2026-12-16 现网实测（面板日志 zgyd_qd7/2026-12-16-08-35-00-031.log）：
// 该账号 12-15 已打满 7/7，12-16 起服务端按「本期周期已结束」拒绝继续打卡，
// message=「签到周期已结束」，code=1000007032。
// 这是服务端明示的**生命周期终态**，不是脚本故障、不是凭证失效、也不是网络问题 ——
// 必须建模成正常终态（ended），否则每轮都会把「本期已满」误报成「打卡未生效」。
// 前端 bundle（usePrizeRedemption）在 isComplete = taskCompleted==='0' || completedDays>=7 时
// 根本不发打卡请求，所以这个码在前端从不以错误文案暴露 —— 脚本缺的就是这层语义。
const CODE_PERIOD_ENDED = new Set(['1000007032']);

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
// 现签模板里的 xk（80 hex 签名盐）与 cellNum（App 内 RSA 加密的手机号）同样是凭证，一并列入。
// ⚠️ `User-Token` 与 `token` 是**子串重叠**的（这是预期的，见 logging-and-notify.md）：
//    单删 `User-Token` 不会让自检转红，因为 `token` 仍能匹配 `User-Token=…` 的后半段；
//    真正守住这条的是「裸 000_<32hex> 清洗」那条断言（删掉它自检必红）。三层纵深防御都在。
const SECRET_KEYS = ['User-Token', 'cocEnContent', 'cocAurora', 'coc-aurora', 'xk', 'cellNum', 'token', 'cookie', 'authorization'];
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
  // App 网关会话里的 UID（mhrz<hex>）：拿它可以顶掉别的会话，不能明文进日志
  out = out.replace(/mhrz[0-9a-f]{8,}/gi, 'mhrz[redacted]');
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
  '请填一份「autoLogin 模板」（与 QWHD_ACCOUNTS 里的 mint 同构；抓一次即可长期自动换票）:',
  '  1. 手机打开「中国移动」App → 进「7日打卡分百万」活动页',
  '     (https://dev.coc.10086.cn/coc/web6/dailyLoginEvent/index)',
  '  2. 抓包工具里把会话关键词设成 10086.cn',
  '  3. 找 POST client.app.coc.10086.cn/biz-orange/LN/uamonekeylogin/autoLogin',
  '     复制它的**请求体明文**（AES 解密后的 JSON，含 xk / cellNum 等字段，整份照抄）',
  '  4. 面板里新建环境变量:',
  '       QD7_ACCOUNTS=\'{"mint":{…整份 autoLogin 模板…},"label":"主号"}\'',
  '     多账号用 & 或换行分隔（保序去重）。最快的做法：把面板里 QWHD_ACCOUNTS 的 "mint" 整份复制过来',
  '  旧格式（实测约 24 小时后不可用，仅供过渡）仍兼容:',
  '       QD7_ACCOUNTS=\'{"cocEnContent":"…","cocAurora":"…","label":"主号"}\'',
].join('\n');

// 凭证类失败时给的人工处理步骤。必须覆盖「已失效」「重新登录」两个分流关键词（进失效提醒 Bot），
// 但**不再**说「重新抓换票 blob」——blob 已不是推荐配置（现签模板才是）。
const MINT_HOWTO = [
  '   👉 处理步骤:',
  '      1. 手机「中国移动」App 里正常完成一次账号登录（验证账号还能不能一键登录）',
  '      2. 抓包（会话关键词 10086.cn）找 POST client.app.coc.10086.cn/biz-orange/LN/uamonekeylogin/autoLogin',
  '      3. 复制它的请求体明文（AES 解密后的 JSON），整份替换 QD7_ACCOUNTS 里该账号的 "mint"',
];

function splitAccounts(raw) {
  return String(raw || '')
    .split(/[\n&]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// 账号指纹：凭证材料的哈希前 12 位。用途只有两个：
//   ① 多账号保序去重的键 ② 状态文件的键（不落任何明文凭证）
function fingerprint(material) {
  return crypto.createHash('sha256').update(String(material), 'utf8').digest('hex').slice(0, 12);
}

// 每项账号的凭据来源，按 design 约定的优先级：mint（现签）> cocEnContent（旧 blob）> token
function accountSource(obj) {
  if (obj.mint && typeof obj.mint === 'object' && !Array.isArray(obj.mint)) return 'mint';
  if (str(obj.cocEnContent)) return 'blob';
  if (str(obj.token)) return 'token';
  return '';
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

    // mint 模板（推荐）：必须有 xk，否则签名算不出来（现签必然失败）
    let mint = null;
    if (obj.mint !== undefined && obj.mint !== null) {
      if (typeof obj.mint !== 'object' || Array.isArray(obj.mint)) {
        problems.push(`QD7_ACCOUNTS[${index}] 的 mint 必须是一个 JSON 对象（autoLogin 模板）`);
        return;
      }
      if (!str(obj.mint.xk)) {
        problems.push(`QD7_ACCOUNTS[${index}] 的 mint 缺少 xk 字段（autoLogin 模板不完整，现签签名算不出来）`);
        return;
      }
      // reqBody.cellNum 是 App 内 RSA 加密的手机号 —— 服务端靠它认人。
      // 缺了它不能怪局部失败：那会真的发一次 autoLogin（白吃当天 3 次额度、还可能碰风控），
      // 所以与 qwhd 用同一道本地校验（spec/qwhd-signin.md §5.2）。
      if (!obj.mint.reqBody || typeof obj.mint.reqBody !== 'object' || !str(obj.mint.reqBody.cellNum)) {
        problems.push(`QD7_ACCOUNTS[${index}] 的 mint 缺少 reqBody.cellNum（App 内 RSA 加密的手机号，缺了服务端认不出账号）`);
        return;
      }
      mint = obj.mint;
    }

    const cocEnContent = str(obj.cocEnContent);
    const cocAurora = str(obj.cocAurora);
    const token = str(obj.token);
    const source = accountSource(obj);
    if (!source) {
      problems.push(`QD7_ACCOUNTS[${index}] 既没有 mint 模板，也没有 cocEnContent，也没有 token`);
      return;
    }
    if (!mint && cocEnContent && !cocAurora) {
      problems.push(`QD7_ACCOUNTS[${index}] 有 cocEnContent 但缺 cocAurora（登录请求头，缺了必然被拒）`);
      return;
    }

    const fp = fingerprint(mint ? JSON.stringify(mint) : (cocEnContent || token));
    if (seen.has(fp)) return; // 保序去重
    seen.add(fp);
    accounts.push({
      fp,
      label: str(obj.label),
      source,
      mint,
      cocEnContent,
      cocAurora,
      cocEnVersion: str(obj.cocEnVersion, LOGIN_EN_VERSION),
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
  return {
    raw: str(env.QD7_ACCOUNTS),
    clockIn: String(env.QD7_CLOCKIN ?? '1') !== '0',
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

// 打卡返回码（templatePrize @ 打卡活动）：
//   0 / 1000007038 / 1000006006 = 前端同一套「已打卡」判定
//   1000007034 = 当日已签到（2026-12-02 实测的幂等回执）
//   1000007074 = 不符合网龄活动参与条件（换活动/等级才能解决）
//   1000007032 = 签到周期已结束（本期 7 天已打满，2026-12-16 现网实测）
// 四档互不重叠：ok=本次受理/已签（仍要复核）、done=幂等回执（仍要复核）、
// ended=本期不能再签（**不该**再复核「今天有没有签上」）、business=真失败。
function classifyClockInCode(code) {
  const c = String(code ?? '').trim();
  if (CODE_CLOCKIN_OK.has(c)) return 'ok';
  if (CODE_ALREADY_SIGNED.has(c)) return 'done';
  if (CODE_PERIOD_ENDED.has(c)) return 'ended';
  return 'business';
}

function classifyApiCode(code) {
  const c = String(code ?? '').trim();
  if (!c) return 'unknown';
  if (c === CODE_OK) return 'ok';
  if (CODE_BUG.has(c)) return 'bug';
  if (CODE_CRED.has(c)) return 'cred';
  if (CODE_PARAM.has(c)) return 'param';
  if (CODE_EXTERNAL.has(c)) return 'external';
  if (CODE_ALREADY_SIGNED.has(c)) return 'done';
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

// 本期是否已打满：服务端 clockInDateList 的长度达到周期天数。
// 分工：前置判据只是**优化**（省掉一次注定被拒的写请求与复核读取），**不是**正确性保证；
//       正确性由 classifyClockInCode 的 ended 兜底（runAccount 的 [5] 分支）保证。
//   - 删前置、保留兜底：稳定场景仍由兜底判成功，只是每轮多发一次写请求 + 一次复核；
//   - 删兜底、保留前置：只有「list 未满 7 但服务端仍回 1000007032」的瞬态才会退回
//     2026-12-16 那个「周期结束被误判为失败」的 bug。
// 自愈：新周期开始时 clockInDateList 会重置为空，本判据自然不再命中，无需任何开关。
function isPeriodComplete(list, target = WEEK_TARGET_DAYS) {
  return Array.isArray(list) && list.length >= target;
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

// 现签相关的“外部依赖”错误类型：都不该计入异常清单、不改退出码。
// mint_throttle = 限频/静默；mint_transient = 网关瞬时故障；mint_closed/mint_network = 通道/网络环境问题
const MINT_EXTERNAL_TYPES = new Set(['mint_throttle', 'mint_transient', 'mint_closed', 'mint_network']);
function isExternalType(type) {
  return type === 'network' || type === 'external' || MINT_EXTERNAL_TYPES.has(type);
}

// 每种外部故障对应的「下一步」。文案均不含失效分流关键词（自检有断言）。
function mintHowto(type) {
  if (type === 'mint_throttle') return MINT_THROTTLE_HOWTO;
  if (type === 'mint_transient') return MINT_TRANSIENT_HOWTO;
  if (type === 'mint_closed' || type === 'mint_network') return MINT_EXTERNAL_HOWTO;
  return '';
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
// secureOptions：client.app.coc.10086.cn 要求 legacy renegotiation，Node 的 fetch(undici) 无法配置
// （会报 ERR_SSL_UNSAFE_LEGACY_RENEGOTIATION_DISABLED），这里用 node:https 显式放开该开关。
function httpRequest({ method = 'POST', url, headers, body, timeoutMs, secureOptions }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined || body === null ? null : Buffer.from(String(body), 'utf8');
    const req = https.request(url, {
      method,
      ...(secureOptions ? { secureOptions } : {}),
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
/* 加密小工具（现签 + 登录用）                                          */
/* ------------------------------------------------------------------ */

const md5hex = (text) => crypto.createHash('md5').update(text, 'utf8').digest('hex');

// autoLogin 请求/响应是 AES-128-CBC（实测逐字节复现通过，见 spec/qwhd-signin.md）
function aesEncryptB64(key, iv, text) {
  const c = crypto.createCipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([c.update(text, 'utf8'), c.final()]).toString('base64');
}

function aesDecryptB64(key, iv, b64) {
  const d = crypto.createDecipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([d.update(Buffer.from(b64, 'base64')), d.final()]).toString('utf8');
}

// loginCheck 的 cocEnContent 是 AES-128-ECB（无 IV），密钥是 16 字符的 hex 随机串，
// 该密钥再用前端 RSA 公钥（PKCS#1 v1.5）加密后放进 coc-aurora 头。
function aesEcbEncryptB64(key, text) {
  const c = crypto.createCipheriv('aes-128-ecb', Buffer.from(key, 'utf8'), null);
  return Buffer.concat([c.update(text, 'utf8'), c.final()]).toString('base64');
}

function aesEcbDecryptB64(key, b64) {
  const d = crypto.createDecipheriv('aes-128-ecb', Buffer.from(key, 'utf8'), null);
  return Buffer.concat([d.update(Buffer.from(b64, 'base64')), d.final()]).toString('utf8');
}

function rsaEncryptB64(pubBase64, text) {
  const pem = `-----BEGIN PUBLIC KEY-----\n${pubBase64}\n-----END PUBLIC KEY-----`;
  return crypto.publicEncrypt({
    key: pem,
    padding: crypto.constants.RSA_PKCS1_PADDING,
  }, Buffer.from(text, 'utf8')).toString('base64');
}

// 从 Set-Cookie 里取 App 网关会话的 UID（形如 mhrz<hex>）。
// 服务端下发的是 28 位 hex（实测），但仍按「至少 8 位」宽容处理，避免格式微调就全盘失效。
function extractUid(setCookies) {
  const raw = findSetCookie(setCookies, 'UID');
  const uid = String(raw || '').trim();
  return /^mhrz[0-9a-fA-F]{8,}$/.test(uid) ? uid : '';
}

/* ------------------------------------------------------------------ */
/* App 网关现签（autoLogin）                                            */
/* ------------------------------------------------------------------ */

// 现签状态（按账号指纹存，落在状态文件顶层 state.mint 里）：
//   count / lastTs 按「北京日期」重置（每日 3 次上限）；blockedUntil 是绝对时间戳，跨日保留（214103 要静默 24h）。
// day 字段就是重置依据，纯函数、便于自检。
function mintState(state, key, today = ymdShanghai()) {
  const holder = state && typeof state === 'object' ? state : {};
  if (!holder.mint || typeof holder.mint !== 'object') holder.mint = {};
  let ms = holder.mint[key];
  if (!ms || typeof ms !== 'object') {
    ms = holder.mint[key] = { day: today, lastTs: 0, count: 0, blockedUntil: 0, blockedCode: '' };
  }
  if (ms.day !== today) {
    ms.day = today;
    ms.count = 0;
    ms.lastTs = 0;
  }
  return ms;
}

// 静默闸门（纯函数，便于自检）：blocked=true 表示仍在静默期内；
// cleared=true 表示清掉了一条「该码已不再静默」的历史记录。
function mintBlockGate(ms, now) {
  if (!(ms.blockedUntil > now)) return { blocked: false, cleared: false };
  if (MINT_RISK_SILENCE_SEC[ms.blockedCode]) return { blocked: true, cleared: false };
  const clearedCode = ms.blockedCode;
  ms.blockedUntil = 0;
  ms.blockedCode = '';
  return { blocked: false, cleared: true, clearedCode };
}

// 现签一张 App 网关会话，返回 { uid, ticket }
// 三道闸门（对齐 qwhd 实测风控阈值）：最小间隔 600s、每日 3 次、静默码；
// 瞬时故障就地重试 3 次（3s/8s），全失败则回滚当天配额（假故障不该吃掉次数）。
async function mintAppSession(account, cfg, deps = {}) {
  const tpl = account.mint;
  // 与 parseAccounts 同一道闸：宁可本地报配置问题，也不要白打一次 autoLogin（会吃限额/碰风控）
  if (!tpl || !str(tpl.xk) || !tpl.reqBody || typeof tpl.reqBody !== 'object' || !str(tpl.reqBody.cellNum)) {
    throw new Qd7Error('config_missing', '缺少完整的 autoLogin 模板（账号的 mint 需含 xk 与 reqBody.cellNum）');
  }
  const today = ymdShanghai();
  const ms = mintState(deps.state, account.fp, today);
  const now = Math.floor(Date.now() / 1000);
  const gate = mintBlockGate(ms, now);
  if (gate.blocked) {
    throw new Qd7Error('mint_throttle',
      `现签静默中（${safeCode(ms.blockedCode)}，剩余 ${Math.ceil((ms.blockedUntil - now) / 60)} 分钟）`);
  }
  if (gate.cleared) {
    log(`状态文件里有一条过期的静默记录（code=${safeCode(gate.clearedCode)}），已自动清除`);
  }
  if (now - ms.lastTs < MINT_MIN_INTERVAL_SEC) {
    throw new Qd7Error('mint_throttle', `距上次现签不足 ${MINT_MIN_INTERVAL_SEC / 60} 分钟，本轮跳过`);
  }
  if (ms.count >= MINT_MAX_PER_DAY) {
    throw new Qd7Error('mint_throttle', `今日现签已达上限 ${MINT_MAX_PER_DAY} 次`);
  }

  const prevLastTs = ms.lastTs;
  const prevCount = ms.count;
  ms.count += 1;   // 整轮只计一次（瞬时重试不额外消耗当天配额）
  let lastFail = '';

  const request = deps.request || transport;
  const sleepFn = deps.sleep || sleep;

  for (let attempt = 0; attempt <= MINT_TRANSIENT_RETRY_SEC.length; attempt += 1) {
    if (attempt > 0) {
      const waitSec = MINT_TRANSIENT_RETRY_SEC[attempt - 1];
      logWarn(`⚠️ 现签瞬时故障（${lastFail}），${waitSec}s 后重试（第 ${attempt + 1}/${MINT_TRANSIENT_RETRY_SEC.length + 1} 次）`);
      await sleepFn(waitSec * 1000);
    }

    const ts = String(Date.now());
    const nonce = String(Math.floor(10000000 + Math.random() * 90000000));
    const plain = JSON.stringify(tpl);
    const body = aesEncryptB64(MINT_KEY_REQ, MINT_IV, plain);
    const xToken = aesEncryptB64(MINT_TOK_KEY, MINT_TOK_IV, `${tpl.xk}_${MINT_PATH}_${ts}_${nonce}`);
    // xs 签的是**原始明文字节**：JSON.parse 再 stringify 会把 \/ 变成 /，签名立刻对不上
    const xs = md5hex(`${MINT_URL}_${plain}_Leadeon/SecurityOrganization`);
    const jsid = crypto.randomUUID();
    const xSign = md5hex(`${xToken}_${ts}_${nonce}_${jsid}`);
    ms.lastTs = now;

    let res;
    try {
      res = await request({
        method: 'POST',
        url: MINT_URL,
        path: MINT_PATH,
        timeoutMs: cfg.timeoutMs,
        // client.app.coc.10086.cn 要求 legacy renegotiation
        secureOptions: crypto.constants.SSL_OP_LEGACY_SERVER_CONNECT,
        headers: {
          'content-type': 'application/Json',
          'x-qen': '14',            // 漏了直接 403
          xs,
          'x-sign': xSign,
          'x-nonce': nonce,
          'x-time': ts,
          'x-token': xToken,
          'user-agent': MINT_UA,
          cookie: `JSESSIONID=${jsid}; UID=mhrz${crypto.randomBytes(16).toString('hex')}; Comment=SessionServer-unity`,
        },
        body,
      });
    } catch (e) {
      // 连接级失败也归瞬时（与「没拿到 cookie」同类：都没有服务端拒绝码）
      lastFail = e && e.code ? String(e.code) : (e && e.message ? String(e.message) : '网络失败');
      continue;
    }

    let retCode = '';
    let retDesc = '';
    try {
      const j = JSON.parse(aesDecryptB64(MINT_KEY_RESP, MINT_IV,
        String((res && res.text) || '').replace(/[^A-Za-z0-9+/=]/g, '')));
      retCode = String(j.retCode || '');
      retDesc = String(j.retDesc || '');
    } catch { /* 解不开就只靠 Set-Cookie 判断 */ }

    if (retCode && retCode !== '000000') {
      // 服务端明确拒绝码：分类是确定的，不重试
      const silence = MINT_RISK_SILENCE_SEC[retCode];
      if (silence) {
        ms.blockedUntil = now + silence;
        ms.blockedCode = retCode;
        throw new Qd7Error('mint_throttle',
          `现签被风控限频（retCode=${retCode}），静默 ${Math.round(silence / 60)} 分钟`);
      }
      if (MINT_CLOSED_CODES.has(retCode)) {
        throw new Qd7Error('mint_closed', `${MINT_EXTERNAL_HINT[retCode]}（retCode=${retCode}）`);
      }
      if (MINT_NETWORK_CODES.has(retCode)) {
        throw new Qd7Error('mint_network', `${MINT_EXTERNAL_HINT[retCode]}（retCode=${retCode}）`);
      }
      throw new Qd7Error('credential', `现签失败 retCode=${safeCode(retCode)}(${safeCode(retDesc)})`);
    }

    const setCookie = ((res && res.setCookies) || []).find((x) => /JSESSIONID=/.test(x)) || '';
    const uid = extractUid(res && res.setCookies);
    if (uid) {
      const ticket = (/(?:^|;\s*)ticketID=([^;]+)/.exec(setCookie) || [])[1] || '?';
      log(`✅ 现签成功（ticketID=${ticket}，今日第 ${ms.count} 次）`);
      return { uid, ticket };
    }

    // 没有会话又没给拒绝码 —— 只可能是网关/网络抖动，重试
    lastFail = `HTTP ${num(res && res.httpStatus, 0)}${retCode ? `, retCode=${retCode}` : ''}`;
  }

  // 全部尝试都没成功：回滚限频计数（不是账号问题，不该耗尽当天次数）
  ms.count = prevCount;
  ms.lastTs = prevLastTs;
  throw new Qd7Error('mint_transient', `通信网关暂时不可用（${lastFail}）`);
}

/* ------------------------------------------------------------------ */
/* [1] 换票：现签 / 旧 blob 重放 / 配置 token → User-Token              */
/* ------------------------------------------------------------------ */

// loginCheck 请求体：{uid, verifyType:3}。恰好两个字段；AES 密钥 16 字符（AES-128）。
function buildLoginCheckBody(uid) {
  const key = crypto.randomBytes(8).toString('hex');
  return {
    key,
    cocEnContent: aesEcbEncryptB64(key, JSON.stringify({ uid, verifyType: LOGIN_VERIFY_TYPE })),
  };
}

async function postLoginCheck(extraHeaders, bodyObj, cfg, deps = {}) {
  const headers = {
    'content-type': 'application/json;charset=UTF-8',
    accept: '*/*',
    origin: ORIGIN,
    referer: cfg.referer || REFERER,
    'user-agent': UA,
    'coc-en-version': LOGIN_EN_VERSION,
    ...extraHeaders,
  };
  const out = await rawPost(`${ORIGIN}${LOGIN_PATH}`, headers, bodyObj, cfg, deps, { path: LOGIN_PATH });
  if (!out.json) {
    throw new Qd7Error('schema_changed', `loginCheck 返回不是 JSON（长度 ${out.text.length}）`);
  }
  const code = String(out.json.code ?? '');
  // loginCheck 的输入只有「本次凭据」—— 任何非 0 业务码都只能靠用户侧动作解决
  // （实测：cocEnContent 被截断 / 不带 coc-aurora / uid 不对 都回非 0）。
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
  };
}

// 现签拿到的 UID → loginCheck(verifyType=3) → User-Token
async function exchangeUidForToken(uid, cfg, deps = {}) {
  const { key, cocEnContent } = buildLoginCheckBody(uid);
  return postLoginCheck({
    'coc-aurora': rsaEncryptB64(LOGIN_PUB_KEY, key),
    'coc-aurora-v': '2',
  }, { cocEnContent }, cfg, deps);
}

async function mintSession(account, cfg, deps = {}) {
  // 优先级：mint 模板（现签）> 旧 blob 重放 > 配置里的 token
  if (account.mint) {
    const { uid } = await mintAppSession(account, cfg, deps);
    log('🔑 用现签的 UID 换取 User-Token（loginCheck verifyType=3）');
    return { ...(await exchangeUidForToken(uid, cfg, deps)), source: 'mint' };
  }

  if (account.cocEnContent) {
    log('使用配置里的旧换票 blob 重放（实测约 24 小时失效，建议改用 mint 模板）');
    const session = await postLoginCheck({
      'coc-aurora': account.cocAurora,
      'coc-aurora-v': '2',
      'coc-en-version': account.cocEnVersion || LOGIN_EN_VERSION,
    }, { cocEnContent: account.cocEnContent }, cfg, deps);
    return { ...session, source: 'blob' };
  }

  if (account.token) {
    log('使用配置里的 User-Token（调试用，30 分钟寿命）');
    return {
      token: account.token,
      provinceCode: account.provinceCode,
      cityCode: '',
      maskedMobile: account.maskedMobile,
      userId: '',
      source: 'config',
    };
  }

  // parseAccounts 已过滤过这种账号，走到这里说明上游漏了校验：显式报配置问题，不造请求
  throw new Qd7Error('config_missing', '账号既没有 mint 模板，也没有 cocEnContent / token');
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
/* [4] 打卡：templatePrize（明文，无 WASM / 无 deviceToken）            */
/* ------------------------------------------------------------------ */

// 打卡请求体（2026-12-02 实测契约，见文件头「为什么打卡改走 templatePrize」）。
// 恰好 3 个字段：多一个 deviceToken / 少一个 jsonExtParam 都会变成 code=50 或无效打卡。
function buildClockInBody(activityId) {
  return {
    activityId,
    touchCode: TOUCH_CODE,
    jsonExtParam: JSON.stringify({ touchCode: TOUCH_CODE }),
  };
}

// 发一次打卡写请求。**不在这块判成功**：成功只由 verifyClockIn 的服务端状态定稿。
// 这里只把「明确的凭证类/外部类」抛出去，其余（含幂等码、业务码）写回调处，
// 让它带着真实的返回码去做复核 —— 与 spec/error-handling.md「写接口空转」一致。
async function submitClockIn(session, cfg, activityId, deps = {}) {
  const out = await apiPost(session, cfg, TEMPLATE_PRIZE_PATH, buildClockInBody(activityId), deps);
  const code = String(out.json.code ?? '');
  const kind = classifyApiCode(code);
  log(`打卡(templatePrize) 返回 code=${code}${str(out.json.message) ? `(${str(out.json.message)})` : ''}`);
  if (kind === 'bug') {
    // code=300 = 服务端 RSA 解密 AES 密钥失败。打卡走的是**明文** templatePrize（不带 coc-aurora），
    // 所以它已经不是「头写错」而是脚本/网关异常 —— 属 bug，不是用户能修的东西。
    throw new Qd7Error('bug', `打卡返回 code=${code}（RSA 解密 AES 密钥失败，本接口不传 coc-aurora）`);
  }
  if (kind === 'cred') throw credentialError('templatePrize(打卡)', code, out.json.message);
  if (kind === 'external') throw new Qd7Error('external', `打卡被限流(code=${code})`);
  // 返回给调用方的 kind 用**打卡专属**分类（0/1000007038/1000006006 = ok，1000007034 = done）：
  // 复核显示今天仍未打卡时，clockInFailureText 要靠它区分「幂等回执」与「真未生效」。
  // ⚠️ 必须真的走 classifyClockInCode，否则自检里那几条断言测的是一份没人用的函数。
  return { code, kind: classifyClockInCode(code), message: str(out.json.message) };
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

// 复核显示今天仍未打卡时，把服务端返回码翻译成可行动文案
function clockInFailureText(attempt) {
  const code = safeCode(attempt && attempt.code);
  if (attempt && CODE_NOT_ELIGIBLE.has(String(attempt.code ?? ''))) {
    return `打卡被拒(code=${code})：不符合网龄活动参与条件，请确认该账号的网龄等级（V4-V5 走另一套活动）`;
  }
  if (attempt && attempt.kind === 'done') {
    return `打卡提示(code=${code})为「当日已签到」，但复核仍显示今天未打卡，服务端状态不一致`;
  }
  return `打卡未生效（code=${code}），服务端仍显示今天未打卡`;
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
  // shareTaskDone：今天还没做分享任务时为 false（字符串 'false' 也一并认）
  const rawShare = data.shareTaskDone;
  const shareTaskDone = rawShare === true || rawShare === 'true' ? true
    : rawShare === false || rawShare === 'false' ? false
      : null;
  return { remain, monthRemain: numOrNull(data.monthRemainNum), shareTaskDone };
}

// 每日分享任务（做完 +1 次抽奖）。失败**不得**影响主流程：只记 ⚠️，照旧按现有次数抽。
async function completeShareTask(session, cfg, deps = {}) {
  const out = await apiPost(session, cfg, TASK_PATH, {
    activityId: ACT_DRAW,
    taskId: SHARE_TASK_ID,
    extParam: { touchCode: TOUCH_CODE },
  }, deps);
  const code = String(out.json.code ?? '');
  if (code !== CODE_OK) {
    return { ok: false, code, kind: classifyApiCode(code), message: str(out.json.message) };
  }
  return { ok: true, code, kind: 'ok', message: str(out.json.message) };
}

async function runDraws(session, cfg, deps = {}) {
  const sleepFn = deps.sleep || sleep;
  const warnings = [];
  let { remain, shareTaskDone } = await queryDrawNum(session, cfg, deps);

  // 服务端明确说分享任务还没做 → 补一次，然后**重查**真实剩余次数（不自己 +1，以服务端为准）
  if (shareTaskDone === false) {
    try {
      const share = await completeShareTask(session, cfg, deps);
      if (share.ok) {
        const after = await queryDrawNum(session, cfg, deps);
        log(`分享任务已完成，抽奖次数 ${remain} → ${after.remain}`);
        remain = after.remain;
      } else {
        const msg = `分享任务未完成(code=${safeCode(share.code)})，本次按现有次数抽奖`;
        warnings.push(msg);
        logWarn(`⚠️ ${msg}`);
      }
    } catch (e) {
      const safe = noticeSafe(e && e.message ? e.message : String(e));
      warnings.push(`分享任务请求失败，本次按现有次数抽奖`);
      logWarn(`⚠️ 分享任务请求失败（${safe}），本次按现有次数抽奖`);
    }
  }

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
  return { remain, count, prizes, done, warnings };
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
    // 本期 7 天已打满（前置判据命中）或服务端回 1000007032（返回码兜底命中）。
    // 两者都把本期视为「已无待办」：ok=true、退出码 0、跳过抽奖。
    periodEnded: false,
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

  // [1] 换票（mint 现签 > 旧 blob 重放 > 配置 token）
  let session;
  try {
    session = await mintSession(account, cfg, deps);
  } catch (e) {
    if (e instanceof Qd7Error && e.type === 'credential') {
      logErr(`${tag} ❌ 换票失败: ${e.message}`);
      reporter.invalid.push(`${tag} 换票失败`);
      reporter.lines.push(`❌ 换票失败（${noticeSafe(e.message)}）`);
      return reporter;
    }
    // mint_throttle / mint_transient / mint_closed / mint_network / network
    // 全是外部依赖问题：不进 errors（不改退出码）、不推失效提醒 Bot
    if (e instanceof Qd7Error && isExternalType(e.type)) {
      logWarn(`${tag} ⚠️ 换票未完成: ${e.message}`);
      reporter.external.push(noticeSafe(e.message));
      reporter.lines.push(`⚠️ 换票未完成: ${noticeSafe(e.message)}`);
      const howto = mintHowto(e.type);
      if (howto) reporter.lines.push(`   ${howto}`);
      return reporter;
    }
    // config_missing：单账号配置不完整不能拖垮整轮（其它账号仍要跑完）
    if (e instanceof Qd7Error && e.type === 'config_missing') {
      logErr(`${tag} ❌ ${e.message}`);
      reporter.errors.push(noticeSafe(e.message));
      reporter.lines.push(`❌ ${noticeSafe(e.message)}`);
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
    } else if (!cfg.clockIn) {
      // 用户显式关掉了打卡（QD7_CLOCKIN=0）：这是「跳过」，不是失败。
      // ⚠️ 必须排在 isPeriodComplete 之前：QD7_CLOCKIN=0 表示用户主动不签到，
      //    即使 clockInDateList 已满 7 条也不得走 periodEnded 分支把 signed 置 true
      //    —— 那是没签过的事实造假（见 spec/error-handling.md「状态位不是动作证据」）。
      reporter.skippedClockIn = true;
      reporter.warnings.push('已按 QD7_CLOCKIN=0 跳过打卡');
      reporter.lines.push('⏭️ 已按 QD7_CLOCKIN=0 跳过打卡');
    } else if (isPeriodComplete(before.list)) {
      // 本期已满 7 天：服务端会拒绝继续打卡（code=1000007032），别再发注定被拒的写请求。
      // 抽奖与打卡同属「7日打卡三期」生命周期，周期结束一并跳过（假设：夺宝同期结束）；
      // 抽奖跳过的唯一控制点在下方 [6] 的 periodEnded gate（这里只置 periodEnded，不置 drawDone）。
      reporter.periodEnded = true;
      reporter.signed = true;
      reporter.signedDays = before.days;
      log(`${tag} ✅ 本期 ${WEEK_TARGET_DAYS} 天打卡已满（第 ${before.days} 天 / 共 ${WEEK_TARGET_DAYS} 天），不发写请求，抽奖同期结束`);
      reporter.lines.push(`✅ 本期 ${WEEK_TARGET_DAYS} 天打卡已满（第 ${before.days} 天 / 共 ${WEEK_TARGET_DAYS} 天），无需再打卡`);
      reporter.lines.push('⏭️ 本期抽奖随打卡周期一并结束，下一期自动恢复');
    } else {
      // [4] 打卡：templatePrize（明文，无 WASM / 无 deviceToken）
      const attempt = await submitClockIn(session, cfg, activityId, deps);
      const codeText = `code=${safeCode(attempt.code)}${attempt.kind === 'done' ? '(当日已签到)' : ''}`;

      if (attempt.kind === 'ended') {
        // 返回码兜底：前置判据没拦住（例如服务端已重置 list 但仍拒绝旧周期）时，
        // 「签到周期已结束」仍是正常终态 —— 不得进入 clockInFailureText、不得抛 business。
        // ⚠️ 必须在 verifyClockIn **之前**判定：服务端已明示终态，无需再复核
        //    （既省一次注定读不到今天的查询，也避免该查询抛 credential 把终态误覆盖成失败）。
        // 抽奖跳过的唯一控制点在下方 [6] 的 periodEnded gate（这里只置 periodEnded，不置 drawDone）。
        reporter.periodEnded = true;
        reporter.signed = true;
        reporter.signedDays = before.days;
        log(`${tag} ✅ 本期打卡周期已结束（code=${safeCode(attempt.code)}），无需操作，抽奖同期结束`);
        reporter.lines.push(`✅ 本期打卡周期已结束（返回码 code=${safeCode(attempt.code)}），无需操作`);
        reporter.lines.push('⏭️ 本期抽奖随打卡周期一并结束，下一期自动恢复');
      } else {
        // [5] 复核：只认服务端状态
        const verify = await verifyClockIn(session, cfg, activityId, today, deps);
        if (verify.signed === true) {
          reporter.signed = true;
          reporter.signedDays = verify.days;
          log(`${tag} ✅ 打卡生效（返回码 ${codeText}，复核第 ${verify.days} 天）`);
          reporter.lines.push(`✅ 今日打卡成功（第 ${verify.days} 天 / 共 ${WEEK_TARGET_DAYS} 天；返回码 ${codeText}）`);
          if (attempt.kind === 'ok') {
            reporter.lines.push('🎁 打卡奖励已随打卡下发（服务端未回具体券名）');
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
          throw new Qd7Error('business', clockInFailureText(attempt));
        }
      }
    }

    // [6] 抽奖
    // 打卡周期已结束 ⇒ 同期的夺宝也结束：跳过整个抽奖段（零请求），不给返回码再制造失败。
    // ⚠️ 抽奖跳过的**唯一**控制点：两条 periodEnded 分支都不再各自置 drawDone，
    //    回退只需删掉这个 gate（去掉后抽奖恢复、打卡结论不变）—— 避免分散在多处回退漏改。
    if (reporter.periodEnded) {
      reporter.drawDone = true;
      // 文案已在上面两条分支各自补上（含 ⏭️ 说明），这里不再重复追加
    } else if (!cfg.draw) {
      reporter.lines.push('⏭️ 已按 QD7_DRAW=0 跳过抽奖');
      reporter.drawDone = true;
    } else {
      try {
        const draws = await runDraws(session, cfg, deps);
        reporter.draws = draws.prizes.length;
        reporter.drawDone = draws.done;
        for (const w of draws.warnings || []) reporter.warnings.push(w);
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
      logErr(`${tag} ❌ 登录态已失效: ${e.message}`);
      reporter.invalid.push(`${tag} 登录态已失效`);
      // 30 分钟寿命的 User-Token 中途过期也会走到这里：下一轮会自动现签重试
      reporter.lines.push('❌ 登录态已失效（会话 30 分钟有效，下一轮会自动现签重试）');
    } else if (e instanceof Qd7Error && isExternalType(e.type)) {
      logWarn(`${tag} ⚠️ ${e.message}`);
      reporter.external.push(noticeSafe(e.message));
      reporter.lines.push(`⚠️ ${noticeSafe(e.message)}`);
      const howto = mintHowto(e.type);
      if (howto) reporter.lines.push(`   ${howto}`);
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
  return { version: 1, date: today, accounts: {}, mint: {} };
}

// 注意：跨日时 accounts（业务结论 + notified 节流）清空，但 **mint 保留** ——
// 现签的 count/lastTs 由 mintState 里的 day 字段自己按日重置，
// 而 blockedUntil 是绝对时间戳（214103 要静默 24 小时，不应被午夜重置清掉）。
function loadState(file, today = ymdShanghai()) {
  try {
    const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (obj && typeof obj === 'object') {
      const mint = (obj.mint && typeof obj.mint === 'object') ? obj.mint : {};
      if (obj.date === today && obj.accounts && typeof obj.accounts === 'object') {
        return { version: 1, date: today, accounts: obj.accounts, mint };
      }
      return { ...emptyState(today), mint };
    }
  } catch { /* 文件不存在/损坏 → 空状态 */ }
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
// 「跳过打卡」（QD7_CLOCKIN=0）不算完成 —— 否则调试模式会把自己记成「今天已签」。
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
  // 只作可观测性：让日志/排查时能一眼看出「今天为什么没打卡」。
  // **不参与任何判定**（isDayComplete 只看 signed && drawDone），避免变成「永久停用」式的状态泄漏。
  // 跨日清理沿用现有机制：accounts 整体按日期清空，新周期自动恢复。
  if (reporter.periodEnded) entry.periodEnded = true;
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
    ? `⚠️ 有 ${invalid.length} 个账号需要重新登录（换票失败）`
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
      // 凭证类自有文案：必须覆盖「已失效」「重新登录」并点名变量（不过 noticeSafe）。
      // 但**不再**说「重新抓换票 blob」——blob 已不是推荐配置，现签模板才是。
      lines.push('  ❌ 换票失败：登录态已失效，请重新登录「中国移动」App 后更新 QD7_ACCOUNTS 里该账号的凭据'
        + '（推荐 "mint" 现签模板，过渡期仍可用旧的换票 blob）');
      for (const h of MINT_HOWTO) lines.push(h);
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
  if (str(process.env.QD7_CLOCKIN_MODE)) {
    logWarn('⚠️ QD7_CLOCKIN_MODE 已废弃（打卡改走 templatePrize，不再有策略选择）；'
      + '如需关闭打卡请改设 QD7_CLOCKIN=0');
  }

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
    // deps.state：现签限频状态落在状态文件顶层 state.mint（按账号指纹存，不落明文凭证）
    reporters.push(await runAccount(pending[i].account, pending[i].index, cfg, { state }));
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

  // 1) 凭证类失败：该进失效提醒 Bot（文案已自洽：标题与正文都指向重新登录 App 更新 mint 模板）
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
    // 旧配置里的 clockIn 字段已废弃：忽略而不报错（面板无需改就能升级）
    check('parse-legacy-clockin-ignored', p6.accounts.length, 1);
    check('parse-legacy-clockin-problems', p6.problems.length, 0);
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

    // 2.1) 新格式 mint（推荐）与优先级 mint > cocEnContent > token
    const mintJson = (n, extra = {}) => JSON.stringify({
      mint: { xk: `FakeXk${n}`, tel: 'fake-tel', reqBody: { cellNum: `FakeCellNum${n}` } },
      label: `账号${n}`,
      ...extra,
    });
    const pm1 = parseAccounts(`${mintJson(1)}&${acc(2)}&${mintJson(1)}`);
    check('parse-mint-count', pm1.accounts.length, 2);
    check('parse-mint-order', pm1.accounts.map((a) => a.label), ['账号1', '账号2']);
    check('parse-mint-source', pm1.accounts[0].source, 'mint');
    check('parse-blob-source', pm1.accounts[1].source, 'blob');
    const pm2 = parseAccounts(JSON.stringify({ mint: { xk: 'x', reqBody: { cellNum: 'c' } }, cocEnContent: 'y', cocAurora: 'z', label: 'a' }));
    check('parse-priority-mint', pm2.accounts[0].source, 'mint');
    const pm3 = parseAccounts(JSON.stringify({ cocEnContent: 'y', cocAurora: 'z', token: `000_${'a'.repeat(32)}`, label: 'a' }));
    check('parse-priority-blob', pm3.accounts[0].source, 'blob');
    const pm4 = parseAccounts(JSON.stringify({ mint: { tel: 'x' }, label: 'a' }));
    check('parse-mint-needs-xk', pm4.problems.length === 1 && pm4.problems[0].includes('xk'), true);
    // 少了 reqBody.cellNum 必须在**本地**就拦住：否则会真发一次 autoLogin（白吃当天 3 次额度）
    const pm4b = parseAccounts(JSON.stringify({ mint: { xk: 'x' }, label: 'a' }));
    check('parse-mint-needs-cellnum', pm4b.problems.length === 1 && pm4b.problems[0].includes('cellNum'), true);
    check('parse-mint-needs-cellnum-no-accounts', pm4b.accounts.length, 0);
    const pm5 = parseAccounts(JSON.stringify({ mint: 'not-an-object', label: 'a' }));
    check('parse-mint-not-object', pm5.problems.length, 1);
    // 多账号保序去重的键=指纹，不得落明文凭证
    check('parse-mint-fp-no-plaintext', /^[0-9a-f]{12}$/.test(pm1.accounts[0].fp), true);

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

    // 5) 打卡返回码（templatePrize @ 打卡活动）
    check('clockin-0', classifyClockInCode('0'), 'ok');
    check('clockin-1000007038', classifyClockInCode('1000007038'), 'ok');
    check('clockin-1000006006', classifyClockInCode('1000006006'), 'ok');
    check('clockin-1000007034', classifyClockInCode('1000007034'), 'done');
    check('clockin-1000007074', classifyClockInCode('1000007074'), 'business');
    check('clockin-10', classifyClockInCode('10'), 'business');

    // 6) 业务码分类（三档互不重叠）
    check('api-0', classifyApiCode('0'), 'ok');
    check('api-40', classifyApiCode('40'), 'cred');
    check('api-0110508104', classifyApiCode('0110508104'), 'cred');
    check('api-300', classifyApiCode('300'), 'bug');
    check('api-50', classifyApiCode('50'), 'param');
    check('api-203', classifyApiCode('203'), 'external');
    check('api-1000007041', classifyApiCode('1000007041'), 'done');
    check('api-1000007034', classifyApiCode('1000007034'), 'done');
    check('api-1000007074', classifyApiCode('1000007074'), 'business');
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
      // 现签模板里的两份凭证：xk（签名盐）与 cellNum（App 内 RSA 加密的手机号）。
      // ⚠️ xk 夹具故意不用 80 hex —— 那样会被 `[0-9a-f]{64,}` 兜底规则盖住，
      //    删掉 SECRET_KEYS 里的 'xk' 自检照样全绿（等于这条防护没被测到）。
      '{"xk":"FakeXkShape0123456789"}',
      'xk=FakeXkShape0123456789',
      '"cellNum":"rXpa1E90tXOR+AAA/BBBB=="',
      'cellNum: rXpa1E90tXOR+AAA/BBBB==',
      // App 网关会话 UID：有 key 与裸值两种形态（拿它可以顶掉别的会话）
      'UID=mhrz00112233445566778899aabbcc',
      'naked mhrz00112233445566778899aabbcc here',
    ];
    for (const raw of leaked) {
      const out = redactLog(raw);
      check(`redact:${raw.slice(0, 16)}`,
        /0123456789abcdef|AAAABBBBCCCC|rXpa1E90tXOR|FakeXkShape|mhrz00112233/.test(out), false);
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

    // 10) 打卡请求体：templatePrize 明文，**恰好 3 个字段**
    //     （变异：多加一个 deviceToken 必然转红）
    const cfg = {
      clockIn: true, draw: true, push: false, timeoutMs: 1000,
      gapMs: 0, drawGapMs: 0, maxDraws: DAILY_DRAW_LIMIT,
      stateFile: path.join(require('node:os').tmpdir(), 'qd7-selfcheck-unused.json'),
      referer: REFERER,
    };
    const fakeAccount = {
      fp: 'fakefp000001',
      label: '账号1',
      source: 'blob',
      mint: null,
      cocEnContent: 'FakeCipherBody',
      cocAurora: 'FakeAurora',
      cocEnVersion: LOGIN_EN_VERSION,
      token: '',
      provinceCode: '571',
      maskedMobile: '138****0001',
    };
    const clockBody = buildClockInBody(ACT_NON_V45);
    check('clock-body-keys', Object.keys(clockBody).sort(), ['activityId', 'jsonExtParam', 'touchCode']);
    check('clock-body-activity', clockBody.activityId, ACT_NON_V45);
    check('clock-body-touch', clockBody.touchCode, TOUCH_CODE);
    check('clock-body-extparam-type', typeof clockBody.jsonExtParam, 'string');
    check('clock-body-extparam', JSON.parse(clockBody.jsonExtParam).touchCode, TOUCH_CODE);
    check('clock-body-draw-id', buildClockInBody(ACT_DRAW).activityId, ACT_DRAW);
    // 失败文案要能区分「不符合网龄条件」与一般「未生效」
    checkTrue('clock-fail-not-eligible', clockInFailureText({ code: '1000007074', kind: 'business' }).includes('网龄'));
    checkTrue('clock-fail-other', clockInFailureText({ code: '500', kind: 'business' }).includes('未生效'));

    // 10.1) 换票请求体：恰好 {uid, verifyType:3}，AES-128-ECB，密钥 16 字符
    const lc = buildLoginCheckBody('mhrz00112233445566778899aabbcc');
    check('lc-key-len', Buffer.byteLength(lc.key, 'utf8'), 16);
    const lcPlain = JSON.parse(aesEcbDecryptB64(lc.key, lc.cocEnContent));
    check('lc-uid', lcPlain.uid, 'mhrz00112233445566778899aabbcc');
    check('lc-keys', Object.keys(lcPlain).sort(), ['uid', 'verifyType']);
    check('lc-verify-type', lcPlain.verifyType, 3);
    check('login-verify-type-const', LOGIN_VERIFY_TYPE, 3);

    // 10.2) RSA 公钥加密往返（用现生成的密钥对验证 PKCS#1 + base64，不碰真公钥）
    const kp = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pubB64 = kp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const encKey = rsaEncryptB64(pubB64, lc.key);
    check('rsa-roundtrip', crypto.privateDecrypt({
      key: kp.privateKey, padding: crypto.constants.RSA_PKCS1_PADDING,
    }, Buffer.from(encKey, 'base64')).toString('utf8'), lc.key);

    // 10.3) UID 抽取（App 网关 Set-Cookie → mhrz…）
    check('uid-extract', extractUid(['JSESSIONID=x; UID=mhrz00112233445566778899aabbcc; ticketID=POD9; Secure']),
      'mhrz00112233445566778899aabbcc');
    check('uid-extract-missing', extractUid(['JSESSIONID=x']), '');
    check('uid-extract-bad', extractUid(['UID=not-a-uid']), '');

    // 11) 现签三道闸门 + 风控码表（纯函数）
    const now0 = 1796000000;
    check('gate-open', mintBlockGate({ blockedUntil: 0, blockedCode: '' }, now0).blocked, false);
    check('gate-risk-blocked', mintBlockGate({ blockedUntil: now0 + 60, blockedCode: '214103' }, now0).blocked, true);
    check('gate-expired', mintBlockGate({ blockedUntil: now0 - 1, blockedCode: '214103' }, now0).blocked, false);
    const staleMs = { blockedUntil: now0 + 60, blockedCode: '213245' };
    const cleared = mintBlockGate(staleMs, now0);
    check('gate-legacy-cleared', [cleared.blocked, cleared.cleared], [false, true]);
    check('gate-legacy-cleared-ms', [staleMs.blockedUntil, staleMs.blockedCode], [0, '']);
    check('risk-silence-233031', MINT_RISK_SILENCE_SEC['233031'], 600);
    check('risk-silence-214100', MINT_RISK_SILENCE_SEC['214100'], 7200);
    check('risk-silence-214103', MINT_RISK_SILENCE_SEC['214103'], 86400);
    check('risk-not-closed', MINT_CLOSED_CODES.has('214103'), false);
    check('mint-closed-set', MINT_CLOSED_CODES.has('213245'), true);
    check('mint-network-set', MINT_NETWORK_CODES.has('110001'), true);
    check('mint-retries', MINT_TRANSIENT_RETRY_SEC, [3, 8]);
    check('transient-howto-clean', matchesAlertRouting(MINT_TRANSIENT_HOWTO), false);
    check('throttle-howto-clean', matchesAlertRouting(MINT_THROTTLE_HOWTO), false);
    check('external-howto-clean', matchesAlertRouting(MINT_EXTERNAL_HOWTO), false);
    // 配额按北京日期重置；静默（绝对时间戳）跨日保留
    const stMint = {};
    const msA = mintState(stMint, 'fpA', '20261201');
    msA.count = 2;
    msA.lastTs = now0;
    check('mint-state-persist', [msA.count, msA.lastTs], [2, now0]);
    const msB = mintState(stMint, 'fpA', '20261202');
    check('mint-state-day-reset', [msB.count, msB.lastTs], [0, 0]);
    msB.blockedUntil = now0 + 3600;
    check('mint-state-keep-block', mintState(stMint, 'fpA', '20261203').blockedUntil, now0 + 3600);
    check('mint-state-key-is-fp', Object.keys(stMint.mint), ['fpA']);

    // 11.1) 不完整的 mint 模板（缺 reqBody.cellNum）→ 本地 config_missing，一次 autoLogin 都不发
    const incompleteCalls = [];
    let incompleteErr = null;
    try {
      await mintAppSession({ fp: 'fpIncomplete1', mint: { xk: 'FakeXkNoCell' } }, cfg, {
        state: {},
        request: async (req) => { incompleteCalls.push(req.path); throw new Error('不该发请求'); },
        sleep: () => {},
      });
    } catch (e) { incompleteErr = e; }
    check('mint-incomplete-type', incompleteErr && incompleteErr.type, 'config_missing');
    check('mint-incomplete-no-request', incompleteCalls.length, 0);

    // 11.2) 三道闸门在 mintAppSession 里真的拦住了（deps.request 被调用就说明没拦住）
    const gateCalls = [];
    const gateReq = async (req) => { gateCalls.push(req.path); throw new Error('闸门未拦住，发了请求'); };
    const mintAcc = {
      fp: 'fpgate000001', label: 'g', source: 'mint',
      mint: { xk: 'FakeXkForGate', reqBody: { cellNum: 'FakeCellNumGate' } }, cocEnContent: '', cocAurora: '', token: '',
    };
    const gateCase = async (patch) => {
      const st = {
        mint: {
          [mintAcc.fp]: {
            day: ymdShanghai(), lastTs: 0, count: 0, blockedUntil: 0, blockedCode: '', ...patch,
          },
        },
      };
      try {
        await mintAppSession(mintAcc, cfg, { state: st, request: gateReq, sleep: () => {} });
        return 'no-error';
      } catch (e) {
        return e instanceof Qd7Error ? e.type : `unexpected:${e && e.message}`;
      }
    };
    check('gate-interval', await gateCase({ lastTs: Math.floor(Date.now() / 1000), count: 1 }), 'mint_throttle');
    check('gate-daily-cap', await gateCase({ count: MINT_MAX_PER_DAY }), 'mint_throttle');
    check('gate-silence', await gateCase({
      blockedUntil: Math.floor(Date.now() / 1000) + 600, blockedCode: '214103',
    }), 'mint_throttle');
    check('gate-no-network', gateCalls.length, 0);   // 被闸门拦住时一次请求都不该发

    // 11.2) 网关瞬时故障：就地重试 3 次，全失败 → mint_transient 且**回滚**当天配额
    const transientCalls = [];
    const transientState = {};
    const reqTransient = async (req) => {
      transientCalls.push(req.path);
      return { httpStatus: 502, setCookies: [], text: '<html>bad gateway</html>' };
    };
    let transientErr = null;
    try {
      await mintAppSession(mintAcc, cfg, { state: transientState, request: reqTransient, sleep: () => {} });
    } catch (e) { transientErr = e; }
    check('transient-type', transientErr && transientErr.type, 'mint_transient');
    check('transient-attempts', transientCalls.length, 3);         // 1 次 + 2 次重试
    check('transient-rollback-count', transientState.mint[mintAcc.fp].count, 0);
    check('transient-rollback-lastts', transientState.mint[mintAcc.fp].lastTs, 0);

    // 11.2b) 现签请求的签名形状：逐项对齐 spec/qwhd-signin.md §5.2
    //        （xs 要用 URL + **原始明文** + 盐；x-token 是 xk_path_time_nonce；x-sign 绑定本次 JSESSIONID）
    const shapeReqs = [];
    const tplShape = { xk: 'FakeXkShape0001', tel: 'fake-tel', reqBody: { cellNum: 'FAKE_CELL_NUM' } };
    const reqShape = async (req) => {
      shapeReqs.push(req);
      if (req.path !== MINT_PATH) throw new Error(`现签形状夹具未覆盖: ${req.path}`);
      return {
        httpStatus: 200,
        setCookies: ['JSESSIONID=jsid-shape; UID=mhrz00112233445566778899aabbcc; ticketID=POD9; Secure'],
        text: aesEncryptB64(MINT_KEY_RESP, MINT_IV, JSON.stringify({ retCode: '000000', retDesc: '' })),
      };
    };
    const shapeOut = await mintAppSession({ fp: 'fpshape00001', mint: tplShape }, cfg,
      { state: {}, request: reqShape, sleep: () => {} });
    check('mint-shape-uid', shapeOut.uid, 'mhrz00112233445566778899aabbcc');
    const mh = shapeReqs[0].headers || {};
    check('mint-shape-xqen', mh['x-qen'], '14');            // 漏了直接 403
    check('mint-shape-ua', mh['user-agent'], MINT_UA);
    check('mint-shape-nonce8', /^\d{8}$/.test(String(mh['x-nonce'])), true);
    const plainShape = aesDecryptB64(MINT_KEY_REQ, MINT_IV, shapeReqs[0].body);
    check('mint-shape-body', plainShape, JSON.stringify(tplShape));
    check('mint-shape-token-plain', aesDecryptB64(MINT_TOK_KEY, MINT_TOK_IV, String(mh['x-token'])),
      `${tplShape.xk}_${MINT_PATH}_${mh['x-time']}_${mh['x-nonce']}`);
    check('mint-shape-xs', mh.xs, md5hex(`${MINT_URL}_${plainShape}_Leadeon/SecurityOrganization`));
    const shapeJsid = (/JSESSIONID=([^;]+)/.exec(String(mh.cookie || '')) || [])[1];
    check('mint-shape-cookie-jsid', Boolean(shapeJsid), true);
    check('mint-shape-sign', mh['x-sign'],
      md5hex(`${mh['x-token']}_${mh['x-time']}_${mh['x-nonce']}_${shapeJsid}`));
    check('mint-shape-no-coc-aurora', 'coc-aurora' in mh, false);   // 现签不带活动站那套头

    // 11.3) 缺少凭据的账号只失败自己，不抛到整轮外面
    const repNoCred = await runAccount({
      fp: 'fnocred00001', label: '空号', source: '', mint: null, cocEnContent: '', cocAurora: '', token: '',
    }, 0, { ...cfg, draw: false }, { request: gateReq, sleep: () => {} });
    check('no-cred-errors', repNoCred.errors.length, 1);
    check('no-cred-not-ok', repNoCred.ok, false);
    check('no-cred-no-request', gateCalls.length, 0);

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
      lines: ['❌ 换票失败（loginCheck 拒绝了本次登录）'],
      invalid: ['账号1 换票失败'], errors: [], external: [], warnings: [],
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
    // 现签限频状态必须**跨日保留**（accounts 清空，mint 不动）：214103 要静默 24 小时，
    // 若跟着 accounts 一起被午夜重置，风控码会在第二天立刻再打一次 autoLogin。
    const mintSnap = { f1: { day: '19700101', lastTs: 1796000000, count: 2, blockedUntil: 1796003600, blockedCode: '214103' } };
    fs.writeFileSync(tmpState, JSON.stringify({
      version: 1, date: '19700101', accounts: { f1: { signed: true, drawDone: true } }, mint: mintSnap,
    }));
    const rolled = loadState(tmpState, '20261201');
    check('state-rollover-clears-accounts', Object.keys(rolled.accounts).length, 0);
    check('state-rollover-keeps-mint-block', rolled.mint.f1.blockedUntil, 1796003600);
    check('state-rollover-keeps-mint-code', rolled.mint.f1.blockedCode, '214103');
    fs.writeFileSync(tmpState, JSON.stringify({ version: 1, date: '20261201', accounts: {}, mint: mintSnap }));
    check('state-same-day-keeps-mint', loadState(tmpState, '20261201').mint.f1.count, 2);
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

    // 14) 端到端夹具：换票(blob 兼容路径) → 网龄 → 查状态(空) → templatePrize 打卡 → 复核(已签) → 抽奖 → 订单
    //     打卡与抽奖现在共用一个接口，靠 body 里的 activityId 区分（夹具必须按真实协议分支）。
    const hits = [];
    const bodies = [];
    const route = (json) => ({ httpStatus: 200, text: JSON.stringify(json), setCookies: [] });
    const mkRequest = (overrides = {}) => async (req) => {
      hits.push(req.path);
      if (req.body) bodies.push({ path: req.path, body: JSON.parse(req.body) });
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
        case TEMPLATE_PRIZE_PATH: {
          const body = JSON.parse(req.body || '{}');
          if (body.activityId === ACT_DRAW) {
            return route({ code: '0', message: '成功', data: { skuCode: '999999999999', prizeId: '1', prizeCode: 'p1' } });
          }
          return route({ code: '0', message: '成功', data: { skuCode: null } });
        }
        case DRAW_NUM_PATH:
          return route({ code: '0', message: '成功', data: { dayRemainNum: 1, monthRemainNum: 60 } });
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
    check('e2e-hits', hits, [LOGIN_PATH, GROWTH_PATH, CLOCKIN_QUERY_PATH, TEMPLATE_PRIZE_PATH, CLOCKIN_QUERY_PATH, DRAW_NUM_PATH, TEMPLATE_PRIZE_PATH, ORDER_LIST_PATH]);
    // 打卡与抽奖的 body 形状（同一个接口，不同 activityId）
    const clockInBodySent = bodies.find((b) => b.path === TEMPLATE_PRIZE_PATH && b.body.activityId === ACT_NON_V45);
    const drawBodySent = bodies.find((b) => b.path === TEMPLATE_PRIZE_PATH && b.body.activityId === ACT_DRAW);
    check('e2e-clockin-body-keys', Object.keys(clockInBodySent.body).sort(), ['activityId', 'jsonExtParam', 'touchCode']);
    check('e2e-clockin-no-devicetoken', 'deviceToken' in clockInBodySent.body, false);
    check('e2e-draw-body-touch', drawBodySent.body.touchCode, TOUCH_CODE);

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
    const rep2 = await runAccount(fakeAccount, 0, cfg, { request: req2, sleep: () => {} });
    check('idem-no-template-prize', hits2.includes(TEMPLATE_PRIZE_PATH), false);   // 已签就不该再发写请求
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
      if (req.path === DRAW_NUM_PATH) return route({ code: '0', data: { dayRemainNum: 0 } });
      if (req.path === ORDER_LIST_PATH) return route({ code: '0', data: { total: 0, activityOrderDTO: {} } });
      throw new Error(`夹具未覆盖: ${req.path}`);
    };
    // 打卡返回非 0（例如旧的「领取失败」）但复核已签 → 仍判成功（只认服务端状态）
    const req3w = async (req) => {
      if (req.path === TEMPLATE_PRIZE_PATH) {
        hits3.push(req.path);
        return route({ code: '10', message: '领取失败！' });
      }
      return req3(req);
    };
    const rep3 = await runAccount(fakeAccount, 0, cfg, { request: req3w, sleep: () => {} });
    check('code10-but-signed-ok', rep3.ok, true);
    check('code10-clockin-once', hits3.filter((p) => p === TEMPLATE_PRIZE_PATH).length, 1);

    // 14.3b) templatePrize 回 1000007038（前端同一套「已打卡」码）→ 打卡 kind=ok，通知要带奖励那一行。
    //        这条同时守住「生产代码真的在用 classifyClockInCode」：换回 classifyApiCode 时
    //        1000007038 会被归成 business，这一行就消失 → 自检转红（否则那几条断言测的是死函数）。
    const hits3b = [];
    const req3b = async (req) => {
      hits3b.push(req.path);
      if (req.path === LOGIN_PATH) return { httpStatus: 200, setCookies: [], text: JSON.stringify({ code: '0', data: { token: '000_fakefakefakefakefakefakefakefake', provinceCode: '571', maskedMobile: '139****0002' } }) };
      if (req.path === GROWTH_PATH) return route({ code: '0', data: { level: 'V2' } });
      if (req.path === CLOCKIN_QUERY_PATH) {
        return route(hits3b.filter((p) => p === CLOCKIN_QUERY_PATH).length === 1
          ? { code: '0', data: { clockInDateList: [], taskCompleted: '1' } }
          : { code: '0', data: { clockInDateList: [ymdShanghai()], taskCompleted: '1' } });
      }
      if (req.path === TEMPLATE_PRIZE_PATH) return route({ code: '1000007038', message: '已打卡' });
      if (req.path === DRAW_NUM_PATH) return route({ code: '0', data: { dayRemainNum: 0 } });
      if (req.path === ORDER_LIST_PATH) return route({ code: '0', data: { total: 0, activityOrderDTO: {} } });
      throw new Error(`夹具未覆盖: ${req.path}`);
    };
    const rep3b = await runAccount(fakeAccount, 0, cfg, { request: req3b, sleep: () => {} });
    check('code7038-signed-ok', rep3b.ok, true);
    checkTrue('code7038-reward-line', rep3b.lines.some((l) => l.includes('奖励已随打卡下发')));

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
      if (req.path === TEMPLATE_PRIZE_PATH) return route({ code: '0', message: '成功', data: {} });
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
      if (req.path === TEMPLATE_PRIZE_PATH) return route({ code: '0', message: '成功', data: {} });
      throw new Error(`夹具未覆盖: ${req.path}`);
    };
    const rep7 = await runAccount(fakeAccount, 0, cfg, { request: req7, sleep: () => {} });
    check('empty-after-clockin-not-ok', rep7.ok, false);
    check('empty-after-clockin-not-signed', rep7.signed, false);
    check('empty-after-clockin-errors', rep7.errors.length, 1);

    // 14.7b) 打卡被拒 1000007074（不符合网龄条件）→ 复核仍空 → business 文案要点出原因
    const repNE = await runAccount(fakeAccount, 0, cfg, {
      request: async (req) => {
        if (req.path === TEMPLATE_PRIZE_PATH) return route({ code: '1000007074', message: '不符合网龄活动参与条件' });
        return req7(req);
      },
      sleep: () => {},
    });
    check('not-eligible-not-ok', repNE.ok, false);
    checkTrue('not-eligible-names-reason', repNE.errors.some((e) => e.includes('网龄')));

    // 14.7c) 打卡被限流 203（活动太火爆）→ external：不进异常清单、不改退出码
    //        （若没有 submitClockIn 里的 external 抛出，它会掉到「复核仍空 → business」，把平台限流报成"脚本失败"）
    const rep203 = await runAccount(fakeAccount, 0, cfg, {
      request: async (req) => {
        if (req.path === TEMPLATE_PRIZE_PATH) return route({ code: '203', message: '活动太火爆了' });
        return req7(req);
      },
      sleep: () => {},
    });
    check('clockin-203-external', rep203.external.length, 1);
    check('clockin-203-no-errors', rep203.errors.length, 0);
    check('clockin-203-not-ok', rep203.ok, false);
    checkTrue('clockin-203-notice-no-alert', !matchesAlertRouting(`${
      renderSummary([rep203]).title}\n${renderSummary([rep203]).content}`));

    // 14.8) QD7_CLOCKIN=0：跳过打卡不算失败，也不记「已签」
    const hits8 = [];
    const req8 = async (req) => {
      hits8.push(req.path);
      if (req.path === LOGIN_PATH) return { httpStatus: 200, setCookies: [], text: JSON.stringify({ code: '0', data: { token: '000_fakefakefakefakefakefakefakefake', provinceCode: '571', maskedMobile: '139****0002' } }) };
      if (req.path === GROWTH_PATH) return route({ code: '0', data: { level: 'V2' } });
      if (req.path === CLOCKIN_QUERY_PATH) return route({ code: '0', data: { clockInDateList: [], taskCompleted: '1' } });
      if (req.path === DRAW_NUM_PATH) return route({ code: '0', data: { dayRemainNum: 0 } });
      if (req.path === ORDER_LIST_PATH) return route({ code: '0', data: { total: 0, activityOrderDTO: {} } });
      throw new Error(`QD7_CLOCKIN=0 不该写打卡: ${req.path}`);
    };
    const rep8 = await runAccount(fakeAccount, 0, { ...cfg, clockIn: false }, { request: req8, sleep: () => {} });
    check('clockin-off-skipped', rep8.skippedClockIn, true);
    check('clockin-off-not-signed', rep8.signed, false);
    check('clockin-off-ok', rep8.ok, true);
    check('clockin-off-no-write', hits8.includes(TEMPLATE_PRIZE_PATH), false);
    checkTrue('clockin-off-names-env', rep8.warnings.some((w) => w.includes('QD7_CLOCKIN=0')));
    checkTrue('clockin-off-notice-no-alert', !matchesAlertRouting(`${
      renderSummary([rep8]).title}\n${renderSummary([rep8]).content}`));
    const stOff = emptyState(ymdShanghai());
    mergeResult(stOff, rep8, ymdShanghai());
    check('clockin-off-not-complete', isDayComplete(stOff.accounts[fakeAccount.fp], ymdShanghai(), { draw: true }), false);

    // 共用：只覆盖登录/网龄/打卡状态，其余由 extra 提供
    const mkBase = (extra = {}) => async (req) => {
      if (extra[req.path]) return extra[req.path](req);   // 覆盖优先于默认值，否则「已签」场景无法构造
      if (req.path === LOGIN_PATH) return { httpStatus: 200, setCookies: [], text: JSON.stringify({ code: '0', data: { token: '000_fakefakefakefakefakefakefakefake', provinceCode: '571', maskedMobile: '139****0002' } }) };
      if (req.path === GROWTH_PATH) return route({ code: '0', data: { level: 'V2' } });
      if (req.path === CLOCKIN_QUERY_PATH) return route({ code: '0', data: { clockInDateList: [], taskCompleted: '1' } });
      throw new Error(`夹具未覆盖: ${req.path}`);
    };

    // 14.9) 现签端到端：autoLogin → UID → loginCheck(verifyType=3) → User-Token → 查状态
    const mintHits = [];
    const mintShape = [];
    const mintStateRef = {};
    const reqM = async (req) => {
      mintHits.push(req.path);
      if (req.path === MINT_PATH) {
        return {
          httpStatus: 200,
          setCookies: ['JSESSIONID=fake-jsid; UID=mhrz00112233445566778899aabbcc; Comment=SessionServer-unity; Path=/;HTTPOnly; ticketID=POD9; Secure'],
          text: aesEncryptB64(MINT_KEY_RESP, MINT_IV, JSON.stringify({ retCode: '000000', retDesc: '' })),
        };
      }
      if (req.path === LOGIN_PATH) {
        const h = req.headers || {};
        mintShape.push({
          aurora: Boolean(h['coc-aurora']), auroraV: h['coc-aurora-v'], en: h['coc-en-version'], hasBody: Boolean(req.body),
        });
        return route({ code: '0', data: { token: '000_fefefefefefefefefefefefefefefefe', provinceCode: '571', maskedMobile: '139****0002' } });
      }
      if (req.path === GROWTH_PATH) return route({ code: '0', data: { level: 'V2' } });
      if (req.path === CLOCKIN_QUERY_PATH) return route({ code: '0', data: { clockInDateList: [ymdShanghai()], taskCompleted: '1' } });
      throw new Error(`现签夹具未覆盖: ${req.path}`);
    };
    const repM = await runAccount(mintAcc, 0, { ...cfg, draw: false }, {
      state: mintStateRef, request: reqM, sleep: () => {},
    });
    check('mint-e2e-ok', repM.ok, true);
    check('mint-e2e-hits', mintHits, [MINT_PATH, LOGIN_PATH, GROWTH_PATH, CLOCKIN_QUERY_PATH]);
    check('mint-e2e-aurora', mintShape[0].aurora, true);
    check('mint-e2e-aurora-v', mintShape[0].auroraV, '2');
    check('mint-e2e-en-version', mintShape[0].en, LOGIN_EN_VERSION);
    check('mint-e2e-has-body', mintShape[0].hasBody, true);
    check('mint-e2e-count', mintStateRef.mint[mintAcc.fp].count, 1);
    checkTrue('mint-e2e-log', repM.lines.some((l) => l.includes('换票成功')));
    checkTrue('mint-e2e-notice-no-alert', !matchesAlertRouting(`${renderSummary([repM]).title}\n${renderSummary([repM]).content}`));

    // 14.10) 现签被限频 → external（不进失效 Bot、不改退出码），且一次请求都不发
    const repThr = await runAccount(mintAcc, 0, { ...cfg, draw: false }, {
      state: {
        mint: {
          [mintAcc.fp]: {
            day: ymdShanghai(), lastTs: Math.floor(Date.now() / 1000), count: 1, blockedUntil: 0, blockedCode: '',
          },
        },
      },
      request: gateReq,
      sleep: () => {},
    });
    check('mint-throttle-external', repThr.external.length, 1);
    check('mint-throttle-no-errors', repThr.errors.length, 0);
    check('mint-throttle-no-invalid', repThr.invalid.length, 0);
    check('mint-throttle-not-ok', repThr.ok, false);
    check('mint-throttle-no-request', gateCalls.length, 0);
    checkTrue('mint-throttle-howto', repThr.lines.some((l) => l.includes('下一轮会自动重试')));
    checkTrue('mint-throttle-notice-no-alert', !matchesAlertRouting(`${renderSummary([repThr]).title}\n${renderSummary([repThr]).content}`));
    const stThr = emptyState(ymdShanghai());
    const rThr = applyResults(stThr, [mintAcc], [repThr], ymdShanghai());
    check('mint-throttle-aggregate-external', rThr.external.length, 1);
    check('mint-throttle-aggregate-no-alert', rThr.alert.length, 0);

    // 14.11) 现签被风控(214103) → mint_throttle + 写静默；不是凭证类，不重试
    const riskCalls = [];
    const reqRisk = async (req) => {
      riskCalls.push(req.path);
      return {
        httpStatus: 200,
        setCookies: [],
        text: aesEncryptB64(MINT_KEY_RESP, MINT_IV, JSON.stringify({ retCode: '214103' })),
      };
    };
    const riskState = {};
    const repRisk = await runAccount(mintAcc, 0, { ...cfg, draw: false }, {
      state: riskState, request: reqRisk, sleep: () => {},
    });
    check('mint-risk-external', repRisk.external.length, 1);
    check('mint-risk-no-invalid', repRisk.invalid.length, 0);
    check('mint-risk-no-errors', repRisk.errors.length, 0);
    check('mint-risk-requests-1', riskCalls.length, 1);   // 明确拒绝码不重试
    check('mint-risk-blocked', riskState.mint[mintAcc.fp].blockedCode, '214103');
    // 静默**窗口**必须真写进去（只写 code 不写 until，下一轮会立刻再打一次 autoLogin）
    check('mint-risk-silence-written',
      riskState.mint[mintAcc.fp].blockedUntil >= Math.floor(Date.now() / 1000) + MINT_RISK_SILENCE_SEC['214103'] - 5, true);
    checkTrue('mint-risk-notice-no-alert', !matchesAlertRouting(`${renderSummary([repRisk]).title}\n${renderSummary([repRisk]).content}`));

    // 14.11b) 两个一碰就误判的码：213245（一键登录通道临时不可用）/ 110001（运营商网络绑定）
    //         → 必须归 external；若落进 credential，就会推「已失效 / 重新登录」把用户引去重抓模板（模板是好的）。
    //         同时不是风控码，**不**写静默。
    for (const [code, label] of [['213245', 'closed'], ['110001', 'network']]) {
      const codeCalls = [];
      const codeState = {};
      const repCode = await runAccount(mintAcc, 0, { ...cfg, draw: false }, {
        state: codeState,
        request: async (req) => {
          codeCalls.push(req.path);
          return {
            httpStatus: 200,
            setCookies: [],
            text: aesEncryptB64(MINT_KEY_RESP, MINT_IV, JSON.stringify({ retCode: code })),
          };
        },
        sleep: () => {},
      });
      check(`mint-${label}-external`, repCode.external.length, 1);
      check(`mint-${label}-no-invalid`, repCode.invalid.length, 0);
      check(`mint-${label}-no-errors`, repCode.errors.length, 0);
      check(`mint-${label}-once`, codeCalls.length, 1);              // 明确拒绝码不重试
      check(`mint-${label}-no-silence`, codeState.mint[mintAcc.fp].blockedUntil, 0);
      checkTrue(`mint-${label}-no-alert`, !matchesAlertRouting(`${
        renderSummary([repCode]).title}\n${renderSummary([repCode]).content}`));
    }

    // 14.12) 打卡后复核查询遇网络故障 → 归外部（不计入异常清单、不改退出码），但不得判成功
    const req10 = mkBase({
      [TEMPLATE_PRIZE_PATH]: () => route({ code: '0', message: '成功', data: {} }),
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

    // 14.13) 账号名（用户自填 label）也是外部动态文本，命中关键词必须收口成中性占位
    //        （否则「成功」通知会被用户自己的别名拖进失效 Bot）
    const rep11 = await runAccount({ ...fakeAccount, label: 'invalid号' }, 0,
      { ...cfg, clockIn: false, draw: false }, { request: mkBase(), sleep: () => {} });
    check('tag-sanitized', rep11.tag, NOTICE_PLACEHOLDER);
    checkTrue('tag-sanitized-notice-no-alert', !matchesAlertRouting(`${
      renderSummary([rep11]).title}\n${renderSummary([rep11]).content}`));

    // 14.14) 抽奖被限流(203) → 归外部（不污染异常清单/退出码）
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

    // 14.15) drawDayNum 说分享任务还没做 → 调 task/task 后重查次数（+1），再抽
    let shareBody = null;
    let drawNumCalls = 0;
    const shareHits = [];
    const reqShare = async (req) => {
      shareHits.push(req.path);
      if (req.path === DRAW_NUM_PATH) {
        drawNumCalls += 1;
        return route({
          code: '0',
          data: { dayRemainNum: drawNumCalls === 1 ? 0 : 1, shareTaskDone: drawNumCalls === 1 ? false : true },
        });
      }
      if (req.path === TASK_PATH) {
        shareBody = JSON.parse(req.body || '{}');
        return route({ code: '0', message: '成功' });
      }
      if (req.path === TEMPLATE_PRIZE_PATH) return route({ code: '0', data: { skuCode: NO_PRIZE_SKU, skuName: '谢谢惠顾' } });
      if (req.path === ORDER_LIST_PATH) return route({ code: '0', data: { total: 0, activityOrderDTO: {} } });
      return mkBase({
        [CLOCKIN_QUERY_PATH]: () => route({ code: '0', data: { clockInDateList: [ymdShanghai()], taskCompleted: '1' } }),
      })(req);
    };
    const repShare = await runAccount(fakeAccount, 0, cfg, { request: reqShare, sleep: () => {} });
    check('share-task-called', shareHits.includes(TASK_PATH), true);
    check('share-task-draw-num-twice', drawNumCalls, 2);
    check('share-task-draws-1', repShare.draws, 1);
    check('share-task-activity', shareBody && shareBody.activityId, ACT_DRAW);
    check('share-task-id', shareBody && shareBody.taskId, SHARE_TASK_ID);
    check('share-task-touch', shareBody && shareBody.extParam && shareBody.extParam.touchCode, TOUCH_CODE);
    check('share-task-ok', repShare.ok, true);

    // 14.16) 分享任务失败**不阻断**抽奖（只记 ⚠️）
    let drawNumCalls2 = 0;
    const reqShareFail = async (req) => {
      if (req.path === DRAW_NUM_PATH) {
        drawNumCalls2 += 1;
        return route({ code: '0', data: { dayRemainNum: 1, shareTaskDone: false } });
      }
      if (req.path === TASK_PATH) return route({ code: '500', message: '服务不可用' });
      if (req.path === TEMPLATE_PRIZE_PATH) return route({ code: '0', data: { skuCode: NO_PRIZE_SKU, skuName: '谢谢惠顾' } });
      if (req.path === ORDER_LIST_PATH) return route({ code: '0', data: { total: 0, activityOrderDTO: {} } });
      return mkBase({
        [CLOCKIN_QUERY_PATH]: () => route({ code: '0', data: { clockInDateList: [ymdShanghai()], taskCompleted: '1' } }),
      })(req);
    };
    const repShareFail = await runAccount(fakeAccount, 0, cfg, { request: reqShareFail, sleep: () => {} });
    check('share-fail-still-draws', repShareFail.draws, 1);
    check('share-fail-warns', repShareFail.warnings.some((w) => w.includes('分享任务')), true);
    check('share-fail-ok', repShareFail.ok, true);
    check('share-fail-draw-num-once', drawNumCalls2, 1);   // 分享失败就不重查
    checkTrue('share-fail-notice-no-alert', !matchesAlertRouting(`${renderSummary([repShareFail]).title}\n${renderSummary([repShareFail]).content}`));

    // 14.17) 打卡周期结束（code=1000007032）：本期已满 7 天 / 服务端明示周期结束
    //        现网证据：面板日志 zgyd_qd7/2026-12-16-08-35-00-031.log（12-15 打满 7/7，
    //        12-16 起 templatePrize 回 1000007032「签到周期已结束」）。
    //        旧行为：归类成 business → 复核未签 → 抛错 → 退出码 1 → 每天两轮告警。
    //        契约：这是**正常终态** —— ok=true、errors=[]、跳过抽奖、文案不命中告警关键词。

    // 14.17a) 纯函数：码分类（变异：把 1000007032 从 CODE_PERIOD_ENDED 删掉 → 转红）
    check('period-code-classify', classifyClockInCode('1000007032'), 'ended');
    checkTrue('period-code-not-business', classifyClockInCode('1000007032') !== 'business');
    // ended 与其它三档互不重叠
    check('period-code-not-ok', classifyClockInCode('1000007032') === 'ok', false);
    check('period-code-not-done', classifyClockInCode('1000007032') === 'done', false);
    // 相邻码不受影响
    check('period-code-still-done', classifyClockInCode('1000007034'), 'done');
    check('period-code-still-business', classifyClockInCode('500'), 'business');

    // 14.17b) 纯函数：本期是否已满（7 条 → true，6 条 → false，非数组 → false）
    const sevenDays = ['20261209', '20261210', '20261211', '20261212', '20261213', '20261214', '20261215'];
    check('period-is-complete-7', isPeriodComplete(sevenDays), true);
    check('period-is-complete-6', isPeriodComplete(sevenDays.slice(0, 6)), false);
    check('period-is-complete-empty', isPeriodComplete([]), false);
    check('period-is-complete-undefined', isPeriodComplete(undefined), false);
    check('period-is-complete-8', isPeriodComplete([...sevenDays, '20261216']), true);
    check('period-is-complete-target', isPeriodComplete(sevenDays.slice(0, 3), 3), true);

    // 14.17c) 前置判据：clockInDateList 7 条 → **零写请求**（不发 templatePrize、不发抽奖）
    //         变异：注释掉 runAccount 里的 isPeriodComplete 分支 → 本条转红
    //         （会落回正常打卡分支，hits 里就会出现 TEMPLATE_PRIZE_PATH）
    const periodHits = [];
    const reqPeriodPre = async (req) => {
      periodHits.push(req.path);
      if (req.path === LOGIN_PATH) return { httpStatus: 200, setCookies: [], text: JSON.stringify({ code: '0', data: { token: '000_fakefakefakefakefakefakefakefake', provinceCode: '571', maskedMobile: '139****0002' } }) };
      if (req.path === GROWTH_PATH) return route({ code: '0', data: { level: 'V2' } });
      if (req.path === CLOCKIN_QUERY_PATH) return route({ code: '0', data: { clockInDateList: sevenDays, taskCompleted: '1' } });
      throw new Error(`本期已满不该再发写请求: ${req.path}`);
    };
    const repPeriodPre = await runAccount(fakeAccount, 0, cfg, { request: reqPeriodPre, sleep: () => {} });
    check('period-precheck-no-write', periodHits.includes(TEMPLATE_PRIZE_PATH), false);
    check('period-precheck-no-draw', periodHits.includes(DRAW_NUM_PATH), false);
    check('period-precheck-no-draw-orders', periodHits.includes(ORDER_LIST_PATH), false);
    check('period-precheck-hits', periodHits, [LOGIN_PATH, GROWTH_PATH, CLOCKIN_QUERY_PATH]);
    check('period-precheck-period-ended', repPeriodPre.periodEnded, true);
    check('period-precheck-ok', repPeriodPre.ok, true);
    check('period-precheck-errors', repPeriodPre.errors.length, 0);
    check('period-precheck-signed', repPeriodPre.signed, true);
    check('period-precheck-drawDone', repPeriodPre.drawDone, true);
    checkTrue('period-precheck-line', repPeriodPre.lines.some((l) => l.includes('本期 7 天打卡已满')));
    checkTrue('period-precheck-draw-skip-line', repPeriodPre.lines.some((l) => l.includes('⏭️ 本期抽奖随打卡周期一并结束')));

    // 14.17c2) QD7_CLOCKIN=0 + clockInDateList 7 条：用户显式关闭打卡必须优先于周期判据。
    //          变异：把 !cfg.clockIn 移回 isPeriodComplete 之后 → 本条转红
    //          （会落入 periodEnded 分支，把从未签到的账号伪造成 signed=true）
    const periodOffHits = [];
    const reqPeriodOff = async (req) => {
      periodOffHits.push(req.path);
      if (req.path === LOGIN_PATH) return { httpStatus: 200, setCookies: [], text: JSON.stringify({ code: '0', data: { token: '000_fakefakefakefakefakefakefakefake', provinceCode: '571', maskedMobile: '139****0002' } }) };
      if (req.path === GROWTH_PATH) return route({ code: '0', data: { level: 'V2' } });
      if (req.path === CLOCKIN_QUERY_PATH) return route({ code: '0', data: { clockInDateList: sevenDays, taskCompleted: '1' } });
      throw new Error(`QD7_CLOCKIN=0 不该再发请求: ${req.path}`);
    };
    const repPeriodOff = await runAccount(fakeAccount, 0, { ...cfg, clockIn: false, draw: false }, { request: reqPeriodOff, sleep: () => {} });
    check('period-clockin-off-skipped', repPeriodOff.skippedClockIn, true);
    check('period-clockin-off-not-ended', repPeriodOff.periodEnded, false);
    check('period-clockin-off-not-signed', repPeriodOff.signed, false);
    check('period-clockin-off-no-write', periodOffHits.includes(TEMPLATE_PRIZE_PATH), false);

    // 14.17d) 返回码兜底：list 为空 + templatePrize 回 1000007032 → 仍判成功
    //         变异：删掉 CODE_PERIOD_ENDED 或去掉 attempt.kind==='ended' 分支 → 本条转红
    const periodFallbackHits = [];
    const reqPeriodFb = async (req) => {
      periodFallbackHits.push(req.path);
      if (req.path === LOGIN_PATH) return { httpStatus: 200, setCookies: [], text: JSON.stringify({ code: '0', data: { token: '000_fakefakefakefakefakefakefakefake', provinceCode: '571', maskedMobile: '139****0002' } }) };
      if (req.path === GROWTH_PATH) return route({ code: '0', data: { level: 'V2' } });
      if (req.path === CLOCKIN_QUERY_PATH) return route({ code: '0', data: { clockInDateList: [], taskCompleted: '1' } });
      if (req.path === TEMPLATE_PRIZE_PATH) return route({ code: '1000007032', message: '签到周期已结束' });
      throw new Error(`周期结束不该再发抽奖请求: ${req.path}`);
    };
    const repPeriodFb = await runAccount(fakeAccount, 0, cfg, { request: reqPeriodFb, sleep: () => {} });
    check('period-code-fallback-ok', repPeriodFb.ok, true);
    check('period-code-fallback-errors', repPeriodFb.errors.length, 0);
    check('period-code-fallback-signed', repPeriodFb.signed, true);
    check('period-code-fallback-period-ended', repPeriodFb.periodEnded, true);
    check('period-code-fallback-not-unverified', repPeriodFb.unverified, false);
    check('period-code-fallback-drawDone', repPeriodFb.drawDone, true);
    check('period-code-fallback-no-draw', periodFallbackHits.includes(DRAW_NUM_PATH), false);
    // 兜底路径零二次复核：CLOCKIN_QUERY_PATH 只在 [3] 被调用一次，ended 判定提前到 verify 之前
    check('period-code-fallback-verify-once', periodFallbackHits.filter((p) => p === CLOCKIN_QUERY_PATH).length, 1);
    checkTrue('period-code-fallback-line', repPeriodFb.lines.some((l) => l.includes('本期打卡周期已结束')));
    // 兜底分支不应出现任何「失败/未生效/不一致」式的旧文案
    check('period-code-fallback-no-fail-line', repPeriodFb.lines.some((l) => l.includes('未生效') || l.includes('状态不一致')), false);

    // 14.17e) 通知文案不命中告警路由（否则「本期已满」会被灌进失效提醒 Bot）
    const sumPeriodPre = renderSummary([repPeriodPre]);
    check('period-notice-clean', matchesAlertRouting(`${sumPeriodPre.title}\n${sumPeriodPre.content}`), false);
    const sumPeriodFb = renderSummary([repPeriodFb]);
    check('period-notice-clean-fallback', matchesAlertRouting(`${sumPeriodFb.title}\n${sumPeriodFb.content}`), false);
    // 显式禁词断言必须同时覆盖前置与兜底两条路径（matchesAlertRouting 本身不含「需要处理」）
    const PERIOD_ALERT_WORDS = ['已失效', '失效', '重新登录', '发生异常', '需要处理', '异常'];
    for (const [name, rep] of [['precheck', repPeriodPre], ['fallback', repPeriodFb]]) {
      const sum = renderSummary([rep]);
      check(`period-notice-no-alert-words-${name}`,
        PERIOD_ALERT_WORDS.filter((k) => `${sum.title}\n${sum.content}`.includes(k)), []);
    }
    // 标题/首行走「完成 N/N」而不是「未完成」：失败时 renderSummary 的首行是「⚠️ N 个账号未完成」
    checkTrue('period-notice-title-done', sumPeriodPre.content.startsWith('完成 1/1'));
    checkTrue('period-notice-title-done-tag', sumPeriodPre.title.includes('1/1'));
    check('period-notice-no-unfinished', sumPeriodPre.content.includes('未完成'), false);
    checkTrue('period-notice-body-hint', sumPeriodPre.content.includes('本期 7 天打卡已满'));

    // 14.17f) 状态文件：periodEnded 落盘 + 当日视为完成（同日第二轮零请求）
    //         变异：删掉 [6] 的 periodEnded gate（唯一置 drawDone 处）→ period-state-complete 转红
    const stPeriod = emptyState(ymdShanghai());
    const entryPeriod = mergeResult(stPeriod, repPeriodPre, ymdShanghai());
    check('period-state-complete', isDayComplete(entryPeriod, ymdShanghai(), { draw: true }), true);
    check('period-state-flag', entryPeriod.periodEnded, true);
    check('period-state-signed', entryPeriod.signed, true);
    check('period-state-drawDone', entryPeriod.drawDone, true);
    // 幂等：再 merge 一次不改变结论（第二轮仍零请求、零通知）
    mergeResult(stPeriod, repPeriodPre, ymdShanghai());
    check('period-state-idempotent', isDayComplete(stPeriod.accounts[fakeAccount.fp], ymdShanghai(), { draw: true }), true);
    // periodEnded **不参与判定**：只有它、没有 signed/drawDone 时不算完成（防止状态泄漏成「永久停用」）
    check('period-state-alone-not-complete', isDayComplete({ date: ymdShanghai(), periodEnded: true }, ymdShanghai(), { draw: true }), false);
    // 跨日自愈：新一天没有 signed/drawDone 就不算完成（新周期自动恢复打卡）。
    // 用两个固定历史日期对比，**不依赖运行时 ymdShanghai**（否则写死的未来日期会变成时间炸弹）
    const entryFixed = { date: '20260101', signed: true, drawDone: true };
    check('period-state-same-day', isDayComplete(entryFixed, '20260101', { draw: true }), true);
    check('period-state-next-day', isDayComplete(entryFixed, '20260102', { draw: true }), false);

    // 14.17g) 回归：正常打卡（code=0 + 复核已签）行为不变，periodEnded 必须为 false
    check('period-regress-normal-not-ended', runReporter.periodEnded, false);
    check('period-regress-normal-ok', runReporter.ok, true);

    // 14.17h) 字面复现 2026-12-16 现网场景：clockInDateList **7 天** + templatePrize 本该回 1000007032。
    //        与 14.17c 的区别：这里把写接口的应答也桩成「签到周期已结束」，
    //        断言的是「即便服务端会那样回答，我们也不去问」（零写请求）。
    //        契约：ok=true、errors=[]、通知正文无告警关键词（main 的 branch 2 在全 ok 时给退出码 0）。
    const liveHits = [];
    let liveTemplatePrizeCalled = false;
    const reqLive1216 = async (req) => {
      liveHits.push(req.path);
      if (req.path === LOGIN_PATH) return { httpStatus: 200, setCookies: [], text: JSON.stringify({ code: '0', data: { token: '000_fakefakefakefakefakefakefakefake', provinceCode: '571', maskedMobile: '139****0002' } }) };
      if (req.path === GROWTH_PATH) return route({ code: '0', data: { level: 'V2' } });
      if (req.path === CLOCKIN_QUERY_PATH) return route({ code: '0', data: { clockInDateList: sevenDays, taskCompleted: '1' } });
      if (req.path === TEMPLATE_PRIZE_PATH) {
        liveTemplatePrizeCalled = true;
        return route({ code: '1000007032', message: '签到周期已结束' });
      }
      throw new Error(`12-16 现网场景不该再发请求: ${req.path}`);
    };
    const repLive1216 = await runAccount(fakeAccount, 0, cfg, { request: reqLive1216, sleep: () => {} });
    const sumLive1216 = renderSummary([repLive1216]);
    check('period-live1216-template-prize-called', liveTemplatePrizeCalled, false);
    check('period-live1216-hits', liveHits, [LOGIN_PATH, GROWTH_PATH, CLOCKIN_QUERY_PATH]);
    check('period-live1216-ok', repLive1216.ok, true);
    check('period-live1216-errors', repLive1216.errors.length, 0);
    check('period-live1216-invalid', repLive1216.invalid.length, 0);
    check('period-live1216-external', repLive1216.external.length, 0);
    check('period-live1216-unverified', repLive1216.unverified, false);
    check('period-live1216-notice-clean', matchesAlertRouting(`${sumLive1216.title}\n${sumLive1216.content}`), false);
    check('period-live1216-notice-no-alert-words', PERIOD_ALERT_WORDS
      .filter((k) => `${sumLive1216.title}\n${sumLive1216.content}`.includes(k)), []);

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
  isPeriodComplete,
  classifyClockInCode,
  classifyApiCode,
  decideDrawCount,
  isNoPrize,
  clockInFailureText,
  buildClockInBody,
  buildLoginCheckBody,
  aesEncryptB64,
  aesDecryptB64,
  aesEcbEncryptB64,
  aesEcbDecryptB64,
  rsaEncryptB64,
  md5hex,
  extractUid,
  mintState,
  mintBlockGate,
  mintAppSession,
  mintSession,
  queryClockIn,
  submitClockIn,
  runDraws,
  completeShareTask,
  queryDrawNum,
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
  MINT_TRANSIENT_HOWTO,
  MINT_THROTTLE_HOWTO,
  MINT_EXTERNAL_HOWTO,
  MINT_HOWTO,
  constants: {
    ORIGIN, LOGIN_PATH, GROWTH_PATH, CLOCKIN_QUERY_PATH,
    DRAW_NUM_PATH, TEMPLATE_PRIZE_PATH, ORDER_LIST_PATH, TASK_PATH,
    TOUCH_CODE, ACT_NON_V45, ACT_V45, ACT_DRAW, SHARE_TASK_ID,
    LOGIN_EN_VERSION, LOGIN_VERIFY_TYPE, NO_PRIZE_SKU, DAILY_DRAW_LIMIT,
    MINT_URL, MINT_PATH, MINT_KEY_REQ, MINT_KEY_RESP, MINT_IV,
    MINT_TOK_KEY, MINT_TOK_IV, MINT_MIN_INTERVAL_SEC, MINT_MAX_PER_DAY,
    MINT_RISK_SILENCE_SEC, MINT_CLOSED_CODES, MINT_NETWORK_CODES, MINT_TRANSIENT_RETRY_SEC,
  },
};
