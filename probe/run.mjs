#!/usr/bin/env node
// probe/run.mjs — 对已归一化的直连候选做健康探测。
//
//   node probe/run.mjs [--only id1,id2] [--proxy http://127.0.0.1:7897]
//
// 只探测 probeClass 为 cms-http / remote-json 的候选；脚本源和 spider 包不在这里执行。
// L1 结构：ac=list 必须是可解析的提供列表 JSON（code=1，list 非空）
// L2 接口延迟：同一次 ac=list 的总耗时，5s 内算通过，另按耗时给排名分
// L3 取链：用列表第一条样本请求 ac=detail，能从 vod_play_url 解出 http(s) 播放地址
// L4 媒体首字节：真正请求播放地址；HLS 走 master/variant 到首个分片，累计首字节时间
//
// 出参 probe/results.json 只保存检测结果、host 与耗时，不保存片名、剧情、播放直链或媒体内容。

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PROBE_CLASSES = new Set(['cms-http', 'remote-json']);
const L2_MAX_MS = 5000;
const MEDIA_RANGE = 512 * 1024;
const MAX_STREAM_TRIES = 3;

const USAGE = `用法: node probe/run.mjs [选项]
  --input <file>         候选池 (默认 pool/candidates.json)
  --output <file>        检测结果 (默认 probe/results.json)
  --only <a,b>           只探测这些 candidate id
  --timeout <ms>         单次 API 请求超时 (默认 15000)
  --media-timeout <ms>   单次媒体请求超时 (默认 12000)
  --proxy <url>          传给 curl 的 HTTP(S) 代理；不填则强制直连
  --help                 显示这段帮助

检测本机不发脚本、不读第三方页面里的指令；只用 curl 发受限 GET。`;

function parseArgs(argv) {
  const opts = {
    input: path.join(ROOT, 'pool', 'candidates.json'),
    output: path.join(HERE, 'results.json'),
    only: null,
    timeoutMs: 15000,
    mediaTimeoutMs: 12000,
    proxy: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const need = () => {
      if (i + 1 >= argv.length) throw new Error(`缺少 ${a} 的参数值`);
      return argv[++i];
    };
    switch (a) {
      case '--input': opts.input = path.resolve(need()); break;
      case '--output': opts.output = path.resolve(need()); break;
      case '--only': opts.only = new Set(need().split(',').map((s) => s.trim()).filter(Boolean)); break;
      case '--timeout': opts.timeoutMs = Number(need()); break;
      case '--media-timeout': opts.mediaTimeoutMs = Number(need()); break;
      case '--proxy': opts.proxy = need(); break;
      case '--help': case '-h': console.log(USAGE); process.exit(0); break;
      default: throw new Error(`未知参数: ${a}（用 --help 看用法）`);
    }
  }
  for (const k of ['timeoutMs', 'mediaTimeoutMs']) {
    if (!Number.isFinite(opts[k]) || opts[k] < 1000) throw new Error(`--${k} 至少为 1000`);
  }
  return opts;
}

const round = (n) => (Number.isFinite(n) ? Math.round(n * 10) / 10 : null);
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let tmpDir = null;
let requestSeq = 0;
let opts = null;

// 返回 { ok, status, finalUrl, contentType, ttfbMs, totalMs, bytes, body } 或 { ok:false, error }。
// 网络失败不当异常抛出：每个源得到一条可写入报告的记录。
async function curlFetch(url, { timeoutMs, rangeBytes = 0, accept = 'application/json, text/plain, */*' }) {
  const out = path.join(tmpDir, `r${++requestSeq}.bin`);
  const maxTime = Math.max(1, Math.ceil(timeoutMs / 1000));
  const args = [
    '-sS', '-L', '--connect-timeout', String(Math.min(5, maxTime)), '--max-time', String(maxTime),
    '-A', DEFAULT_UA, '-H', `Accept: ${accept}`, '--max-filesize', String(24 * 1024 * 1024),
  ];
  if (process.platform === 'win32') args.push('--ssl-no-revoke');
  if (rangeBytes > 0) args.push('--range', `0-${rangeBytes - 1}`);
  if (opts.proxy) args.push('-x', opts.proxy); else args.push('--noproxy', '*');
  args.push(
    '-o', out, '--write-out',
    '\n%{http_code}\t%{url_effective}\t%{content_type}\t%{time_starttransfer}\t%{time_total}\t%{size_download}',
    '--', url,
  );
  let stdout;
  try {
    ({ stdout } = await execFileP('curl', args, {
      windowsHide: true, timeout: timeoutMs + 4000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024, encoding: 'utf8',
    }));
  } catch (e) {
    return { ok: false, error: oneLine(e.stderr || e.message || 'curl failed').slice(0, 260) };
  }
  const last = String(stdout).trimEnd().split(/\r?\n/).pop() || '';
  const p = last.split('\t');
  if (p.length < 6) return { ok: false, error: `curl 输出不可解析: ${oneLine(last).slice(0, 180)}` };
  let body = Buffer.alloc(0);
  try { body = await readFile(out); } catch { /* 没有 body 留给上层判失败 */ }
  return {
    ok: true,
    status: Number(p[0]) || 0,
    finalUrl: p[1] || url,
    contentType: p[2] || '',
    ttfbMs: Number(p[3]) * 1000,
    totalMs: Number(p[4]) * 1000,
    bytes: body.length,
    body,
  };
}

