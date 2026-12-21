'use strict';
// veFaaS 事件函数入口：Timer 触发器通过 event.data 指定任务（sync / lottery / daily）。
// 运行时：代码目录 /opt/bytefaas 只读 → 复制到 /tmp/work；状态(data/, pipeline/out/)
// 通过软链指向 TOS 挂载点，pipeline 脚本用 __dirname 相对路径，无需改动即可读写挂载存储。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync, spawn } = require('child_process');
const { publishToGithub, downloadGhPagesData } = require('./lib/github_publish');

const CODE_DIR = '/opt/bytefaas';
const WORK_DIR = '/tmp/work';
const MOUNT = process.env.TOS_MOUNT || '/mnt/qx';
const FALLBACK = '/tmp/qx-state';
const REPO = process.env.GITHUB_REPO || 'haochuannohi0o-hub/qx-data';
const TOKEN = process.env.GITHUB_TOKEN || '';

const log = (...a) => console.log('[qx]', ...a);

function writable(p) {
  try {
    fs.mkdirSync(p, { recursive: true });
    const t = path.join(p, '.wtest');
    fs.writeFileSync(t, 'ok');
    fs.unlinkSync(t);
    return true;
  } catch (e) {
    return false;
  }
}

async function setupWorkDir() {
  execSync(`rm -rf ${WORK_DIR} && mkdir -p ${WORK_DIR}`, { stdio: 'inherit' });
  // 代码目录为只读，个别隐藏文件（.deploy.env/.pitchapi.key）可能权限受限导致 cp 非零退出，
  // 但不能因为个别文件失败就整次任务失败 —— 复制后校验关键文件即可。
  try {
    execSync(`cp -r ${CODE_DIR}/. ${WORK_DIR}/ 2>/dev/null || true`, { stdio: 'inherit' });
  } catch (e) {
    log('WARN cp 部分失败（忽略）:', String(e.message).split('\n')[0]);
  }
  for (const must of ['index.js', 'pipeline/fixtures.js', 'pipeline/live.js']) {
    if (!fs.existsSync(path.join(WORK_DIR, must))) {
      throw new Error(`代码复制不完整：缺少 ${must}`);
    }
  }

  // 优先 TOS 挂载点；未配置挂载时降级到 /tmp（仅当次实例有效，会在 summary 中告警）
  let stateDir = MOUNT;
  let persistent = writable(MOUNT);
  if (!persistent) {
    stateDir = FALLBACK;
    writable(FALLBACK);
    log(`WARN TOS 挂载不可写(${MOUNT})，降级到 ${FALLBACK}（非持久）`);
  }
  fs.mkdirSync(path.join(stateDir, 'data'), { recursive: true });
  fs.mkdirSync(path.join(stateDir, 'out'), { recursive: true });

  // 空状态首次启动：从 gh-pages 拉现有 data/*.json 作种子，避免从零开始丢历史
  const seedMarker = path.join(stateDir, 'data', 'fixtures.json');
  if (!fs.existsSync(seedMarker)) {
    if (!TOKEN) {
      log('WARN 状态为空且无 GITHUB_TOKEN，无法拉种子');
    } else {
      try {
        const r = await downloadGhPagesData(path.join(stateDir, 'data'), REPO, TOKEN);
        log('seeded from gh-pages:', JSON.stringify(r));
      } catch (e) {
        log('WARN 种子下载失败:', e.message);
      }
    }
  }

  execSync(`ln -sfn ${stateDir}/data ${WORK_DIR}/data`, { stdio: 'inherit' });
  execSync(`ln -sfn ${stateDir}/out ${WORK_DIR}/pipeline/out`, { stdio: 'inherit' });
  log('workdir ready:', WORK_DIR, 'state:', stateDir, 'persistent:', persistent);
  return { stateDir, persistent };
}

