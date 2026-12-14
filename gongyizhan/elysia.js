'use strict';
/**
 * cron: 15 8 * * *
 * new Env('Elysia 签到');
 *
 * 环境变量: ELYSIA_ACCOUNTS (Cookie)
 */

const { chromium } = require('playwright');

// 配置
const CONFIG = {
  URL: 'https://elysiver.h-e.top/console/personal',
  ENV: 'ELYSIA_ACCOUNTS',
  USER_ID: '944',
  HEADLESS: true,
  TIMEOUT: 90000, // 增加到 90 秒，应对 Cloudflare 验证
  RESPONSE_TIMEOUT: 30000, // 等待 /api/user/checkin 响应的上限
};

// 维护页特征（2026-12-14 实测：站点计划维护时根路径换成纯维护页，
// /console/personal 与 /api/user/checkin 全部 404，签到响应永远不会出现）
// 用 body class 全串匹配而不是裸的 maintenance-page：后者太泛，正常站点携带同名 CSS 类时会永远误判成维护
const MAINTENANCE_MARKS = ['服务正在维护', '计划维护', 'class="maintenance-page"'];

// 工具函数
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function parseCookie(str) {
  const cookies = {};
  str.split(';').forEach(pair => {
    const [k, ...v] = pair.trim().split('=');
    if (k) cookies[k] = v.join('=');
  });
  return cookies;
}

function getNotify() {
  try {
    const notify = require('./sendNotify');
    return typeof notify === 'function' ? notify : notify?.sendNotify || notify?.default || null;
  } catch {
    return null;
  }
}

async function sendResult(notify, title, content) {
  if (typeof notify === 'function') {
    try {
      await notify(title, content);
      return;
    } catch {}
  }

  console.log(`\n${title}\n${content}`);
}

// 响应分析
function analyzeResponse(res) {
  const { status, data } = res;
  const text = typeof data === 'string' ? data : JSON.stringify(data);

  if (text.includes('<!doctype html>') || text.includes('bot detection')) {
    return { type: 'auth_failed', message: 'Cookie 已失效或被 Cloudflare 拦截' };
  }

  try {
    const json = typeof data === 'object' ? data : JSON.parse(data);

    if (json.success === true) {
      const quota = json.data?.quota_awarded?.toLocaleString();
      return { type: 'success', message: quota ? `签到成功，获得 ${quota} 配额` : '签到成功' };
    }

    const msg = json.message || '';
    if (msg.includes('已签到') || msg.includes('already')) {
      return { type: 'already_checked', message: '今日已签到' };
    }

    if (status === 401 || msg.includes('无权')) {
      return { type: 'auth_failed', message: `Cookie 已失效: ${msg}` };
    }

    return { type: 'error', message: `签到失败: ${msg}` };
  } catch {
    return { type: 'error', message: `无法解析响应（HTTP ${status}，非 JSON）` };
  }
}

// 从维护页文案里取恢复时间，如「预计于北京时间 2026 年 12 月 21 日 00:00 恢复」
function extractRecoveryTime(text) {
  const patterns = [
    /预计于?北京时间\s*([0-9]{4}\s*年\s*[0-9]{1,2}\s*月\s*[0-9]{1,2}\s*日\s*[0-9]{1,2}:[0-9]{2})/,
    /([0-9]{4}\s*年\s*[0-9]{1,2}\s*月\s*[0-9]{1,2}\s*日\s*[0-9]{1,2}:[0-9]{2})/,
  ];
  for (const pattern of patterns) {
    const matched = text.match(pattern);
    if (matched) return matched[1].replace(/\s+/g, ' ');
  }
  return '';
}

// 维护态文本判定：命中任一特征即视为维护中
function maintenanceFromText(text) {
  if (!text) return null;
  if (!MAINTENANCE_MARKS.some((mark) => text.includes(mark))) return null;

  const recoveryAt = extractRecoveryTime(text);
  return {
    type: 'maintenance',
    message: recoveryAt ? `站点维护中，预计 ${recoveryAt} 恢复` : '站点维护中，暂不可签到',
  };
}

