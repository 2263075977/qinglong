#!/usr/bin/env node
// cron: 0 9 * * *
// new Env('V2EX每日签到');
// description: V2EX 每日登录奖励领取；自带 Cookie 罐手动跟随 302 并处理 PB3_SESSION 轮换，按最终页面判定结果

/**
 * 环境变量:
 *   V2EX_COOKIE     必需。浏览器登录 www.v2ex.com 后复制的完整 Cookie（至少含 A2），
 *                   多账号用 & 或换行分隔
 *   V2EX_PUSH       可选。1=发送青龙通知（默认 1），0=只写日志
 *   V2EX_TIMEOUT_MS 可选。单请求超时（毫秒），默认 20000
 *   V2EX_GAP_MS     可选。多账号之间间隔（毫秒），默认 2500
 *
 * 为什么不用普通请求库的自动重定向（2026-12-17 实测）:
 *   1) GET /mission/daily/redeem?once=xxx 固定返回 302 空响应体，跳回 /mission/daily；
 *      拿 redeem 的响应体匹配「每日登录奖励已领取」永远失败 → 误报签到失败。
 *   2) V2EX 每次响应都会轮换 PB3_SESSION（参与每日任务会话），不保存新 Cookie 就跟丢了；
 *      请求头缺 Accept-Language/Referer/Sec-Fetch-* 时还会被打回风控提示
 *      「你的浏览器有一些奇奇怪怪的设置，请用一个干净安装的浏览器重试一下吧」，奖励不发放。
 *   所以这里用 https 手写 GET：本地 Cookie 罐存 Set-Cookie、手动跟随 302、用最终页面判定。
 *
 * 判定口径: 最终 /mission/daily 页面
 *   - 出现「每日登录奖励已领取 / 查看我的账户余额」→ 成功
 *   - 出现「奇奇怪怪的设置 / 干净安装的浏览器」→ 失败：被风控拦截（非 Cookie 问题）
 *   - 出现「请重新点击一次」→ 失败：once 失效
 *   - 仍是「领取 X 铜币」→ 失败：领取未生效
 */

'use strict';

const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');

const TASK_TITLE = 'V2EX每日签到';
const LOG_PREFIX = '[v2ex]';
const BASE_URL = 'https://www.v2ex.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const TIMEOUT_MS = Number(process.env.V2EX_TIMEOUT_MS) > 0 ? Number(process.env.V2EX_TIMEOUT_MS) : 20000;
const GAP_MS = Number(process.env.V2EX_GAP_MS) >= 0 ? Number(process.env.V2EX_GAP_MS) : 2500;
const PUSH_ENABLED = process.env.V2EX_PUSH !== '0';

const COOKIES = (process.env.V2EX_COOKIE || '')
  .split(/[\n&]/)
  .map((s) => s.trim())
  .filter(Boolean);

// ============================================================================
// 日志与通知
// ============================================================================

function log(msg) { console.log(`${LOG_PREFIX} ${msg}`); }
function logErr(msg) { console.error(`${LOG_PREFIX} ${msg}`); }

let sendNotifyFn = null;
let sendNotifyLoaded = false;

function buildNotifyCandidates() {
  const dir = __dirname;
  const fixed = [
    path.join(dir, 'sendNotify.js'),
    path.join(dir, 'notify.js'),
    path.join(dir, 'function', 'sendNotify.js'),
    path.join(dir, 'function', 'notify.js'),
    path.join(process.cwd(), 'sendNotify.js'),
    path.join(process.cwd(), 'notify.js'),
    path.join(process.cwd(), 'function', 'sendNotify.js'),
    path.join(process.cwd(), 'function', 'notify.js'),
  ];
  // 第二遍：相邻订阅目录里的通知模块（独立预算，避免把固定位置挤掉）
  const roots = [path.dirname(dir), process.cwd()];
  const expanded = [];
  for (const root of roots) {
    try {
      for (const e of fs.readdirSync(root, { withFileTypes: true })) {
        if (!e.isDirectory()) continue;
        expanded.push(path.join(root, e.name, 'sendNotify.js'), path.join(root, e.name, 'notify.js'));
      }
    } catch { /* 目录不可读就跳过 */ }
  }
  return [...new Set([...fixed, ...expanded.slice(0, 120)])];
}

