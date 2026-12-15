#!/usr/bin/env node
// ingest/normalize.mjs — 采集第二步：快照 → 去重、分类、脱敏的候选池。
//
//   node ingest/normalize.mjs
//
// 读取 ingest/upstreams.json、ingest/state/snapshots.json 和 ingest/.cache 里的快照；
// 输出：
//   pool/candidates.json                  公开候选池（敏感参已 REDACTED，可提交）
//   ingest/.cache/candidates.internal.json 内部候选池（含真实 apiRaw / extRaw，不进 git）
// 只登记，不探测；可用性留给后面的 probe 阶段。

import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const USAGE = `用法: node ingest/normalize.mjs [选项]
  --upstreams <file>  上游登记表 (默认 ingest/upstreams.json)
  --state <file>      抓取状态 (默认 ingest/state/snapshots.json)
  --cache <dir>       快照目录 (默认 ingest/.cache)
  --out <file>        公开候选池 (默认 pool/candidates.json)
  --internal <file>   内部候选池 (默认 ingest/.cache/candidates.internal.json)
  --help              显示这段帮助`;

// 查询参数名（小写）里出现这些就视作敏感值：指纹中删除，公开输出里值替换为 REDACTED。
const SENSITIVE = new Set([
  'tk', 'token', 'access_token', 'accesstoken', 'api_key', 'apikey', 'key', 'auth', 'authorization',
  'sign', 'signature', 'uid', 'userid', 'user_id', 'username', 'password', 'passwd', 'pwd', 'secret',
  'session', 'sessionid', 'cookie', 'sid',
]);

function sha256(input) {
  return createHash('sha256').update(input).digest('hex');
}

function parseArgs(argv) {
  const opts = {
    upstreams: path.join(HERE, 'upstreams.json'),
    state: path.join(HERE, 'state', 'snapshots.json'),
    cache: path.join(HERE, '.cache'),
    out: path.join(ROOT, 'pool', 'candidates.json'),
    internal: path.join(HERE, '.cache', 'candidates.internal.json'),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const need = () => {
      if (i + 1 >= argv.length) throw new Error(`缺少 ${a} 的参数值`);
      return argv[++i];
    };
    switch (a) {
      case '--upstreams': opts.upstreams = path.resolve(need()); break;
      case '--state': opts.state = path.resolve(need()); break;
      case '--cache': opts.cache = path.resolve(need()); break;
      case '--out': opts.out = path.resolve(need()); break;
      case '--internal': opts.internal = path.resolve(need()); break;
      case '--help': case '-h': console.log(USAGE); process.exit(0); break;
      default: throw new Error(`未知参数: ${a}（用 --help 看用法）`);
    }
  }
  return opts;
}

function parseLooseJson(text) {
  const body = text.replace(/^\uFEFF/, '');
  try {
    return JSON.parse(body);
  } catch (first) {
    // 订阅里常见整行 // 注释；只删「trim 后以 // 开头」的行，尽量不误伤字符串。
    const noComments = body.split(/\r?\n/).filter((line) => !line.trimStart().startsWith('//')).join('\n');
    try {
      return JSON.parse(noComments);
    } catch (second) {
      throw new Error(`JSON 解析失败: ${second.message}`);
    }
  }
}

function collectSensitive(u) {
  const names = new Set();
  for (const k of u.searchParams.keys()) {
    if (SENSITIVE.has(k.toLowerCase())) names.add(k.toLowerCase());
  }
  return [...names].sort();
}

function maskUrl(u) {
  const m = new URL(u.href);
  for (const k of [...new Set(m.searchParams.keys())]) {
    if (SENSITIVE.has(k.toLowerCase())) m.searchParams.set(k, 'REDACTED');
  }
  if (m.username || m.password) {
    m.username = 'REDACTED';
    m.password = '';
  }
  return m.href;
}

function canonicalUrl(u) {
  const c = new URL(u.href);
  c.hash = '';
  c.hostname = c.hostname.toLowerCase();
  if ((c.protocol === 'http:' && c.port === '80') || (c.protocol === 'https:' && c.port === '443')) c.port = '';
  const kept = [...c.searchParams].filter(([k]) => !SENSITIVE.has(k.toLowerCase()));
  kept.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));
  c.search = '';
  for (const [k, v] of kept) c.searchParams.append(k, v);
  if (c.pathname.length > 1) c.pathname = c.pathname.replace(/\/+$/, '');
  return c.href;
}

function classifyUrl(type, u) {
  if (type === 0 || /provide\/vod/i.test(u.pathname)) return 'cms-http';
  if (type === 1) return 'remote-json';
  if (/\.(?:js|mjs|cjs|py)$/i.test(u.pathname)) return 'script-http';
  return 'http-other';
}

function parseSpider(rawSpider, base) {
  if (typeof rawSpider !== 'string' || !rawSpider.trim()) return null;
  let text = rawSpider.trim();
  let md5 = null;
  const m = /\s*;\s*md5\s*;\s*/i.exec(text);
  if (m) {
    md5 = text.slice(m.index + m[0].length).trim().toLowerCase() || null;
    text = text.slice(0, m.index).trim();
  }
  let u;
  try {
    u = new URL(text, base);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(u.protocol)) return null;
  return { u, md5, canonical: canonicalUrl(u), masked: maskUrl(u), raw: u.href + (md5 ? `;md5;${md5}` : '') };
}