// 内容指纹：数据无变化时跳过推送，避免每 10 分钟产生空提交
function hashDataDir(dir) {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  const h = crypto.createHash('sha256');
  for (const f of files) {
    h.update(f);
    h.update(fs.readFileSync(path.join(dir, f)));
  }
  return h.digest('hex');
}

// 把数据复制到 TOS 挂载目录的 public/ 下，供小程序直连读取（绕开 jsDelivr 12 小时缓存）
function syncPublicCopy(stateDir, workDir) {
  if (stateDir !== MOUNT) return 'skipped (no mount)';
  const src = path.join(workDir, 'data');
  const dst = path.join(stateDir, 'public', 'data');
  fs.mkdirSync(dst, { recursive: true });
  const files = fs.readdirSync(src).filter((f) => f.endsWith('.json'));
  let ok = 0; const fails = [];
  for (const f of files) {
    const s = path.join(src, f);
    const d = path.join(dst, f);
    try {
      fs.copyFileSync(s, d);
      ok += 1;
    } catch (e) {
      // 旧对象可能由其它实例/工具创建，直接覆盖报 EPERM → 先删再写
      try {
        fs.rmSync(d, { force: true });
        fs.copyFileSync(s, d);
        ok += 1;
      } catch (e2) {
        fails.push(`${f}:${e2.message}`);
      }
    }
  }
  log(`public copy -> ${dst} (${ok}/${files.length} files)`);
  if (fails.length) {
    log('public copy 失败:', fails.slice(0, 3).join(' | '));
    return { ok, fail: fails.length };
  }
  return ok;
}

function runStep(name, cmd, workDir, timeoutMs, extraEnv) {
  log(`START ${name}: ${cmd}`);
  const t0 = Date.now();
  // 必须用异步子进程：execSync 会阻塞事件循环，导致平台健康检查 /v1/ping 超时、实例被重启
  return new Promise((resolve) => {
    const child = spawn('bash', ['-c', cmd], {
      cwd: workDir,
      stdio: 'inherit',
      env: { ...process.env, TZ: 'Asia/Shanghai', ...(extraEnv || {}) },
    });
    const limit = timeoutMs || 1500000;
    const timer = setTimeout(() => {
      log(`TIMEOUT ${name} (>${Math.round(limit / 1000)}s)，终止子进程`);
      child.kill('SIGKILL');
    }, limit);
    child.on('error', (e) => {
      clearTimeout(timer);
      log(`FAIL ${name}: spawn error ${e.message}`);
      resolve(false);
    });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      const sec = Math.round((Date.now() - t0) / 1000);
      if (code === 0) {
        log(`OK   ${name} (${sec}s)`);
        resolve(true);
      } else {
        log(`FAIL ${name} (${sec}s) code=${code} signal=${signal || '-'}`);
        resolve(false);
      }
    });
  });
}

// fixtures.js 拉取失败会保留旧快照（非零退出码已由 exitCode 上报），这里再用新鲜度兜底
function fixturesFresh(workDir) {
  try {
    const fx = JSON.parse(fs.readFileSync(path.join(workDir, 'data', 'fixtures.json'), 'utf8'));
    if (!fx.generatedAt) return false;
    const ageMin = (Date.now() - new Date(fx.generatedAt).getTime()) / 60000;
    log(`fixtures generatedAt=${fx.generatedAt} age=${ageMin.toFixed(1)}min matches=${(fx.matches || []).length}`);
    return ageMin < 15;
  } catch (e) {
    log(`fixturesFresh check error: ${e.message}`);
    return false;
  }
}

