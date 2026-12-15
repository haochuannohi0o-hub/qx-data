#!/usr/bin/env node
'use strict';
// 统一发布脚本：pipeline 产出 data/*.json 后，同时推两个数据源：
//   1. GitHub gh-pages 分支 — 兜底（jsDelivr / github.io）
//   2. 火山引擎 TOS — 小程序主用（public/data/*.json，分钟级无缓存）
// 设计目标：零 npm 依赖（纯 Node 20 原生 API），GitHub Actions runner 直接跑。
//
// 环境变量：
//   TASK        = sync | lottery | daily
//   DATA_DIR    = 数据目录（默认 ./data）
//   GITHUB_REPO = owner/repo
//   GITHUB_TOKEN = fine-grained token 或 GITHUB_TOKEN
//   TOS_BUCKET  = qx-pipeline-state
//   TOS_REGION  = cn-beijing
//   TOS_PREFIX  = public/data  （TOS 对象 key 前缀，默认 public/data）
//   VOLC_ACCESS_KEY_ID
//   VOLC_SECRET_ACCESS_KEY

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ================ CLI ================
const args = process.argv.slice(2);
const TASK = env('TASK', pick(args, /--task=(\w+)/) || 'sync');
const DATA_DIR = path.resolve(env('DATA_DIR', './data'));
const GITHUB_REPO = env('GITHUB_REPO', pick(args, /--repo=(\S+)/) || '');
const GITHUB_TOKEN = env('GITHUB_TOKEN', '');
const TOS_BUCKET = env('TOS_BUCKET', 'qx-pipeline-state');
const TOS_REGION = env('TOS_REGION', 'cn-beijing');
const TOS_PREFIX = env('TOS_PREFIX', 'public/data').replace(/^\/+|\/+$/g, '');
const VOLC_AK = env('VOLC_ACCESS_KEY_ID', '');
const VOLC_SK = env('VOLC_SECRET_ACCESS_KEY', '');

function env(k, v) { return process.env[k] !== undefined ? process.env[k] : v; }
function pick(arr, re) { for (const a of arr) { const m = a.match(re); if (m) return m[1]; } return null; }

const log = (...a) => console.log(`[pub:${TASK}]`, ...a);
const files = fs.readdirSync(DATA_DIR).filter((f) => f.endsWith('.json')).sort();
log(`待发布 ${files.length} 个 json 文件 (${DATA_DIR})`);

// ================ 签名：火山引擎 TOS V4 ================
// TOS V4 兼容 AWS SigV4，但有几处差异：
//   service = 'tos', 算法前缀 'TOS4-HMAC-SHA256', header 前缀 'x-tos-'
//   必须带 x-tos-content-sha256（body 的 hex sha256，包括空串的 e3b0c...）
// 文档：https://www.volcengine.com/docs/6349/100200