function snapshotOfUpstream(record) {
  if (!record) return null;
  return record.status === 'ok' ? record : record.lastOk ?? null;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const registry = parseLooseJson(await readFile(opts.upstreams, 'utf8'));
  let state;
  try {
    state = JSON.parse((await readFile(opts.state, 'utf8')).replace(/^\uFEFF/, ''));
  } catch (e) {
    throw new Error(`读不到状态文件 ${opts.state}（${e.message}）；先运行 node ingest/fetch.mjs`);
  }

  const enabled = (Array.isArray(registry.upstreams) ? registry.upstreams : []).filter(
    (u) => u.enabled === true && u.kind === 'subscription-json',
  );

  const stats = {
    upstreams: { enabled: enabled.length, ok: [], blocked: [], failed: [] },
    entriesSeen: 0,
    skipped: { missingApi: 0, invalidApi: 0 },
    uniqueSites: 0,
    mergedDuplicates: 0,
    byProbeClass: {},
    byType: {},
    secretBearingSites: 0,
    sensitiveParams: [],
    duplicateContentUpstreams: [],
  };

  const records = new Map();
  const seenContent = new Map();
  let validCount = 0;

  for (const up of enabled) {
    const snap = snapshotOfUpstream(state.upstreams?.[up.id]);
    if (!snap) {
      stats.upstreams.blocked.push(up.id);
      console.warn(`跳过 ${up.id}: 没有可用快照（blocked 且无 lastOk）`);
      continue;
    }
    const rawFile = snap.rawFile || `${up.id}/raw.bin`;
    let buf;
    try {
      buf = await readFile(path.join(opts.cache, rawFile));
    } catch (e) {
      stats.upstreams.failed.push({ id: up.id, error: `读取快照失败: ${e.code || e.message}` });
      console.warn(`跳过 ${up.id}: 读取快照失败 ${e.message}`);
      continue;
    }
    const digest = sha256(buf);
    if (snap.sha256 && digest !== snap.sha256) {
      stats.upstreams.failed.push({ id: up.id, error: '快照 hash 与状态文件不一致' });
      console.warn(`跳过 ${up.id}: 快照 hash 与状态文件不一致`);
      continue;
    }
    if (seenContent.has(digest)) {
      stats.duplicateContentUpstreams.push({ id: up.id, duplicateOf: seenContent.get(digest) });
      console.warn(`跳过 ${up.id}: 内容与 ${seenContent.get(digest)} 完全相同`);
      continue;
    }
    seenContent.set(digest, up.id);

    let doc;
    try {
      doc = parseLooseJson(buf.toString('utf8'));
    } catch (e) {
      stats.upstreams.failed.push({ id: up.id, error: e.message });
      console.warn(`跳过 ${up.id}: ${e.message}`);
      continue;
    }
    if (!doc || !Array.isArray(doc.sites)) {
      stats.upstreams.failed.push({ id: up.id, error: 'JSON 里没有 sites 数组' });
      console.warn(`跳过 ${up.id}: JSON 里没有 sites 数组`);
      continue;
    }
    stats.upstreams.ok.push(up.id);

    const base = snap.finalUrl || up.url;
    for (const s of doc.sites) {
      stats.entriesSeen++;
      const rawApi = typeof s?.api === 'string' ? s.api.trim() : '';
      if (!rawApi) {
        stats.skipped.missingApi++;
        continue;
      }

      let cls;
      let fp;
      let apiPub;
      let apiRawNorm;
      let sensitiveNames = [];
      let hasSecret = false;
      let spiderPub = null;
      let spiderRaw = null;

      if (/^csp_/i.test(rawApi)) {
        cls = 'spider-class';
        const sp = parseSpider(s.spider ?? doc.spider, base);
        if (sp) {
          fp = `csp|${sp.canonical}|${sp.md5 ?? ''}|${rawApi.toLowerCase()}`;
          spiderPub = { url: sp.masked, md5: sp.md5 };
          spiderRaw = sp.raw;
        } else {
          // 没有 spider 的类名只在本上游内有意义，避免跨源误合并。
          fp = `csp|nospider:${up.id}|${rawApi.toLowerCase()}`;
        }
        apiPub = rawApi;
        apiRawNorm = rawApi;
      } else if (/^https?:\/\//i.test(rawApi) || /^\.{1,2}\//.test(rawApi)) {
        let u;
        try {
          u = new URL(rawApi, base);
        } catch {
          stats.skipped.invalidApi++;
          continue;
        }
        if (!/^https?:$/.test(u.protocol)) {
          stats.skipped.invalidApi++;
          continue;
        }
        sensitiveNames = collectSensitive(u);
        hasSecret = sensitiveNames.length > 0 || Boolean(u.username || u.password);
        cls = classifyUrl(s.type, u);
        apiPub = maskUrl(u);
        apiRawNorm = u.href;
        fp = `url|${canonicalUrl(u)}`;
      } else {
        cls = 'other';
        fp = `other|${up.id}|${rawApi.toLowerCase()}`;
        apiPub = rawApi;
        apiRawNorm = rawApi;
      }

      const alias = {
        upstream: up.id,
        key: s.key == null ? '' : String(s.key),
        name: s.name == null ? '' : String(s.name),
      };
      const typeNum = typeof s.type === 'number' && Number.isFinite(s.type) ? s.type : null;

      let c = records.get(fp);
      if (!c) {
        c = {
          id: 'c_' + sha256(fp).slice(0, 12),
          fingerprint: fp,
          name: alias.name || alias.key || '(unnamed)',
          probeClass: cls,
          type: typeNum,
          api: apiPub,
          hasSecret,
          sensitiveParams: sensitiveNames,
          ...(spiderPub ? { spider: spiderPub } : {}),
          sources: [up.id],
          aliases: [alias],
          rawApi: apiRawNorm,
          rawExt: s.ext ?? null,
          rawSpider: spiderRaw,
        };
        records.set(fp, c);
      } else {
        c.aliases.push(alias);
        if (!c.sources.includes(up.id)) c.sources.push(up.id);
        for (const p of sensitiveNames) if (!c.sensitiveParams.includes(p)) c.sensitiveParams.push(p);
        c.hasSecret = c.hasSecret || hasSecret;
        if (c.type == null && typeNum != null) c.type = typeNum;
      }
      validCount++;
    }
  }

  const recordsList = [...records.values()].sort(
    (a, b) => a.probeClass.localeCompare(b.probeClass) || a.name.localeCompare(b.name, 'zh-CN') || a.id.localeCompare(b.id),
  );

  for (const c of recordsList) {
    stats.byProbeClass[c.probeClass] = (stats.byProbeClass[c.probeClass] || 0) + 1;
    const t = c.type == null ? 'null' : String(c.type);
    stats.byType[t] = (stats.byType[t] || 0) + 1;
  }
  stats.uniqueSites = recordsList.length;
  stats.mergedDuplicates = validCount - recordsList.length;
  stats.secretBearingSites = recordsList.filter((c) => c.hasSecret).length;
  stats.sensitiveParams = [...new Set(recordsList.flatMap((c) => c.sensitiveParams))].sort();
  const generatedAt = new Date().toISOString();
  const publicSites = recordsList.map((c) => ({
    id: c.id,
    name: c.name,
    probeClass: c.probeClass,
    type: c.type,
    api: c.api,
    hasSecret: c.hasSecret,
    sensitiveParams: c.sensitiveParams,
    ...(c.spider ? { spider: c.spider } : {}),
    sources: c.sources,
    aliases: c.aliases,
  }));
  const publicById = new Map(publicSites.map((p) => [p.id, p]));
  const internalSites = recordsList.map((c) => ({
    ...publicById.get(c.id),
    fingerprint: c.fingerprint,
    apiRaw: c.rawApi,
    extRaw: c.rawExt,
    spiderRaw: c.rawSpider,
  }));

  const publicDoc = {
    version: 1,
    generatedAt,
    note: '候选池：按归一化 api / spider+类名去重并脱敏；仅登记，不代表可用。敏感参数值已替换为 REDACTED。',
    stats,
    sites: publicSites,
  };
  const internalDoc = {
    version: 1,
    generatedAt,
    note: '内部候选池：含真实 apiRaw / extRaw / spiderRaw，只放本地或 CI cache，不得提交。',
    stats,
    sites: internalSites,
  };

  await mkdir(path.dirname(opts.out), { recursive: true });
  await mkdir(path.dirname(opts.internal), { recursive: true });
  const publicText = JSON.stringify(publicDoc, null, 2) + '\n';
  const internalText = JSON.stringify(internalDoc, null, 2) + '\n';
  await writeFile(opts.out, publicText);
  await writeFile(opts.internal, internalText);

  console.log(`上游: 启用 ${stats.upstreams.enabled}，成功 ${stats.upstreams.ok.length}，blocked ${stats.upstreams.blocked.length}，失败 ${stats.upstreams.failed.length}`);
  console.log(`条目: 看到 ${stats.entriesSeen}，缺 api 跳过 ${stats.skipped.missingApi}，唯一候选 ${stats.uniqueSites}，合并重复 ${stats.mergedDuplicates}`);
  console.log(`分类: ${JSON.stringify(stats.byProbeClass)}`);
  console.log(`带敏感参数站点: ${stats.secretBearingSites}（${stats.sensitiveParams.join(', ') || '无'}）`);
  console.log(`公开候选池: ${opts.out} (${Buffer.byteLength(publicText)} bytes)`);
  console.log(`内部候选池: ${opts.internal} (${Buffer.byteLength(internalText)} bytes，不进 git)`);
  if (stats.upstreams.failed.length) {
    for (const f of stats.upstreams.failed) console.warn(`  failed ${f.id}: ${f.error}`);
  }
  if (stats.upstreams.ok.length === 0) process.exitCode = 1;
}

main().catch((e) => { console.error(e.stack || String(e)); process.exitCode = 1; });
