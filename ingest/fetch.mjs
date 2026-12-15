#!/usr/bin/env node
// ingest/fetch.mjs — 采集第一步：抓取上游订阅快照。
//
//   node ingest/fetch.mjs [--only id1,id2] [--attempts 3] [--http native|curl]
//
// 读取 ingest/upstreams.json 里 enabled 且 kind=subscription-json 的条目：
//   - 成功：原始字节写入 ingest/.cache/<id>/raw.bin，状态写 ingest/state/snapshots.json
//   - 失败：标 blocked，保留上一次成功快照的 lastOk（第二步仍可用旧快照）
// 只做抓取和 hash，不解析、不发布。.cache 不进 git。

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileP = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const USAGE = `用法: node ingest/fetch.mjs [选项]
  --upstreams <file>  上游登记表 (默认 ingest/upstreams.json)
  --cache <dir>       快照目录 (默认 ingest/.cache)
  --state <file>      状态文件 (默认 ingest/state/snapshots.json)
  --only <a,b>        只处理这些 upstream id
  --attempts <n>      每个源最多尝试次数 (默认 3；4xx 不重试，408/425/429/5xx 除外)
  --delay <ms>        重试退避基数 (默认 800，按 2 的幂递增)
  --timeout <ms>      单次请求超时 (默认 30000)
  --http native|curl  请求实现：native=内置 fetch；curl=调用系统 curl（本地走代理时用）
  --help              显示这段帮助
环境变量 INGEST_HTTP 可设默认的 --http。`;

class HttpError extends Error {
  constructor(res) {
    const snippet = res.body
      ? res.body.toString('utf8', 0, Math.min(res.body.length, 200)).replace(/\s+/g, ' ').trim()
      : '';
    super(`HTTP ${res.status}${snippet ? `: ${snippet}` : ''}`);
    this.name = 'HttpError';
    this.httpStatus = res.status;
    this.retryable = res.status === 408 || res.status === 425 || res.status === 429 || res.status >= 500;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function parseArgs(argv) {
  const opts = {
    upstreams: path.join(HERE, 'upstreams.json'),
    cache: path.join(HERE, '.cache'),
    state: path.join(HERE, 'state', 'snapshots.json'),
    only: null,
    attempts: 3,
    delayMs: 800,
    timeoutMs: 30000,
    http: process.env.INGEST_HTTP || 'native',
    ua: DEFAULT_UA,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const need = () => {
      if (i + 1 >= argv.length) throw new Error(`缺少 ${a} 的参数值`);
      return argv[++i];
    };
    switch (a) {
      case '--upstreams': opts.upstreams = path.resolve(need()); break;
      case '--cache': opts.cache = path.resolve(need()); break;
      case '--state': opts.state = path.resolve(need()); break;
      case '--only': opts.only = new Set(need().split(',').map((s) => s.trim()).filter(Boolean)); break;
      case '--attempts': opts.attempts = Number(need()); break;
      case '--delay': opts.delayMs = Number(need()); break;
      case '--timeout': opts.timeoutMs = Number(need()); break;
      case '--http': opts.http = need(); break;
      case '--help': case '-h': console.log(USAGE); process.exit(0); break;
      default: throw new Error(`未知参数: ${a}（用 --help 看用法）`);
    }
  }
  if (!['native', 'curl'].includes(opts.http)) throw new Error(`--http 只能是 native 或 curl，收到 ${opts.http}`);
  for (const k of ['attempts', 'delayMs', 'timeoutMs']) {
    if (!Number.isFinite(opts[k]) || opts[k] < 0) throw new Error(`--${k} 不是合法数字`);
  }
  if (opts.attempts < 1) throw new Error('--attempts 至少为 1');
  return opts;
}

async function nativeGet(url, timeoutMs, ua) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'User-Agent': ua, Accept: 'application/json, text/plain, */*' },
    });
    const body = Buffer.from(await res.arrayBuffer());
    return { status: res.status, finalUrl: res.url, contentType: res.headers.get('content-type') || '', body };
  } catch (e) {
    const detail = timedOut ? `timeout after ${timeoutMs}ms` : e?.cause?.code ? `${e.cause.code}: ${e.message}` : e.message;
    throw new Error(`fetch failed: ${detail}`);
  } finally {
    clearTimeout(timer);
  }
}