// Timer 触发消息可能是字符串、{data:...} 或 {body:...}，统一取出任务名
function resolveTask(event) {
  const norm = (v) => {
    if (typeof v !== 'string') return null;
    const s = v.trim();
    if (!s) return null;
    try {
      const j = JSON.parse(s);
      if (typeof j === 'string') return j.trim() || null;
      if (j && typeof j.data === 'string') return j.data.trim() || null;
      if (j && typeof j.task === 'string') return j.task.trim() || null;
    } catch (e) { /* 非 JSON，按纯文本处理 */ }
    return s;
  };
  if (!event) return 'sync';
  if (typeof event === 'string') return norm(event) || 'sync';
  if (typeof event === 'object') {
    // veFaaS HTTP 型调用会把 payload 放进 body，且常带 isBase64Encoded=true（如 c3luYw== = sync）
    let body = event.body;
    if (typeof body === 'string' && (event.isBase64Encoded || /^[A-Za-z0-9+/]+={0,2}$/.test(body.trim()))) {
      try {
        const dec = Buffer.from(body.trim(), 'base64').toString('utf8');
        if (/^[\x20-\x7e\u4e00-\u9fa5]+$/.test(dec)) body = dec;
      } catch (e) { /* 保留原值 */ }
    }
    return norm(event.data) || norm(body) || norm(event.payload) || norm(event.task) || 'sync';
  }
  return 'sync';
}