function loadSendNotify() {
  if (sendNotifyLoaded) return sendNotifyFn;
  sendNotifyLoaded = true;
  for (const file of buildNotifyCandidates()) {
    try {
      if (!fs.existsSync(file)) continue;
      if (path.resolve(file) === path.resolve(__filename)) continue;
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
  if (!PUSH_ENABLED) return false;
  const fn = loadSendNotify();
  if (fn) {
    try {
      await Promise.resolve(fn(title, content));
      return true;
    } catch (e) {
      logErr(`青龙通知发送失败: ${e && e.message ? e.message : '未知错误'}`);
    }
  } else {
    log('未找到青龙通知模块 sendNotify.js，本次不发送通知');
  }
  console.log(`\n${title}\n${content}`);
  return false;
}

// ============================================================================
// HTTP（自带 Cookie 罐，不自动跟随重定向）
// ============================================================================

function parseCookies(cookieStr) {
  const jar = {};
  for (const part of (cookieStr || '').split(/;\s*/)) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    jar[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return jar;
}

function cookieHeader(jar) {
  return Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
}

function v2exGet(jar, url, referer) {
  return new Promise((resolve, reject) => {
    const reqHeaders = {
      'User-Agent': UA,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      'Cache-Control': 'no-cache',
      'Upgrade-Insecure-Requests': '1',
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': referer ? 'same-origin' : 'none',
      'Sec-Fetch-User': '?1',
      'Cookie': cookieHeader(jar),
    };
    if (referer) reqHeaders.Referer = referer;
    const req = https.get(url, { headers: reqHeaders }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        // 保存 Set-Cookie（重点是每次响应轮换的 PB3_SESSION）
        for (const sc of res.headers['set-cookie'] || []) {
          const pair = sc.split(';')[0];
          const idx = pair.indexOf('=');
          if (idx < 0) continue;
          jar[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
        }
        resolve({
          status: res.statusCode,
          location: res.headers.location || '',
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
  });
}

// ============================================================================
// 页面解析
// ============================================================================

function parseDailyPage(html) {
  const text = (html || '').replace(/\s+/g, ' ');
  const userMatch = text.match(/href="\/member\/([^"]+)"/);
  return {
    loggedIn: text.indexOf('登出') > -1 || !!userMatch,
    user: userMatch ? userMatch[1] : '',
    claimed: /每日登录奖励已领取|今日登录奖励已领取|每日登录奖励已经领取|查看我的账户余额/.test(text),
    days: (text.match(/已连续登录\s*(\d+)\s*天/) || [])[1] || '',
    riskControl: /奇奇怪怪的设置|干净安装的浏览器/.test(text),
    onceStale: text.indexOf('请重新点击一次') > -1,
  };
}

function parseBalance(html) {
  const text = (html || '').replace(/\s+/g, ' ');
  const area = text.match(/class="balance_area[^"]*"[^>]*>([\s\S]{0,400}?)<\/a>/)
    || text.match(/class="balance_area[^"]*"[^>]*>([\s\S]{0,400}?)<\/div>/);
  if (!area) return '';
  const nums = area[1].replace(/<[^>]+>/g, ' ').match(/\d+/g) || [];
  const [gold = 0, silver = 0, bronze = 0] = nums.length >= 3
    ? nums.slice(0, 3)
    : [0, nums[0] || 0, nums[1] || 0];
  return `${gold}金币 ${silver}银币 ${bronze}铜币`;
}

// ============================================================================
// 业务
// ============================================================================

async function checkCookie(jar) {
  try {
    const res = await v2exGet(jar, `${BASE_URL}/mission/daily`, `${BASE_URL}/`);
    if (res.status >= 300 && res.status < 400 && res.location) return false;
    return res.status === 200 && parseDailyPage(res.body).loggedIn;
  } catch (e) {
    logErr(`检测 Cookie 状态发生异常：${e.message || e}`);
    return false;
  }
}

async function dailyTask(jar, message) {
  const res = await v2exGet(jar, `${BASE_URL}/mission/daily`, `${BASE_URL}/`);
  if (res.status !== 200 || !res.body) {
    logErr(`获取日常任务页失败：HTTP ${res.status}`);
    message.push(`【签到状态】获取日常任务页失败(HTTP ${res.status})`);
    return;
  }
  const page = parseDailyPage(res.body);
  if (!page.loggedIn) {
    logErr('账号未登录（日常任务页无登录态）');
    message.push('【签到状态】Cookie 已失效');
    return;
  }
  if (page.user) message.push(`【用户名称】${page.user}`);

  if (page.claimed) {
    log('已经签到过了');
    message.push('【签到状态】已经签到过了');
    if (page.days) message.push(`【签到统计】已连续签到${page.days}天`);
  } else {
    const onceMatch = res.body.match(/once=(\d+)/);
    if (!onceMatch) {
      logErr('未找到签到 once 参数');
      message.push('【签到状态】未找到签到参数 once');
      return;
    }
    log('开始签到...');
    await sleep(GAP_MS);
    const redeemUrl = `${BASE_URL}/mission/daily/redeem?once=${onceMatch[1]}`;
    let r = await v2exGet(jar, redeemUrl, `${BASE_URL}/mission/daily`);
    // V2EX 领取接口固定 302 空响应体 → 跟随到 /mission/daily 看结果
    if (r.status >= 300 && r.status < 400 && r.location) {
      r = await v2exGet(jar, new URL(r.location, BASE_URL).href, redeemUrl);
    }
    const after = parseDailyPage(r.body);
    if (after.riskControl) {
      logErr('签到失败：被 V2EX 风控拦截（提示：你的浏览器有一些奇奇怪怪的设置）');
      message.push('【签到状态】签到失败：被 V2EX 风控拦截（浏览器/环境校验未通过，非 Cookie 问题）');
      return;
    }
    if (after.onceStale) {
      logErr('签到失败：once 已失效');
      message.push('【签到状态】签到失败：once 参数已失效，请重新执行');
      return;
    }
    if (after.claimed) {
      log('签到成功');
      message.push('【签到状态】签到成功！');
      if (after.days) message.push(`【签到统计】已连续签到${after.days}天`);
    } else {
      logErr(`签到失败：领取后页面仍显示可领取 (HTTP ${r.status})`);
      message.push('【签到状态】签到失败：领取后页面仍显示可领取');
      return;
    }
  }

  // 账户余额（只读，失败不影响签到结论）
  try {
    await sleep(800);
    const balRes = await v2exGet(jar, `${BASE_URL}/balance`, `${BASE_URL}/mission/daily`);
    if (balRes.status === 200) {
      const bal = parseBalance(balRes.body);
      if (bal) message.push(`【账户余额】${bal}`);
    }
  } catch (e) {
    logErr(`获取账户余额时发生异常：${e.message || e}`);
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, Math.max(0, ms)));
}

(async () => {
  if (!COOKIES.length) {
    logErr('未配置环境变量 V2EX_COOKIE');
    process.exitCode = 1;
    return;
  }
  log(`共 ${COOKIES.length} 个账号`);
  for (let i = 0; i < COOKIES.length; i++) {
    const index = i + 1;
    const jar = parseCookies(COOKIES[i]);
    const message = [`📣====${TASK_TITLE}账号[${index}]====📣`];
    log(`\n*****第[${index}]个${TASK_TITLE}账号*****`);
    try {
      if (!(await checkCookie(jar))) {
        logErr('Cookie 已失效');
        await notify('「Cookie失效通知」', `${TASK_TITLE}账号[${index}] Cookie 已失效，请重新登录获取 Cookie\n\n`);
        continue;
      }
      await sleep(800 + Math.floor(Math.random() * 400));
      await dailyTask(jar, message);
      await notify(`「${TASK_TITLE}」`, `${message.join('\n')}\n`);
    } catch (e) {
      logErr(`第[${index}]个账号执行异常：${e && e.message ? e.message : e}`);
      message.push(`【签到状态】执行异常：${e && e.message ? e.message : e}`);
      await notify(`「${TASK_TITLE}」`, `${message.join('\n')}\n`);
    }
    if (i < COOKIES.length - 1) await sleep(GAP_MS);
  }
})();