// 维护态识别（当前页面）
async function detectMaintenance(page) {
  let content = '';
  let title = '';
  try {
    content = await page.content();
  } catch {}
  try {
    title = await page.title();
  } catch {}
  return maintenanceFromText(`${title}\n${content}`);
}

// 站点根探测：实测维护期只有 `/` 挂维护页，子路径（含 /console/personal）直接返回裸 nginx 404，
// 因此页面自身 4xx/5xx 时必须再探一次根路径，否则会把「维护」误判成「签到失败」
async function probeRootMaintenance(context, page) {
  const origin = new URL(CONFIG.URL).origin;

  try {
    if (context?.request?.get) {
      const res = await context.request.get(`${origin}/`, { timeout: CONFIG.RESPONSE_TIMEOUT });
      return maintenanceFromText(await res.text());
    }

    // 老版本 Playwright 没有 context.request：退回页面内 fetch（同源，cookie 一并带上）；
    // fetch 本身没有超时，用 Promise.race 兜住，避免异常时把 cron 任务挂死
    const html = await Promise.race([
      page.evaluate(async (url) => (await fetch(url)).text(), `${origin}/`),
      sleep(CONFIG.RESPONSE_TIMEOUT).then(() => {
        throw new Error('页面内 fetch 超时');
      }),
    ]);
    return maintenanceFromText(html);
  } catch {
    return null;
  }
}

// 浏览器签到
async function checkin(cookie) {
  let browser, context, page;

  try {
    const chromiumCandidates = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
    ];

    const execPath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      || chromiumCandidates.find(path => {
        try {
          return require('fs').existsSync(path);
        } catch {
          return false;
        }
      });

    if (!execPath) {
      return { type: 'error', message: '未找到可用的 Chromium 浏览器' };
    }

    browser = await chromium.launch({
      headless: CONFIG.HEADLESS,
      executablePath: execPath,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-blink-features=AutomationControlled',
        '--disable-dev-shm-usage',
      ],
    });

    context = await browser.newContext({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
      locale: 'zh-CN',
    });

    const cookies = parseCookie(cookie);
    await context.addCookies(
      Object.entries(cookies).map(([name, value]) => ({
        name, value, domain: '.h-e.top', path: '/',
      }))
    );

    page = await context.newPage();

    // 注入请求头
    await page.route('**/*', (route) => {
      const headers = route.request().headers();
      headers['new-api-user'] = CONFIG.USER_ID;
      route.continue({ headers });
    });

    // 签到响应由下面的 waitForResponse / page.evaluate 直接取回，
    // 不再用旧的外部变量监听写法：监听器与主流程有竞态，拿不到响应就只剩一句笼统失败文案
    let response = null;

    const navResponse = await page.goto(CONFIG.URL, { waitUntil: 'domcontentloaded', timeout: CONFIG.TIMEOUT });
    await sleep(3000); // 等待 Cloudflare 验证

    // 维护页优先判定：维护期签到接口不存在，这属于「正常跳过」而不是失败
    let maintenance = await detectMaintenance(page);
    if (!maintenance && (!navResponse || navResponse.status() >= 400)) {
      maintenance = await probeRootMaintenance(context, page);
    }
    if (maintenance) return maintenance;

    // 检查 Cloudflare
    const content = await page.content();
    if (content.includes('bot detection') || content.includes('Checking your browser')) {
      console.log('检测到 Cloudflare 验证，等待通过...');
      await sleep(8000); // 额外等待 Cloudflare 完成
    }

    // 查找签到按钮
    const btn = page.locator('button:has-text("签到")').first();
    if (await btn.count() > 0) {
      // 先挂 waitForResponse 再点击，避免响应先到、监听还没就绪的竞态
      const waiting = page
        .waitForResponse((res) => res.url().includes('/api/user/checkin'), { timeout: CONFIG.RESPONSE_TIMEOUT })
        .catch(() => null);

      // 点击失败（Cloudflare 遮罩拦截 / 元素不可见）不能直接抛到顶层：
      // 那样只剩英文 Timeout 文案，拿不到最终地址与标题
      try {
        await btn.click({ timeout: CONFIG.RESPONSE_TIMEOUT });
      } catch (clickError) {
        console.log(`点击签到按钮失败: ${clickError.message}`);
      }

      const res = await waiting;
      if (res) {
        response = { status: res.status(), data: await res.text().catch(() => '') };
      }
    } else {
      // 没有按钮（页面结构变化 / 简化版控制台）：直接打接口，并把状态码与响应体一起取回
      const fetched = await page.evaluate(async () => {
        try {
          const res = await fetch('/api/user/checkin', { method: 'POST' });
          return { status: res.status, data: await res.text() };
        } catch (error) {
          return { error: String((error && error.message) || error) };
        }
      });

      if (fetched && !fetched.error) {
        response = fetched;
      } else if (fetched?.error) {
        console.log(`签到请求发送失败: ${fetched.error}`);
      }
    }

    const finalUrl = page.url();

    // 登录页判定必须早于响应分析：Cookie 过期时签到请求被重定向到 /login，
    // 拿到的 body 是登录页 HTML，解析只会得到「非 JSON」这种没法行动的文案
    if (finalUrl.includes('/login')) {
      return { type: 'auth_failed', message: 'Cookie 已失效，请在面板更新 ELYSIA_ACCOUNTS' };
    }

    // 3xx 说明请求被重定向但没落到登录页，按「未捕获有效响应」走带诊断的文案
    if (response && response.status >= 300 && response.status < 400) {
      console.log(`签到请求被重定向（HTTP ${response.status}），最终地址 ${finalUrl}`);
      response = null;
    }

    if (response) return analyzeResponse(response);

    // 兜底：给出能让人立刻知道下一步做什么的文案，而不是笼统的一句「未捕获」
    let pageTitle = '';
    try {
      pageTitle = await page.title();
    } catch {}

    return {
      type: 'error',
      message: `未捕获签到响应（最终地址 ${finalUrl}，页面标题 ${pageTitle || '未知'}）`,
    };

  } catch (err) {
    return { type: 'error', message: err.message };
  } finally {
    await page?.close().catch(() => {});
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
  }
}

