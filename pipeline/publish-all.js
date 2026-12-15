#!/usr/bin/env node
'use strict';
// 统一发布脚本：pipeline 产出 data/*.json 后，同时推两个数据源：
//   1. GitHub gh-pages 分支 — 兜底（jsDelivr / github.io）
//   2. 火山引擎 TOS — 小程序主用（public/data/*.json，分钟级无缓存）
// 设计：Node 原生（gh-pages 推）+ tosutil spawn（TOS 上传）
//   tosutil 签名经过官方验证，避免自己手写 TOS V4 踩坑。
//   首次运行会自动从火山引擎 CDN 下载 tosutil (linux amd64) 到 ~/.cache/tosutil/。
//
// 环境变量：
//   TASK        = sync | lottery | daily
//   DATA_DIR    = 数据目录（默认 ./data）
//   GITHUB_REPO = owner/repo
//   GITHUB_TOKEN = fine-grained token 或 GITHUB_TOKEN
//   TOS_BUCKET  = qx-pipeline-state
//   TOS_REGION  = cn-beijing
//   TOS_PREFIX  = public/data
//   VOLC_ACCESS_KEY_ID
//   VOLC_SECRET_ACCESS_KEY

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const https = require('https');
const os = require('os');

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

// ================ tosutil 定位（优先复用已安装） ================
// 1. 优先用环境变量 TOSUTIL_BIN（workflow 里可以显式指定）
// 2. 再找 Actions runner 缓存路径 /home/runner/.cache/tosutil/tosutil
// 3. 再找 macOS 本地 /tmp/tosutil
// 4. 最后才从 CDN 下载（美国 runner 可能超时，所以 workflow 里已显式安装）
const CANDIDATE_PATHS = [
  process.env.TOSUTIL_BIN,
  '/home/runner/.cache/tosutil/tosutil',    // GitHub Actions ubuntu-latest
  '/home/runner/work/_temp/.bin/tosutil',   // Actions checkout 根
  path.join(os.homedir(), '.cache', 'tosutil', 'tosutil'),
  path.join(__dirname, '..', '.bin', 'tosutil'),  // 仓库 .bin/
  '/tmp/tosutil',
].filter(Boolean);

function findTosutil() {
  for (const p of CANDIDATE_PATHS) {
    if (fs.existsSync(p) && fs.accessSync(p, fs.constants.X_OK) === undefined) {
      log(`tosutil 已存在 ${p}`);
      return p;
    }
    if (fs.existsSync(p)) {
      try { fs.chmodSync(p, 0o755); log(`tosutil 补可执行 ${p}`); return p; } catch {}
    }
  }
  return null;
}

function downloadFile(url, dest) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const file = fs.createWriteStream(dest);
    const req = https.get({ hostname: u.hostname, path: u.pathname, timeout: 120000 }, (res) => {
      if (res.statusCode !== 200) { reject(new Error(`HTTP ${res.statusCode}`)); return; }
      res.pipe(file);
      file.on('finish', () => file.close(resolve));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
  });
}

let TOSUTIL_BIN = null;
async function ensureTosutil() {
  const found = findTosutil();
  if (found) { TOSUTIL_BIN = found; return; }
  // 所有路径都没找到 → 尝试下载（3 个 mirror 备用）
  const urls = [
    'https://tos-tools.tos-cn-beijing.volces.com/4.1.4/linux/amd64/tosutil',
    'https://public-distributions.tos-cn-beijing.volces.com/tosutil/4.1.4/linux/amd64/tosutil',
    'https://tosutil-dl.tos-cn-beijing.volces.com/4.1.4/linux/amd64/tosutil',
  ];
  fs.mkdirSync(path.join(os.homedir(), '.cache', 'tosutil'), { recursive: true });
  const dest = path.join(os.homedir(), '.cache', 'tosutil', 'tosutil');
  for (const u of urls) {
    try {
      log(`尝试下载 tosutil: ${u}`);
      await downloadFile(u, dest);
      fs.chmodSync(dest, 0o755);
      TOSUTIL_BIN = dest;
      log(`tosutil 下载完成`);
      return;
    } catch (e) {
      log(`下载失败 ${u}: ${e.message}`);
      try { fs.unlinkSync(dest); } catch {}
    }
  }
  throw new Error('所有 tosutil mirror 都下载失败');
}

function downloadFile(url, dest) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const file = fs.createWriteStream(dest);
    const req = https.get({ hostname: u.hostname, path: u.pathname, timeout: 120000 }, (res) => {
      if (res.statusCode !== 200) { reject(new Error(`HTTP ${res.statusCode}`)); return; }
      res.pipe(file);
      file.on('finish', () => file.close(resolve));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
  });
}

// ================ TOS 上传（通过 tosutil spawn） ================
function spawnTosutil(argv) {
  return new Promise((resolve, reject) => {
    const p = spawn(TOSUTIL_BIN, argv, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => out += d);
    p.stderr.on('data', (d) => err += d);
    p.on('close', (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(`tosutil exit ${code}: ${(out + err).slice(-400)}`));
    });
    p.on('error', reject);
  });
}

// 写一个临时 config 文件（一次性，用完即删）
function writeTempConfig() {
  const cfgPath = path.join(os.tmpdir(), `.tos-publish-${crypto.randomBytes(6).toString('hex')}.conf`);
  fs.writeFileSync(cfgPath, `endpoint=tos-${TOS_REGION}.volces.com\nregion=${TOS_REGION}\nak=${VOLC_AK}\nsk=${VOLC_SK}\n`);
  return cfgPath;
}

async function uploadToTOS() {
  await ensureTosutil();
  const cfgPath = writeTempConfig();
  let ok = 0, fail = 0;
  const fails = [];
  const t0 = Date.now();

  try {
    for (const f of files) {
      const localFile = path.join(DATA_DIR, f);
      const tosKey = `tos://${TOS_BUCKET}/${TOS_PREFIX}/${f}`;
      try {
        await spawnTosutil(['cp', localFile, tosKey, `-conf=${cfgPath}`]);
        ok += 1;
        log(`  tos ok  ${f}`);
      } catch (e) {
        fail += 1;
        fails.push(f + ':' + e.message.split('\n')[0]);
        log(`  tos fail ${f}: ${e.message.split('\n')[0]}`);
      }
    }
  } finally {
    try { fs.unlinkSync(cfgPath); } catch {}
  }

  return { ok, fail, sec: Math.round((Date.now() - t0) / 1000), fails };
}

// ================ GitHub gh-pages 推送（REST API，纯 Node） ================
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
    const req = https.request(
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
    summary.tos = await uploadToTOS();
    log(`TOS 完成: ${summary.tos.ok}ok ${summary.tos.fail}fail (${summary.tos.sec}s)`);
    if (summary.tos.fail > 0) summary.tos.fails.slice(0, 3).forEach((f) => log(`  fail: ${f}`));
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
  if (!tosOk && !ghOk) {
    console.warn('WARN: 所有发布目标都没成功（可能是凭证没配），但不退出');
  }
  if (typeof summary.tos === 'object' && summary.tos.fail > 0) {
    console.warn(`WARN: TOS 有 ${summary.tos.fail} 个文件上传失败`);
  }
}

main().catch((e) => { console.error('FATAL uncaught:', e.message); process.exit(2); });
