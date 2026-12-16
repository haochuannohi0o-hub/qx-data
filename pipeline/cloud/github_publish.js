'use strict';
// 用 GitHub REST API（git blob/tree/commit/refs）一次性把 data/*.json 推到 gh-pages 分支，
// 再调 purge.jsdelivr.net 清缓存。全程内置 https，无第三方依赖。
const https = require('https');
const fs = require('fs');
const path = require('path');

function gh(method, repo, token, apiPath, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const headers = {
      Authorization: 'token ' + token,
      'User-Agent': 'qx-bot',
      Accept: 'application/vnd.github+json',
    };
    if (data) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(data);
    }
    const req = https.request(
      { hostname: 'api.github.com', path: apiPath, method, headers, timeout: 30000 },
      (res) => {
        let chunks = '';
        res.on('data', (c) => (chunks += c));
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try { resolve(JSON.parse(chunks)); } catch { resolve(chunks); }
          } else {
            reject(new Error(`GitHub ${method} ${apiPath} -> ${res.statusCode}: ${chunks.slice(0, 400)}`));
          }
        });
      }
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

// 通用下载：硬超时 + 单次重定向，返回 Buffer
function httpGetBuffer(urlStr, timeoutMs, headers) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, v) => { if (!settled) { settled = true; fn(v); } };
    const req = https.get(urlStr, { headers: headers || {}, timeout: timeoutMs }, (res) => {
      if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        httpGetBuffer(res.headers.location, timeoutMs, headers).then((b) => done(resolve, b), (e) => done(reject, e));
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        done(reject, new Error(`HTTP ${res.statusCode} ${urlStr.slice(0, 90)}`));
        return;
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => done(resolve, Buffer.concat(chunks)));
      res.on('error', (e) => done(reject, e));
    });
    // 硬超时：防止国内网络到 GitHub CDN 卡死拖住整个实例
    req.setTimeout(timeoutMs, () => { req.destroy(); done(reject, new Error(`timeout ${timeoutMs}ms`)); });
    req.on('error', (e) => done(reject, e));
  });
}

const JSDELIVR = 'https://cdn.jsdelivr.net/gh';
const GH_RAW = 'https://raw.githubusercontent.com';

// 从 gh-pages 分支的 data/ 目录下载现有状态，作为函数首次启动的种子。
// 走 jsDelivr（国内可达）+ GitHub raw 兜底；单文件硬超时，避免卡死。
async function downloadGhPagesData(destDir, repo, token) {
  fs.mkdirSync(destDir, { recursive: true });
  const list = await gh('GET', repo, token, `/repos/${repo}/contents/data?ref=gh-pages`);
  if (!Array.isArray(list)) throw new Error('unexpected contents response');
  const files = list.filter((f) => f.type === 'file' && f.name.endsWith('.json'));
  console.log('[seed] files to fetch:', files.length);
  let ok = 0;
  const failed = [];
  const queue = files.slice();
  const worker = async () => {
    while (queue.length) {
      const f = queue.shift();
      const dest = path.join(destDir, f.name);
      let lastErr = null;
      for (const src of [
        `${JSDELIVR}/${repo}@gh-pages/data/${f.name}`,
        `${GH_RAW}/${repo}/gh-pages/data/${f.name}?t=${Date.now()}`,
      ]) {
        try {
          const buf = await httpGetBuffer(src, 15000, { 'User-Agent': 'qx-bot' });
          if (!buf.length) throw new Error('empty body');
          fs.writeFileSync(dest, buf);
          ok += 1;
          console.log(`[seed] ok ${f.name} (${Math.round(buf.length / 1024)}KB)`);
          lastErr = null;
          break;
        } catch (e) {
          lastErr = e;
        }
      }
      if (lastErr) {
        failed.push(f.name + ':' + lastErr.message);
        console.log(`[seed] fail ${f.name}: ${lastErr.message}`);
      }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  return { ok, total: files.length, failed };
}

// 清 jsDelivr 缓存（s-maxage=43200，不清会拿到 12 小时前的旧数据）
function purge(repo, file) {
  return new Promise((resolve) => {
    const url = `https://purge.jsdelivr.net/gh/${repo}@gh-pages/data/${file}.json`;
    const req = https.get(url, { timeout: 20000 }, () => resolve());
    req.setTimeout(20000, () => { req.destroy(); resolve(); });
    req.on('error', () => resolve());
  });
}

// 各任务需要及时刷新的文件（对齐原 GitHub Actions 的 purge 范围）
const PURGE_BY_TASK = {
  sync: ['fixtures', 'live', 'track', 'prematch'],
  lottery: ['dball', 'slotto'],
  daily: ['fixtures', 'live', 'track', 'prematch', 'dball', 'slotto', 'metrics', 'results', 'pred_archive', 'injury-adjust', 'injuries', 'intel', 'upset', 'ucl_history', 'calibration', 'history_rejects', 'weather_history', 'live_state'],
};

async function publishToGithub(workDir, repo, token, task) {
  if (!token) throw new Error('GITHUB_TOKEN not set');
  const dataDir = path.join(workDir, 'data');
  const files = fs
    .readdirSync(dataDir)
    .filter((f) => f.endsWith('.json'))
    .sort();

  const ref = await gh('GET', repo, token, `/repos/${repo}/git/ref/heads/gh-pages`);
  const commitSha = ref.object.sha;
  const commit = await gh('GET', repo, token, `/repos/${repo}/git/commits/${commitSha}`);
  const baseTree = commit.tree.sha;

  const tree = [];
  for (const f of files) {
    const content = fs.readFileSync(path.join(dataDir, f));
    const blob = await gh('POST', repo, token, `/repos/${repo}/git/blobs`, {
      content: content.toString('base64'),
      encoding: 'base64',
    });
    tree.push({ path: `data/${f}`, mode: '100644', type: 'blob', sha: blob.sha });
  }

  const newTree = await gh('POST', repo, token, `/repos/${repo}/git/trees`, {
    base_tree: baseTree,
    tree,
  });
  const newCommit = await gh('POST', repo, token, `/repos/${repo}/git/commits`, {
    message: `${task} ${new Date().toISOString()}`,
    tree: newTree.sha,
    parents: [commitSha],
  });
  await gh('PATCH', repo, token, `/repos/${repo}/git/refs/heads/gh-pages`, {
    sha: newCommit.sha,
    force: true,
  });

  const purgeList = PURGE_BY_TASK[task] || PURGE_BY_TASK.sync;
  const purged = [];
  await Promise.all(
    purgeList.map(async (f) => {
      await purge(repo, f);
      purged.push(f);
    })
  );
  return { files: files.length, commit: newCommit.sha.slice(0, 8), purged: purged.length };
}

module.exports = { publishToGithub, downloadGhPagesData };
