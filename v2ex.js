/**
 * v2ex 每日签到 https://www.v2ex.com/
 *
 * export V2EX_COOKIE = 'xxxxx'
 * 多账号用 & 或换行
 *
 * @author Telegram@sudojia
 * @site https://blog.imzjw.cn
 * @date 2024/5/22
 *
 * const $ = new Env('V2EX每日签到')
 * cron: 0 9 * * *
 */
const initScript = require('../utils/initScript')
const {$, notify, sudojia, checkUpdate} = initScript('V2EX每日签到');
const cheerio = require('cheerio');
const https = require('https');
const v2exList = process.env.V2EX_COOKIE ? process.env.V2EX_COOKIE.split(/[\n&]/) : [];
let message = '';
let cookieJar = {};
// 接口地址
const baseUrl = 'https://www.v2ex.com';
// 请求头
const headers = {
    'Connection': `keep-alive`,
    'Accept': `text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8`,
    'Accept-Language': `zh-CN,zh;q=0.9,en;q=0.8`,
    "User-Agent": sudojia.getRandomUserAgent('PC'),
};
!(async () => {
    await checkUpdate($.name, v2exList);
    console.log(`\n已随机分配 User-Agent\n\n${headers['User-Agent']}`);
    for (let i = 0; i < v2exList.length; i++) {
        const index = i + 1;
        headers.Cookie = v2exList[i];
        cookieJar = parseCookies(v2exList[i]);
        console.log(`\n*****第[${index}]个${$.name}账号*****`);
        const isCookie = await checkCookie();
        if (!isCookie) {
            console.error('Cookie 已失效');
            await notify.sendNotify(`「Cookie失效通知」`, `${$.name}账号[${index}] Cookie 已失效，请重新登录获取 Cookie\n\n`);
            continue;
        }
        message += `📣====${$.name}账号[${index}]====📣\n`;
        await $.wait(sudojia.getRandomWait(800, 1200));
        await main();
        await $.wait(sudojia.getRandomWait(2000, 3000));
    }
    if (message) {
        await notify.sendNotify(`「${$.name}」`, `${message}`);
    }
})().catch((e) => $.logErr(e)).finally(() => $.done());

async function main() {
    await getOnce();
    await wait();
    await getInfo();
}

/**
 * 检测 Cookie 有效返回 true
 *
 * @return {Promise<boolean>}
 */
async function checkCookie() {
    try {
        const data = await sudojia.sendRequest('https://www.v2ex.com/mission/daily', 'get', headers);
        return data.indexOf('登出') > -1 || data.indexOf('/member/') > -1;
    } catch (e) {
        console.error(`检测 Cookie 状态发生异常：${e}`);
        return false;
    }
}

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

/**
 * 自带 Cookie 罐的 GET 请求，不自动跟随重定向，
 * 便于手动处理 V2EX 每次响应都会轮换的 PB3_SESSION
 *
 * @returns {Promise<{status: number, location: string, body: string}>}
 */
function v2exGet(url, referer) {
    return new Promise((resolve, reject) => {
        const reqHeaders = {
            'User-Agent': headers['User-Agent'],
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
            'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
            'Cache-Control': 'no-cache',
            'Upgrade-Insecure-Requests': '1',
            'Sec-Fetch-Dest': 'document',
            'Sec-Fetch-Mode': 'navigate',
            'Sec-Fetch-Site': referer ? 'same-origin' : 'none',
            'Sec-Fetch-User': '?1',
            'Cookie': cookieHeader(cookieJar),
        };
        if (referer) reqHeaders.Referer = referer;
        const req = https.get(url, { headers: reqHeaders }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                for (const sc of res.headers['set-cookie'] || []) {
                    const pair = sc.split(';')[0];
                    const idx = pair.indexOf('=');
                    if (idx < 0) continue;
                    cookieJar[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
                }
                resolve({
                    status: res.statusCode,
                    location: res.headers.location || '',
                    body: Buffer.concat(chunks).toString('utf8'),
                });
            });
        });
        req.setTimeout(20000, () => req.destroy(new Error('请求超时')));
        req.on('error', reject);
    });
}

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

/**
 * 获取once
 *
 * @returns {Promise<boolean>}
 */