function hmac(key, msg) { return crypto.createHmac('sha256', key).update(msg).digest(); }
function sha256hex(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

function tosSignHeaders(method, path, headers, bodyBuf) {
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, ''); // 20261215T123456Z
  const dateStamp = amzDate.slice(0, 8);                             // 20261215
  const bodyHash = bodyBuf ? sha256hex(bodyBuf) : sha256hex(Buffer.alloc(0));

  // Canonical Headers（小写排序）
  const allHeaders = { ...headers };
  allHeaders['host'] = `${TOS_BUCKET}.tos-${TOS_REGION}.volces.com`;
  allHeaders['x-tos-date'] = amzDate;
  allHeaders['x-tos-content-sha256'] = bodyHash;
  const canonHeaderNames = Object.keys(allHeaders).map((k) => k.toLowerCase()).sort();
  const canonHeaders = canonHeaderNames
    .map((k) => `${k}:${String(allHeaders[k]).trim()}`)
    .join('\n') + '\n';
  const signedHeader = canonHeaderNames.join(';');

  const canonicalRequest = [
    method,
    path,                  // e.g. /public/data/fixtures.json  (无 query)
    '',                    // canonical query string，PUT 不传 query
    canonHeaders,
    signedHeader,
    bodyHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${TOS_REGION}/tos/request`;
  const stringToSign = [
    'TOS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256hex(canonicalRequest),
  ].join('\n');

  const kDate = hmac(Buffer.from('TOS4' + VOLC_SK, 'utf8'), dateStamp);
  const kRegion = hmac(kDate, TOS_REGION);
  const kService = hmac(kRegion, 'tos');
  const kSigning = hmac(kService, 'request');
  const signature = hmac(kSigning, stringToSign).toString('hex');

  const auth =
    `TOS4-HMAC-SHA256 Credential=${VOLC_AK}/${credentialScope}, ` +
    `SignedHeaders=${signedHeader}, Signature=${signature}`;

  const out = {
    Host: allHeaders['host'],
    'X-Tos-Date': amzDate,
    'X-Tos-Content-Sha256': bodyHash,
    Authorization: auth,
    'Content-Type': allHeaders['content-type'] || 'application/json',
  };
  if (allHeaders['content-length']) out['Content-Length'] = allHeaders['content-length'];
  return { headers: out, path };
}

// ================ HTTP PUT（原生 https） ================
function httpsPut(url, headers, bodyBuf) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const reqHeaders = { ...headers, 'Content-Length': bodyBuf.length };
    const req = require('https').request(
      { hostname: u.hostname, path: u.pathname + u.search, method: 'PUT', headers: reqHeaders, timeout: 30000 },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString();
          if (res.statusCode >= 200 && res.statusCode < 300) resolve({ status: res.statusCode });
          else reject(new Error(`PUT ${u.pathname} -> ${res.statusCode}: ${body.slice(0, 400)}`));
        });
      }
    );
    req.on('error', reject);
    req.setTimeout(30000, () => { req.destroy(); reject(new Error('timeout')); });
    req.write(bodyBuf);
    req.end();
  });
}

// ================ TOS 上传 ================
async function uploadToTOS(filename) {
  const bodyBuf = fs.readFileSync(path.join(DATA_DIR, filename));
  const objectKey = `${TOS_PREFIX}/${filename}`;
  const { headers } = tosSignHeaders('PUT', `/${objectKey}`, {}, bodyBuf);
  const url = `https://${TOS_BUCKET}.tos-${TOS_REGION}.volces.com/${objectKey}`;
  return httpsPut(url, headers, bodyBuf);
}

// ================ GitHub gh-pages 推送（REST API） ================
function gh(method, apiPath, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const headers = {
      Authorization: 'Bearer ' + GITHUB_TOKEN,
      'User-Agent': 'qx-bot',
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
    const req = require('https').request(
      { hostname: 'api.github.com', path: apiPath, method, headers, timeout: 30000 },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString();
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try { resolve(JSON.parse(body)); } catch { resolve(body); }
          } else {
            reject(new Error(`GitHub ${method} ${apiPath} -> ${res.statusCode}: ${body.slice(0, 400)}`));
          }
        });
      }
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function pushToGithub() {
  if (!GITHUB_REPO) throw new Error('GITHUB_REPO not set');
  if (!GITHUB_TOKEN) throw new Error('GITHUB_TOKEN not set');

  const ref = await gh('GET', `/repos/${GITHUB_REPO}/git/ref/heads/gh-pages`);
  const baseTreeSha = (await gh('GET', `/repos/${GITHUB_REPO}/git/commits/${ref.object.sha}`)).tree.sha;

  const tree = [];
  for (const f of files) {
    const buf = fs.readFileSync(path.join(DATA_DIR, f));
    const blob = await gh('POST', `/repos/${GITHUB_REPO}/git/blobs`, {
      content: buf.toString('base64'), encoding: 'base64',
    });
    tree.push({ path: `data/${f}`, mode: '100644', type: 'blob', sha: blob.sha });
  }
  const newTree = await gh('POST', `/repos/${GITHUB_REPO}/git/trees`, { base_tree: baseTreeSha, tree });
  const newCommit = await gh('POST', `/repos/${GITHUB_REPO}/git/commits`, {
    message: `${TASK} ${new Date().toISOString()}`, tree: newTree.sha, parents: [ref.object.sha],
  });
  await gh('PATCH', `/repos/${GITHUB_REPO}/git/refs/heads/gh-pages`, { sha: newCommit.sha, force: true });
  return { files: files.length, commit: newCommit.sha.slice(0, 8) };
}

// ================ 主流程 ================
async function main() {
  const summary = { task: TASK, tos: null, github: null };

  if (VOLC_AK && VOLC_SK) {
    log(`TOS 直传开始 (${TOS_BUCKET}/${TOS_REGION}/${TOS_PREFIX}/)`);
    const t0 = Date.now();
    let ok = 0, fail = 0;
    const fails = [];
    // 4 路并发，actions runner 网络不错
    const q = files.slice();
    const worker = async () => {
      while (q.length) {
        const f = q.shift();
        try {
          await uploadToTOS(f);
          ok += 1;
          log(`  tos ok  ${f}`);
        } catch (e) {
          fail += 1;
          fails.push(f + ':' + e.message);
          log(`  tos fail ${f}: ${e.message}`);
        }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    summary.tos = { ok, fail, sec: Math.round((Date.now() - t0) / 1000), fails };
    log(`TOS 完成: ${ok}ok ${fail}fail (${summary.tos.sec}s)`);
  } else {
    log('WARN VOLC_ACCESS_KEY_ID/VOLC_SECRET_ACCESS_KEY 未设置，跳过 TOS');
    summary.tos = 'skipped (no creds)';
  }

  if (GITHUB_REPO && GITHUB_TOKEN) {
    log(`gh-pages 开始`);
    try {
      const r = await pushToGithub();
      summary.github = r;
      log(`gh-pages done commit=${r.commit} files=${r.files}`);
    } catch (e) {
      summary.github = { error: e.message };
      log(`gh-pages FAIL: ${e.message}`);
    }
  } else {
    log('WARN GITHUB_REPO/GITHUB_TOKEN 未设置，跳过 gh-pages');
    summary.github = 'skipped (no token)';
  }

  console.log('--- summary ---');
  console.log(JSON.stringify(summary, null, 2));
  const tosOk = typeof summary.tos === 'object' && summary.tos.fail === 0;
  const ghOk = typeof summary.github === 'object' && summary.github.commit;
  const allTriedFailed = (summary.tos && summary.tos.fails) || (typeof summary.github === 'object' && summary.github.error);
  // 至少一条路成功就算整体 ok，允许单路失败（TOS 可能短时不可用、gh-pages 可能被限流）
  if (!tosOk && !ghOk) {
    console.warn('WARN: 所有发布目标都没成功（可能是凭证没配），但不退出');
  }
  if (typeof summary.tos === 'object' && summary.tos.fail > 0) {
    console.warn(`WARN: TOS 有 ${summary.tos.fail} 个文件上传失败，具体见 fails 列表`);
  }
}

main().catch((e) => { console.error('FATAL uncaught:', e.message); process.exit(2); });
