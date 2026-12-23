#!/usr/bin/env node
// 把探测通过（qualified === true）的直连候选编进新的订阅，写到 dist/。
// 输入：pool/candidates.json、probe/results.json；基础订阅仍取自根目录 subscription.json。
// 用法：node build.mjs [--results probe/results.json] [--output dist/subscription.json]

import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.join(ROOT, 'dist');
const ALLOWED_CLASSES = new Set(['cms-http', 'remote-json']);
// 2026-12-15 用映匣 CLI 复检时，无尽的搜索接口（ac=detail&wd=…）恒为 HTTP 403；
// 分类/详情/播放正常。因此发布时不让它参与关键词搜索，浏览类目仍可用。
const SEARCH_DISABLED = new Set(['c_4f052c7b15fe']);

// 支持自定义探测结果文件：CI 可以把最新探测写到临时文件，只有订阅内容真的变化时才提交。
function parseArgs(argv) {
  const opts = { results: 'probe/results.json', output: 'dist/subscription.json' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--results' || a === '--output') {
      if (i + 1 >= argv.length) throw new Error(`缺少 ${a} 的参数值`);
      opts[a === '--results' ? 'results' : 'output'] = argv[++i];
    } else {
      throw new Error(`未知参数: ${a}`);
    }
  }
  return opts;
}

const args = parseArgs(process.argv.slice(2));
const readJson = async (rel) => JSON.parse(await readFile(path.resolve(ROOT, rel), 'utf8'));
const pool = await readJson('pool/candidates.json');
const results = await readJson(args.results);
const base = await readJson('subscription.json');

if (results.schemaVersion !== 1 || !Array.isArray(results.results)) {
  throw new Error(`${args.results} 不是受支持的格式，先运行 node probe/run.mjs`);
}
if (!Array.isArray(base.sites)) throw new Error('根 subscription.json 缺少 sites');
if (!Array.isArray(pool.sites)) throw new Error('pool/candidates.json 缺少 sites');

const poolById = new Map(pool.sites.map((s) => [s.id, s]));
const errors = [];
const seenKeys = new Set(base.sites.map((s) => s.key));
const seenApis = new Set(base.sites.map((s) => s.api));
const added = [];

function displayName(raw) {
  return String(raw || '').replace(/\s*\|\s*采集\s*$/u, '').replace(/\s+/g, ' ').trim();
}

for (const r of results.results) {
  if (!(r.qualified === true && r.stage === 'L4')) continue;
  const c = poolById.get(r.id);
  if (!c) { errors.push(`${r.id}: 候选池里找不到这个 id`); continue; }
  if (!ALLOWED_CLASSES.has(c.probeClass) || c.type !== 1) { errors.push(`${r.id}: 不是受支持的直连 API 候选`); continue; }
  if (c.hasSecret || (Array.isArray(c.sensitiveParams) && c.sensitiveParams.length)) { errors.push(`${r.id}: 带敏感参数，拒绝进入公开订阅`); continue; }
  if (c.api !== r.api) { errors.push(`${r.id}: 探测结果与候选池的 api 不一致，先重跑探测`); continue; }
  if (!/^https?:\/\//i.test(c.api)) { errors.push(`${r.id}: api 不是 http(s) 地址`); continue; }
  const allStagesOk = ['L1', 'L2', 'L3', 'L4'].every((k) => r.stages?.[k]?.ok === true);
  if (!allStagesOk) { errors.push(`${r.id}: qualified 标记与分阶段结果不一致`); continue; }

  const key = c.id;
  const name = displayName(c.name) || c.id;
  if (seenKeys.has(key) || seenApis.has(c.api)) { errors.push(`${r.id}: key 或 api 重复，跳过`); continue; }
  seenKeys.add(key);
  seenApis.add(c.api);
  added.push({
    key,
    name,
    type: 1,
    api: c.api,
    searchable: SEARCH_DISABLED.has(c.id) ? 0 : 1,
    quickSearch: SEARCH_DISABLED.has(c.id) ? 0 : 1,
    filterable: 1,
    _score: r.score,
    _id: c.id,
  });
}

if (errors.length) {
  throw new Error(`探测结果与候选池不一致，未写出订阅：\n- ${errors.join('\n- ')}`);
}
if (added.length === 0) throw new Error('没有通过 L4 的源，未写出订阅');

const sites = [
  ...base.sites,
  ...added.map(({ _score, _id, ...site }) => site),
];
const dist = { ...base, sites };
const outPath = path.resolve(ROOT, args.output);
await mkdir(path.dirname(outPath), { recursive: true });
await writeFile(outPath, JSON.stringify(dist, null, 2) + '\n', 'utf8');

// 基础订阅里的相对 JS 插件必须跟 JSON 同目录托管。
for (const s of base.sites) {
  if (s.type === 3 && typeof s.api === 'string' && /^\.\//.test(s.api) && s.api.endsWith('.js')) {
    await copyFile(path.join(ROOT, s.api), path.join(OUT_DIR, path.basename(s.api)));
  }
}

console.log(`已写入 ${args.output}：${base.sites.length} 个基础源 + ${added.length} 个通过验证的源`);
for (const s of added) console.log(`  ${String(s._score).padStart(3)} 分  ${s.name}  ${s.api}  [${s._id}]`);
console.log(`候选总览：${results.summary?.total ?? results.results.length} 个，L1 ${results.summary?.L1 ?? '?'}，L2 ${results.summary?.L2 ?? '?'}，L3 ${results.summary?.L3 ?? '?'}，L4 ${results.summary?.L4 ?? '?'}`);