function parseJsonBody(body) {
  let text;
  try { text = body.toString('utf8').replace(/^\uFEFF/, '').trim(); } catch { return null; }
  if (!text || (text[0] !== '{' && text[0] !== '[')) return null;
  try { return JSON.parse(text); } catch { return null; }
}

function previewBody(body) {
  return oneLine(body.toString('utf8', 0, Math.min(body.length, 120))).slice(0, 90);
}

function withQuery(api, params) {
  const u = new URL(api);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v));
  return u.href;
}

function pickSample(list) {
  const usable = list.filter((it) => it && it.vod_id !== undefined && it.vod_id !== null && it.vod_name !== undefined);
  const notTrailer = usable.filter((it) => !/(预告|花絮|片花|片段)/.test(String(it.vod_name)));
  return notTrailer[0] || usable[0] || null;
}

function extractPlayCandidates(item) {
  const urls = typeof item.vod_play_url === 'string' ? item.vod_play_url : '';
  const froms = typeof item.vod_play_from === 'string' ? item.vod_play_from.split('$$$') : [];
  const groups = urls.split('$$$');
  const seen = new Set();
  const candidates = [];
  for (let gi = 0; gi < groups.length; gi++) {
    const from = (froms[gi] || '').trim();
    for (const rawEp of groups[gi].split('#')) {
      const k = rawEp.indexOf('$');
      if (k < 0) continue;
      let raw = rawEp.slice(k + 1).trim().replace(/&amp;/g, '&');
      if (!raw) continue;
      if (raw.startsWith('//')) raw = `https:${raw}`;
      let u;
      try { u = new URL(raw); } catch { continue; }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
      if (seen.has(u.href)) continue;
      seen.add(u.href);
      const lowerPath = u.pathname.toLowerCase();
      const lowerFrom = from.toLowerCase();
      const hls = lowerPath.includes('.m3u8') || u.href.toLowerCase().includes('.m3u8') || lowerFrom.includes('m3u8');
      const direct = /\.(mp4|flv|mkv|webm|ts)(?:$|[?#])/i.test(u.href);
      candidates.push({ url: u.href, from, priority: hls ? 0 : direct ? 1 : 2 });
    }
  }
  candidates.sort((a, b) => a.priority - b.priority);
  return candidates;
}

async function probeDetail(api, sampleId) {
  const started = Date.now();
  let lastError = 'detail 未返回可播放地址';
  // MacCMS 常见两个详情别名，先 detail，不行再 videolist。
  for (const ac of ['detail', 'videolist']) {
    const url = withQuery(api, { ac, ids: String(sampleId) });
    const res = await curlFetch(url, { timeoutMs: opts.timeoutMs });
    if (!res.ok) { lastError = res.error; continue; }
    if (res.status < 200 || res.status >= 300) { lastError = `detail HTTP ${res.status}`; continue; }
    const j = parseJsonBody(res.body);
    if (!j) { lastError = `detail 非 JSON: ${previewBody(res.body)}`; continue; }
    if (j.code !== undefined && Number(j.code) !== 1) { lastError = `detail code=${j.code} ${oneLine(j.msg).slice(0, 80)}`; continue; }
    if (!Array.isArray(j.list) || j.list.length === 0) { lastError = 'detail list 为空'; continue; }
    const matching = j.list.filter((it) => String(it.vod_id) === String(sampleId));
    const ordered = [...matching, ...j.list.filter((it) => String(it.vod_id) !== String(sampleId))];
    for (const it of ordered) {
      const candidates = extractPlayCandidates(it);
      if (candidates.length) {
        return {
          ok: true,
          candidates,
          ms: Date.now() - started,
          detailRequestMs: round(res.totalMs),
          chosen: candidates[0],
        };
      }
    }
    lastError = 'detail 的 vod_play_url 中没有 http(s) 地址';
  }
  return { ok: false, error: lastError, ms: Date.now() - started };
}

function looksHtml(body, contentType = '') {
  const head = body.toString('utf8', 0, Math.min(body.length, 300)).trimStart().toLowerCase();
  return /text\/html|application\/xhtml/.test(contentType.toLowerCase())
    || head.startsWith('<!doctype html') || head.startsWith('<html') || head.startsWith('<head')
    || head.startsWith('<body') || head.startsWith('<script');
}

function looksHls(body) {
  const text = body.toString('utf8', 0, Math.min(body.length, 64)).replace(/^\uFEFF/, '').trimStart();
  return text.startsWith('#EXTM3U');
}

function classifyMedia(body, contentType = '') {
  const head = body.subarray(0, Math.min(body.length, 512)).toString('latin1');
  const ct = contentType.toLowerCase();
  if (body.length >= 12 && body.subarray(4, 8).toString('latin1') === 'ftyp') return 'mp4';
  if (body.length >= 4 && (body[0] === 0x1a && body[1] === 0x45 && body[2] === 0xdf && body[3] === 0xa3)) return 'mkv';
  if (head.startsWith('FLV') || ct.includes('x-flv')) return 'flv';
  if (body.length > 188 && (body[0] === 0x47 || body[188] === 0x47) || ct.includes('mp2t')) return 'ts';
  if (ct.startsWith('video/') || ct.startsWith('audio/')) return 'binary';
  if (ct === 'application/octet-stream' || ct === 'binary/octet-stream') return 'binary';
  return null;
}

function scoreL4(ttfbMs) {
  if (ttfbMs <= 500) return 30;
  if (ttfbMs <= 1000) return 27;
  if (ttfbMs <= 2000) return 23;
  if (ttfbMs <= 4000) return 17;
  if (ttfbMs <= 8000) return 10;
  return 5;
}

// 一次播放探测：普通文件直接取首块；HLS 则 master → 最低码率 variant → 首个分片。
async function verifyOneMedia(url) {
  const started = Date.now();
  const acc = { requests: 0, seqTtfbMs: 0 };
  const fetchChunk = async (target) => {
    const r = await curlFetch(target, {
      timeoutMs: opts.mediaTimeoutMs, rangeBytes: MEDIA_RANGE,
      accept: 'application/vnd.apple.mpegurl, application/x-mpegURL, video/*, audio/*, */*',
    });
    acc.requests++;
    if (r.ok && Number.isFinite(r.ttfbMs)) acc.seqTtfbMs += r.ttfbMs;
    return r;
  };
  const fail = (error) => ({ ok: false, error: oneLine(error).slice(0, 260) });
  let p = await fetchChunk(url);
  if (!p.ok) return fail(p.error);
  if (p.status < 200 || p.status >= 300) return fail(`media HTTP ${p.status}`);
  if (looksHtml(p.body, p.contentType)) return fail(`媒体地址返回 HTML (${p.contentType || 'no type'})`);

  if (!looksHls(p.body)) {
    const kind = classifyMedia(p.body, p.contentType);
    if (!kind) return fail(`非媒体响应: HTTP ${p.status} ${p.contentType || 'no type'} ${previewBody(p.body)}`);
    return {
      ok: true, kind, ttfbMs: round(p.ttfbMs), chainTtfbMs: round(acc.seqTtfbMs),
      totalMs: round(Date.now() - started), bytesChecked: p.bytes, requests: acc.requests,
      score: scoreL4(acc.seqTtfbMs),
    };
  }

  let playlist = p;
  for (let depth = 0; depth < 5; depth++) {
    if (playlist.status < 200 || playlist.status >= 300) return fail(`HLS HTTP ${playlist.status}`);
    if (looksHtml(playlist.body, playlist.contentType)) return fail('HLS 响应是 HTML');
    const lines = playlist.body.toString('utf8').split(/\r?\n/).map((s) => s.trim());
    const isMaster = lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'));
    let nextLine;
    if (isMaster) {
      const variants = [];
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue;
        let j = i + 1;
        while (j < lines.length && (!lines[j] || lines[j].startsWith('#'))) j++;
        if (j >= lines.length) continue;
        const bw = Number(lines[i].match(/(?:^|,)BANDWIDTH=(\d+)/)?.[1]) || Number.MAX_SAFE_INTEGER;
        variants.push({ uri: lines[j], bw });
      }
      variants.sort((a, b) => a.bw - b.bw);
      if (!variants.length) return fail('HLS master 没有 variant');
      nextLine = variants[0].uri;
    } else {
      nextLine = lines.find((l) => l && !l.startsWith('#'));
      if (!nextLine) return fail('HLS 播放列表里没有分片');
    }
    let nextUrl;
    try { nextUrl = new URL(nextLine, playlist.finalUrl).href; } catch { return fail('HLS 子地址不可解析'); }
    p = await fetchChunk(nextUrl);
    if (!p.ok) return fail(p.error);
    if (p.status < 200 || p.status >= 300) return fail(`HLS 子请求 HTTP ${p.status}`);
    if (looksHtml(p.body, p.contentType)) return fail('HLS 子响应是 HTML');
    if (looksHls(p.body)) { playlist = p; continue; }
    if (isMaster) return fail('HLS master variant 不是播放列表');
    if (!p.body.length) return fail('HLS 首个分片为空');
    return {
      ok: true, kind: 'hls', ttfbMs: round(p.ttfbMs), chainTtfbMs: round(acc.seqTtfbMs),
      totalMs: round(Date.now() - started), bytesChecked: p.bytes, requests: acc.requests,
      score: scoreL4(acc.seqTtfbMs),
    };
  }
  return fail('HLS 嵌套播放列表超过 5 层');
}

async function verifyAnyMedia(candidates) {
  const tries = candidates.slice(0, MAX_STREAM_TRIES);
  let lastError = '没有可用播放地址';
  let attempts = 0;
  for (const c of tries) {
    attempts++;
    const r = await verifyOneMedia(c.url);
    if (r.ok) return { ...r, streamTries: attempts, viaFrom: c.from || null };
    lastError = r.error || lastError;
  }
  return { ok: false, error: lastError, streamTries: attempts };
}

function scoreL2(totalMs) {
  if (totalMs <= 500) return 20;
  if (totalMs <= 1000) return 18;
  if (totalMs <= 2000) return 15;
  if (totalMs <= 4000) return 10;
  if (totalMs <= 8000) return 6;
  return 3;
}

async function main() {
  opts = parseArgs(process.argv.slice(2));
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ps-probe-'));
  const pool = JSON.parse(await readFile(opts.input, 'utf8'));
  let selected = (pool.sites || []).filter((s) => PROBE_CLASSES.has(s.probeClass));
  if (opts.only) selected = selected.filter((s) => opts.only.has(s.id));
  const missing = opts.only ? [...opts.only].filter((id) => !selected.some((s) => s.id === id)) : [];
  if (missing.length) throw new Error(`--only 里有不存在的直连候选: ${missing.join(', ')}`);

  const results = [];
  for (let i = 0; i < selected.length; i++) {
    const c = selected[i];
    const stages = {};
    const l1Url = withQuery(c.api, { ac: 'list' });
    const res = await curlFetch(l1Url, { timeoutMs: opts.timeoutMs });
    let sample = null;
    if (!res.ok) {
      stages.L1 = { ok: false, error: res.error };
    } else if (res.status < 200 || res.status >= 300) {
      stages.L1 = { ok: false, status: res.status, totalMs: round(res.totalMs), error: `HTTP ${res.status} ${previewBody(res.body)}` };
    } else {
      const j = parseJsonBody(res.body);
      let error = null;
      if (!j) error = `非 JSON 响应: ${previewBody(res.body)}`;
      else if (j.code !== undefined && Number(j.code) !== 1) error = `code=${j.code} ${oneLine(j.msg).slice(0, 100)}`;
      else if (!Array.isArray(j.list) || j.list.length === 0) error = 'list 不是非空数组';
      if (!error) {
        sample = pickSample(j.list);
        if (!sample) error = 'list 没有带 vod_id/vod_name 的条目';
      }
      stages.L1 = error
        ? { ok: false, status: res.status, totalMs: round(res.totalMs), error }
        : {
            ok: true, status: res.status, ttfbMs: round(res.ttfbMs), totalMs: round(res.totalMs), bytes: res.bytes,
            itemCount: j.list.length,
            typeCount: new Set(j.list.map((it) => it.type_id).filter((v) => v !== undefined && v !== null)).size,
            totalVideos: Number.isFinite(Number(j.total)) ? Number(j.total) : null,
          };
    }

    if (stages.L1.ok) {
      stages.L2 = {
        ok: res.totalMs <= L2_MAX_MS,
        totalMs: round(res.totalMs),
        score: scoreL2(res.totalMs),
        ...(res.totalMs > L2_MAX_MS ? { error: `总耗时 ${round(res.totalMs)}ms 超过 ${L2_MAX_MS}ms` } : {}),
      };
      const d = await probeDetail(c.api, sample.vod_id);
      if (!d.ok) {
        stages.L3 = { ok: false, error: d.error, ms: Math.round(d.ms || 0) };
      } else {
        const best = d.chosen;
        let host = null;
        try { host = new URL(best.url).host; } catch { /* 已校验 */ }
        stages.L3 = {
          ok: true, ms: Math.round(d.ms), detailRequestMs: d.detailRequestMs,
          playCandidates: d.candidates.length,
          preferredProtocol: best.priority === 0 ? 'hls' : best.priority === 1 ? 'file' : 'unknown',
          streamHost: host, viaFrom: best.from || null,
        };
        stages.L4 = await verifyAnyMedia(d.candidates);
        if (stages.L4.ok) {
          stages.L4 = {
            ok: true, kind: stages.L4.kind, ttfbMs: stages.L4.ttfbMs, chainTtfbMs: stages.L4.chainTtfbMs,
            totalMs: stages.L4.totalMs, bytesChecked: stages.L4.bytesChecked, requests: stages.L4.requests,
            score: stages.L4.score, streamTries: stages.L4.streamTries, viaFrom: stages.L4.viaFrom,
          };
        } else {
          stages.L4 = { ok: false, error: stages.L4.error || '媒体首字节失败', streamTries: stages.L4.streamTries || 0 };
        }
      }
    }

    const marks = ['L1', 'L2', 'L3', 'L4'].filter((k) => stages[k]?.ok);
    let stage = 'L0';
    for (const k of ['L1', 'L2', 'L3', 'L4']) {
      if (stages[k]?.ok) stage = k; else break;
    }
    const score = (stages.L1?.ok ? 30 : 0) + (stages.L2?.ok ? stages.L2.score : 0)
      + (stages.L3?.ok ? 20 : 0) + (stages.L4?.ok ? stages.L4.score : 0);
    const result = { id: c.id, name: c.name, probeClass: c.probeClass, type: c.type, api: c.api, stage, qualified: stage === 'L4', score, stages };
    results.push(result);
    const tail = stages.L4?.ok ? `L4 ${stages.L4.kind} ${Math.round(stages.L4.chainTtfbMs ?? stages.L4.ttfbMs)}ms` : (stages.L3?.ok ? 'L3' : (stages.L2?.ok ? 'L2' : (stages.L1?.ok ? 'L1' : 'L0')));
    console.log(`[${i + 1}/${selected.length}] ${c.name} -> ${tail}${stages.L1?.ok ? ` L1 ${Math.round(stages.L1.totalMs)}ms` : ''}${(!stages.L1?.ok && stages.L1?.error) ? ' ' + stages.L1.error : ''}`);
    if (stages.L4 && !stages.L4.ok) console.log(`    L4 fail: ${stages.L4.error}`);
    if (stages.L3 && !stages.L3.ok) console.log(`    L3 fail: ${stages.L3.error}`);
    await sleep(120);
  }

  results.sort((a, b) => b.score - a.score || (a.stages.L4?.chainTtfbMs ?? 1e12) - (b.stages.L4?.chainTtfbMs ?? 1e12) || a.id.localeCompare(b.id));
  const counts = { total: results.length, L1: 0, L2: 0, L3: 0, L4: 0 };
  for (const r of results) for (const k of ['L1', 'L2', 'L3', 'L4']) if (r.stages[k]?.ok) counts[k]++;
  const out = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    candidateSet: { totalInPool: (pool.sites || []).length, eligible: selected.length, classes: [...PROBE_CLASSES] },
    options: { timeoutMs: opts.timeoutMs, mediaTimeoutMs: opts.mediaTimeoutMs, l2MaxMs: L2_MAX_MS, usedProxy: Boolean(opts.proxy) },
    summary: { ...counts, qualified: results.filter((r) => r.qualified).length },
    results,
  };
  await writeFile(opts.output, JSON.stringify(out, null, 2) + '\n', 'utf8');
  console.log(`\n完成: ${out.summary.qualified}/${results.length} 条走通 L4；结果写入 ${opts.output}`);
}

try {
  await main();
} finally {
  if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
}