// 主流程
async function main() {
  const notify = getNotify();
  const cookie = process.env[CONFIG.ENV];

  if (!cookie?.trim()) {
    // 配置缺失 = 「正常结束」里的配置类：文案不得命中失效/告警关键词，但按 spec 要给非零退出码 + 中文配置指引
    await sendResult(
      notify,
      'Elysia 自动签到',
      `❌ 未配置环境变量 ${CONFIG.ENV}\n\n`
        + '配置方法：浏览器打开 https://elysiver.h-e.top/console/personal 并完成登录，\n'
        + '按 F12 → Application（应用）→ Cookies → 复制 session 的值，\n'
        + `以 session=xxxx 的形式填入青龙环境变量 ${CONFIG.ENV} 后重跑。`
    );
    process.exitCode = 1;
    return;
  }

  const result = await checkin(cookie.trim());

  let notifyContent = '';
  if (result.type === 'success') {
    notifyContent = `✅ ${result.message}`;
  } else if (result.type === 'already_checked') {
    notifyContent = '⏭️ 今日已签到';
  } else if (result.type === 'maintenance') {
    // 维护属于正常跳过：文案不得含「发生异常」，否则会命中告警关键词进告警 Bot
    notifyContent = `⏭️ ${result.message}`;
  } else {
    notifyContent = `❌ 发生异常：${result.message}`;
  }

  await sendResult(notify, 'Elysia 自动签到', notifyContent);

  // 只有真失败才让青龙标红；维护 / 已签到 / 成功都不置失败码
  if (result.type === 'error' || result.type === 'auth_failed') {
    process.exitCode = 1;
  }
}

main().catch(async (err) => {
  try {
    await sendResult(getNotify(), 'Elysia 自动签到', `❌ 发生异常：执行异常: ${err.message}`);
  } catch {}
  process.exitCode = 1;
});