async function curlGet(url, timeoutMs, ua) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'ps-ingest-'));
  const bodyPath = path.join(tmp, 'body.bin');
  const maxTime = Math.max(1, Math.ceil(timeoutMs / 1000));
  const args = [
    '-sS', '-L', '--max-time', String(maxTime), '--connect-timeout', String(Math.min(15, maxTime)),
    '-A', ua, '-H', 'Accept: application/json, text/plain, */*',
    '-o', bodyPath, '-w', '\n%{http_code}\n%{url_effective}\n%{content_type}', '--', url,
  ];
  try {
    let stdout;
    try {
      ({ stdout } = await execFileP('curl', args, { maxBuffer: 4 * 1024 * 1024, windowsHide: true }));
    } catch (e) {
      const detail = String(e.stderr || e.message || '').trim().replace(/\s+/g, ' ').slice(0, 300);
      throw new Error(`curl failed: ${detail}`);
    }
    // 格式以 "\n%{http_code}\n%{url_effective}\n%{content_type}" 结尾：
    // content_type 为空时最后一项是空串，所以不要先 trim 掉结尾换行。
    const lines = stdout.split(/\r?\n/);
    const contentType = lines.pop() ?? '';
    const finalUrl = lines.pop() ?? url;
    const status = Number(lines.pop() ?? 0);
    let body;
    try { body = await readFile(bodyPath); } catch { body = Buffer.alloc(0); }
    return { status, finalUrl, contentType, body };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

async function httpGet(url, opts) {
  return opts.http === 'curl'
    ? curlGet(url, opts.timeoutMs, opts.ua)
    : nativeGet(url, opts.timeoutMs, opts.ua);
}

async function fetchWithRetry(url, opts) {
  let last = null;
  for (let attempt = 1; attempt <= opts.attempts; attempt++) {
    let err = null;
    let res = null;
    try {
      res = await httpGet(url, opts);
    } catch (e) {
      err = e;
    }
    if (res && res.status >= 200 && res.status < 300) return { ...res, attempts: attempt };
    if (res) err = new HttpError(res);
    err.attempts = attempt;
    last = err;
    if (err.retryable === false) break;
    if (attempt < opts.attempts) await sleep(opts.delayMs * 2 ** (attempt - 1));
  }
  throw last;
}

function snapshotOf(record) {
  if (!record) return null;
  if (record.status === 'ok') return record;
  return record.lastOk ?? null;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const registry = JSON.parse((await readFile(opts.upstreams, 'utf8')).replace(/^\uFEFF/, ''));
  const all = Array.isArray(registry.upstreams) ? registry.upstreams : [];
  const wanted = all.filter(
    (u) => u.enabled === true && u.kind === 'subscription-json' && typeof u.url === 'string' && (!opts.only || opts.only.has(u.id)),
  );
  const skippedKinds = all.filter((u) => u.enabled === true && u.kind !== 'subscription-json');

  let state = { version: 1, updatedAt: null, upstreams: {} };
  try {
    const prev = JSON.parse((await readFile(opts.state, 'utf8')).replace(/^\uFEFF/, ''));
    if (prev && typeof prev === 'object' && prev.upstreams) state = prev;
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn(`warn: 状态文件读不了（${e.message}），从空状态开始`);
  }

  const results = [];
  for (const u of wanted) {
    if (!/^[A-Za-z0-9._-]+$/.test(u.id)) throw new Error(`upstream id 不合规: ${u.id}`);
    const prev = state.upstreams?.[u.id];
    const prevSnap = snapshotOf(prev);
    const prevOk = prevSnap
      ? { fetchedAt: prevSnap.fetchedAt, http: prevSnap.http, finalUrl: prevSnap.finalUrl,
          contentType: prevSnap.contentType ?? null, bytes: prevSnap.bytes, sha256: prevSnap.sha256,
          rawFile: prevSnap.rawFile || `${u.id}/raw.bin` }
      : null;
    const fetchedAt = new Date().toISOString();
    try {
      const res = await fetchWithRetry(u.url, opts);
      const digest = sha256(res.body);
      const bytes = res.body.length;
      const rawFile = `${u.id}/raw.bin`;
      const dir = path.join(opts.cache, u.id);
      await mkdir(dir, { recursive: true });
      const finalPath = path.join(dir, 'raw.bin');
      const tmpPath = `${finalPath}.tmp-${process.pid}`;
      await writeFile(tmpPath, res.body);
      await rename(tmpPath, finalPath);
      const change = !prevSnap ? 'new' : prevSnap.sha256 === digest ? 'unchanged' : 'changed';
      state.upstreams[u.id] = {
        status: 'ok', url: u.url, fetchedAt, attempts: res.attempts, http: res.status,
        finalUrl: res.finalUrl || u.url, contentType: res.contentType || null,
        bytes, sha256: digest, change, rawFile,
      };
      results.push({ id: u.id, status: 'ok', bytes, sha: digest.slice(0, 8), change, attempts: res.attempts });
    } catch (e) {
      const rec = {
        status: 'blocked', url: u.url, fetchedAt, attempts: e.attempts ?? null,
        http: e.httpStatus ?? null, error: String(e.message).replace(/\s+/g, ' ').slice(0, 300),
        lastOk: prevOk,
      };
      state.upstreams[u.id] = rec;
      results.push({ id: u.id, status: 'blocked', error: rec.error, keptLastOk: !!prevOk });
    }
  }

  state.version = 1;
  state.updatedAt = new Date().toISOString();
  await mkdir(path.dirname(opts.state), { recursive: true });
  await writeFile(opts.state, JSON.stringify(state, null, 2) + '\n');

  console.log(`抓取 ${results.length} 个订阅上游（http=${opts.http}）`);
  for (const r of results) {
    if (r.status === 'ok') {
      console.log(`  ok       ${r.id.padEnd(22)} ${String(r.bytes).padStart(6)} bytes  sha ${r.sha}  ${r.change}  attempts=${r.attempts}`);
    } else {
      console.log(`  blocked  ${r.id.padEnd(22)} ${r.error}${r.keptLastOk ? '  (沿用 lastOk)' : ''}`);
    }
  }
  if (skippedKinds.length) {
    console.log('跳过非订阅上游: ' + skippedKinds.map((u) => `${u.id} (${u.kind})`).join(', '));
  }
  const okCount = results.filter((r) => r.status === 'ok').length;
  if (results.length > 0 && okCount === 0) process.exitCode = 1;
}

main().catch((e) => { console.error(e.stack || String(e)); process.exitCode = 1; });
