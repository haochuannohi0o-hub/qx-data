#!/usr/bin/env node
/* 竞彩接口可达性诊断
 *
 * 背景：GitHub Actions（境外 IP）请求 webapi.sporttery.cn 返回 567（WAF 拦截页），
 * 而 500.com 可以正常访问。这里用几种常见变体试探，结果写 data/diag.json，
 * 随部署发布出来，便于远程判断是 IP 限制、Header 校验还是 Cookie 挑战。
 */
'use strict';
const https = require('https');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'data', 'diag.json');
const API =
  'https://webapi.sporttery.cn/gateway/jc/football/getMatchCalculatorV1.qry?poolCode=hhad,had,crs,hafu,ttg&channel=c';

const UA_LINUX =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const UA_MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function req(url, headers) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const r = https.get(url, { headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => {
        body += d;
      });
      res.on('end', () =>
        resolve({
          status: res.statusCode,
          bytes: body.length,
          ms: Date.now() - t0,
          head: body.slice(0, 120).replace(/\s+/g, ' '),
          setCookie: res.headers['set-cookie'] || null
        })
      );
    });
    r.on('error', (e) => resolve({ error: e.message, ms: Date.now() - t0 }));
    r.setTimeout(20000, () => r.destroy(new Error('timeout')));
  });
}

async function main() {
  const out = { at: new Date().toISOString(), trials: {} };

  // 1. 最简请求，确认是否为 IP 级拦截
  out.trials.minimal = await req(API, { 'User-Agent': UA_LINUX });

  // 2. 补齐浏览器常见头，看是否 header 校验
  out.trials.fullHeaders = await req(API, {
    'User-Agent': UA_LINUX,
    Referer: 'https://m.sporttery.cn/',
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    Origin: 'https://m.sporttery.cn',
    Connection: 'keep-alive'
  });

  // 3. 先访问首页拿 Cookie，再带 Cookie 请求（WAF 常用于下发凭证）
  const home = await req('https://m.sporttery.cn/', {
    'User-Agent': UA_LINUX,
    Accept: 'text/html,application/xhtml+xml'
  });
  out.trials.home = { status: home.status, bytes: home.bytes, cookieCount: (home.setCookie || []).length };
  const cookie = (home.setCookie || []).map((c) => c.split(';')[0]).join('; ');
  out.trials.withCookie = await req(API, {
    'User-Agent': UA_LINUX,
    Referer: 'https://m.sporttery.cn/',
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    Cookie: cookie
  });

  // 4. 换 mac UA（部分 WAF 对非常见 UA 直接拦）
  out.trials.macUA = await req(API, {
    'User-Agent': UA_MAC,
    Referer: 'https://m.sporttery.cn/',
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9'
  });

  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));

  // 5. 备选数据源：500.com 的竞彩页（live.js 已证明该站在境外 IP 可用）
  out.sources = {};
  const pages = {
    jczqList: 'https://live.500.com/jczq.php',
    oddsHome: 'https://odds.500.com/',
    trade: 'https://trade.500.com/jczq/',
    sportteryWeb: 'https://www.sporttery.cn/'
  };
  for (const [k, u] of Object.entries(pages)) {
    const r = await req(u, {
      'User-Agent': UA_LINUX,
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'zh-CN,zh;q=0.9'
    });
    out.sources[k] = { status: r.status, bytes: r.bytes, ms: r.ms, head: (r.head || '').slice(0, 80) };
  }
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log('[diag] 备选源：');
  Object.entries(out.sources).forEach(([k, v]) => console.log(' ', k, v.status || 'ERR', v.bytes + 'B', v.ms + 'ms'));
  console.log('[diag] 结果：');
  Object.entries(out.trials).forEach(([k, v]) => {
    console.log(' ', k, v.status || v.error, v.bytes ? v.bytes + 'B' : '', v.ms + 'ms');
  });
}

main().catch((e) => {
  console.error('[diag] 失败：' + e.message);
  process.exit(0);
});

// 触发同步流水线（探测备选数据源）