async function getOnce() {
    try {
        const res = await v2exGet(`${baseUrl}/mission/daily`, `${baseUrl}/`);
        if (res.status !== 200 || !res.body) {
            console.error(`获取日常任务页失败：HTTP ${res.status}`);
            message += `【签到状态】获取日常任务页失败(HTTP ${res.status})\n`;
            return false;
        }
        const page = parseDailyPage(res.body);
        if (!page.loggedIn) {
            console.error('Cookie 已失效（日常任务页未登录）');
            message += `【签到状态】Cookie 已失效\n`;
            return false;
        }
        if (page.user) message += `【用户名称】${page.user}\n`;
        if (page.claimed) {
            console.log('已经签到过了');
            message += `【签到状态】已经签到过了\n`;
            if (page.days) message += `【签到统计】已连续签到${page.days}天\n`;
            return true;
        }
        const onceMatch = res.body.match(/once=(\d+)/);
        if (!onceMatch) {
            console.error('未找到签到 once 参数');
            message += `【签到状态】未找到签到参数 once\n`;
            return false;
        }
        console.log('开始签到...');
        await wait();
        return await checkIn(onceMatch[1]);
    } catch (e) {
        console.error(`获取 once 发生异常：${e}`);
        message += `【签到状态】获取 once 发生异常：${e.message || e}\n`;
        return false;
    }
}

/**
 * 签到
 *
 * @param once
 * @returns {Promise<boolean>}
 */
async function checkIn(once) {
    try {
        const redeemUrl = `${baseUrl}/mission/daily/redeem?once=${once}`;
        let res = await v2exGet(redeemUrl, `${baseUrl}/mission/daily`);
        // V2EX 领取接口固定返回 302 空响应体，需跟随重定向并带上传下来的 PB3_SESSION 才能看到结果页面
        if (res.status >= 300 && res.status < 400 && res.location) {
            res = await v2exGet(new URL(res.location, baseUrl).href, redeemUrl);
        }
        const page = parseDailyPage(res.body);
        if (page.riskControl) {
            console.error('签到失败：被 V2EX 风控拦截（提示：你的浏览器有一些奇奇怪怪的设置）');
            message += `【签到状态】签到失败：被 V2EX 风控拦截（浏览器/环境校验未通过，非 Cookie 问题）\n`;
            return false;
        }
        if (page.onceStale) {
            console.error('签到失败：once 已失效');
            message += `【签到状态】签到失败：once 参数已失效，请重新执行\n`;
            return false;
        }
        if (page.claimed) {
            console.log('签到成功');
            message += `【签到状态】签到成功！\n`;
            if (page.days) message += `【签到统计】已连续签到${page.days}天\n`;
            return true;
        }
        console.error(`签到失败：领取后页面仍显示可领取 (HTTP ${res.status})`);
        message += `【签到状态】签到失败：领取后页面仍显示可领取\n`;
        return false;
    } catch (e) {
        console.error(`签到时发生异常：${e}`);
        message += `【签到状态】签到时发生异常：${e.message || e}\n`;
        return false;
    }
}

/**
 * 获取用户信息
 *
 * @return {Promise<void>}
 */
async function getInfo() {
    try {
        const data = await sudojia.sendRequest(`${baseUrl}/balance`, 'GET', headers, {})
        const $ = cheerio.load(data);
        const balanceArea = $('.balance_area').first();
        // 提取文本内容
        const text = balanceArea.text();
        // 使用正则表达式匹配数字
        const matches = text.match(/\d+/g);
        let goldAmount = 0;
        let silverAmount = 0;
        let bronzeAmount = 0;
        // 如果匹配到三个数字，则分别赋值给金币、银币和铜币
        if (matches && matches.length === 3) {
            goldAmount = parseInt(matches[0], 10);
            silverAmount = parseInt(matches[1], 10);
            bronzeAmount = parseInt(matches[2], 10);
        } else if (matches && matches.length === 2) {
            silverAmount = parseInt(matches[0], 10);
            bronzeAmount = parseInt(matches[1], 10);
        }
        message += `【账户余额】${goldAmount}金币 ${silverAmount}银币 ${bronzeAmount}铜币\n\n`
    } catch (e) {
        console.error(`获取获取用户信息时发生异常：${e}`);
    }
}

async function wait() {
    await $.wait(sudojia.getRandomWait(2000, 3000));
}