exports.handler = async (event, context) => {
  const task = resolveTask(event);
  log('==== task=', task, 'requestId=', context && context.requestId, 'event=', JSON.stringify(event));
  const t0 = Date.now();
  const summary = { task, requestId: context && context.requestId, ok: true, steps: {} };

  try {
    const st = await setupWorkDir();
    summary.stateDir = st.stateDir;
    summary.persistent = st.persistent;
    if (!st.persistent) summary.ok = false;
  } catch (e) {
    summary.ok = false;
    summary.error = 'setup failed: ' + (e.message || e);
    log(summary.error);
    throw e;
  }

  try {
    if (task === 'sync') {
      summary.steps.fixtures = await runStep('fixtures', 'node pipeline/fixtures.js', WORK_DIR);
      summary.fixturesFresh = fixturesFresh(WORK_DIR);
      if (!summary.fixturesFresh) {
        log('WARN fixtures 未刷新 — 抓取被拦截或失败，保留旧快照但不掩盖问题');
        summary.ok = false;
      }
      summary.steps.liveState = await runStep('live_state', 'node pipeline/live_state.js', WORK_DIR, 300000);
      // 历史比分随 sync 刷新：只拉近 10 天完场，避免历史页停在旧日期
      summary.steps.liveResults = await runStep('live_results', 'node pipeline/live_results.js', WORK_DIR, 300000);
      summary.steps.live = await runStep('live', 'node pipeline/live.js', WORK_DIR);
      // 战绩账本随 sync 刷新，保证高置信门槛/命中率即时生效
      summary.steps.ledger = await runStep('ledger', 'node pipeline/ledger.js', WORK_DIR, 120000);
    } else if (task === 'lottery') {
      summary.steps.dball = await runStep('dball', 'node pipeline/lottery/fetch-dball.js', WORK_DIR);
      summary.steps.slotto = await runStep('slotto', 'node pipeline/lottery/fetch-slotto.js', WORK_DIR);
    } else if (task === 'probe') {
      // 临时诊断：从云端实测大乐透接口各请求变体
      const LAPI = 'https://webapi.sporttery.cn/gateway/lottery/getHistoryPageListV1.qry';
      const MUA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
      const DUA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
      const probe = async (name, url, headers) => {
        try {
          const r = await fetch(url, { headers });
          const t = await r.text();
          return { name, status: r.status, len: t.length, head: t.slice(0, 50).replace(/\s+/g, ' ') };
        } catch (e) { return { name, error: String(e.message || e).slice(0, 80) }; }
      };
      summary.probe = [];
      const qs = (ps, pn) => `?gameNo=85&provinceId=0&pageSize=${ps}&isVerify=1&pageNo=${pn}&_t=${Date.now()}`;
      const H = { 'User-Agent': DUA, Referer: 'https://www.sporttery.cn/', Accept: 'application/json, text/plain, */*' };
      summary.probe.push(await probe('asis-ps100-p1', LAPI + qs(100, 1), H));
      await new Promise((r) => setTimeout(r, 1200));
      summary.probe.push(await probe('ps30-p1', LAPI + qs(30, 1), H));
      await new Promise((r) => setTimeout(r, 1200));
      summary.probe.push(await probe('ps100-p1-again', LAPI + qs(100, 1), H));
      await new Promise((r) => setTimeout(r, 1200));
      summary.probe.push(await probe('ps100-p2', LAPI + qs(100, 2), H));
      await new Promise((r) => setTimeout(r, 1200));
      summary.probe.push(await probe('mobile', LAPI + qs(100, 1), { ...H, 'User-Agent': MUA, Origin: 'https://m.sporttery.cn', Referer: 'https://m.sporttery.cn/' }));
      // 带 cookie
      try {
        const home = await fetch('https://www.sporttery.cn/', { headers: { 'User-Agent': MUA, 'Accept-Language': 'zh-CN,zh;q=0.9' } });
        const sc = home.headers.getSetCookie ? home.headers.getSetCookie() : [];
        const cookie = sc.map((c) => c.split(';')[0]).join('; ');
        summary.probe.push(await probe('with-cookie', LAPI + qs(100, 1), { ...H, 'User-Agent': MUA, Cookie: cookie }));
        summary.probe.push({ name: 'cookie-count', status: home.status, len: sc.length });
      } catch (e) { summary.probe.push({ name: 'home', error: String(e.message || e).slice(0, 80) }); }
      log('PROBE', JSON.stringify(summary.probe));
    } else if (task === 'daily') {
      // 云端不跑 daily.sh 里的静态站点部署（依赖本地插件），发布统一走 gh-pages
      summary.steps.daily = await runStep('daily', 'bash pipeline/daily.sh', WORK_DIR, 3300000, { SKIP_DEPLOY: '1', FORCE_RUN: '1' });
    } else {
      throw new Error('unknown task: ' + task);
    }

    // 任一步骤失败即判整体失败（避免"日志里失败、summary 里成功"）
    for (const [k, v] of Object.entries(summary.steps)) {
      if (v === false) {
        summary.ok = false;
        summary.failedStep = k;
      }
    }

    summary.publicCopy = syncPublicCopy(summary.stateDir, WORK_DIR);

    if (TOKEN) {
      const hashFile = path.join(summary.stateDir, '.publish_hash');
      const hash = hashDataDir(path.join(WORK_DIR, 'data'));
      const prev = fs.existsSync(hashFile) ? fs.readFileSync(hashFile, 'utf8').trim() : '';
      const changed = hash !== prev;
      summary.dataHash = hash.slice(0, 12);
      if (changed) {
        try {
          const pub = await publishToGithub(WORK_DIR, REPO, TOKEN, task);
          summary.steps.publish = pub;
          fs.writeFileSync(hashFile, hash);
          log('publish ok:', JSON.stringify(pub));
        } catch (pe) {
          // gh-pages 只是兜底数据源；TOS 已写入成功，这里失败不影响本次数据新鲜度
          summary.steps.publish = 'failed: ' + String(pe.message || pe).slice(0, 160);
          log('WARN gh-pages 推送失败（兜底源，不影响 TOS）:', String(pe.message || pe).slice(0, 200));
        }
      } else {
        log('data unchanged since last publish — skip push');
        summary.steps.publish = 'skipped (unchanged)';
      }
    } else {
      log('WARN GITHUB_TOKEN not set — skipping publish');
      summary.steps.publish = 'skipped (no token)';
    }
  } catch (e) {
    summary.ok = false;
    summary.error = String((e && e.message) || e);
    log('FATAL:', summary.error);
  }

  summary.elapsedSec = Math.round((Date.now() - t0) / 1000);
  log('DONE', JSON.stringify(summary));
  return {
    statusCode: 200,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(summary),
  };
};
