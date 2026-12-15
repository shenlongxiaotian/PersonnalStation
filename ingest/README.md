# 采集上游池（ingest）

`upstreams.json` 是机器可读的**来源登记表**：只记「从哪采」和实测到的结构，不存放下载内容。
所有 URL 都是第三方公开地址，随时可能失效或变内容；`observed` 只是 2026-12-15 的快照。

## 字段

| 字段 | 说明 |
|---|---|
| `id` | 稳定标识，去重和状态记录的键 |
| `kind` | `subscription-json`（订阅）、`music-source`（音乐源）、`nav-site`（导航页） |
| `enabled` | 是否进入后续采集/探测；重复别名、非订阅页为 `false` |
| `state` | `ok` / `blocked` / `duplicate` / `not-subscription` / `local` |
| `structure` | 解析后统计：sites 数、type 分布、api 形态、lives/parses、spider |
| `observed` | HTTP 状态、字节数、sha256（去重用） |

## 这次实测看到四种「源形态」

1. **直连 CMS 接口** —— `api` 是 `https://.../api.php/provide/vod/`，按标准 `provide/vod` 协议探测即可。
2. **上游自带脚本** —— `api` 是 `./py/xxx.py`、`./js/xxx.js` 这类相对路径。路径要按**订阅自身的 URL 目录**解析；拷到自己仓库要处理脚本来源和许可，只热链则依赖上游一直在线。
3. **csp_* 类名 + spider 包** —— aowu 的 87 条、newwex 的 97 条、蝴蝶的 108 条、clun 的 20 条。`api` 不是 URL，而是 jar/包里的类名；实现集中在顶层 `spider` 字段指向的文件（常伪装成 `.png`/`.jpg`，后缀 `;md5;xxx` 是校验值）。这类必须**整包**搬，单搬某条 site 没意义；同一包里不同名字可能指向同一个类（如 `csp_XBPQ` 出现 25 次）。
4. **音乐源 / 导航页** —— 两条本地 `.js` 是洛雪音乐类的 `globalThis.lx` 事件式音源，与订阅的 `export default {home...}` 完全不是同一套，**不能放进 sites**，走单独的 `music` 管线。`fish.y456y.com` 是 HTML 导航页，属于「发现源」而不是订阅。

## 对采集器/检测流水线的约束（从样本里读出来的）

- **按内容 hash 去重**：newwex 与 aiwex 字节完全一致；4 份 JSON 合计 601 条 site，原始 api 字符串有 502 个不同值；按归一化 URL / spider+类名归并后为 501 个候选。
- **快照 + 差量**：每次采集存 `sha256` 和条目 id 集合，只对新增/变化条目重新探测，避免每次全量打第三方接口。
- **令牌脱敏**：蝴蝶的 http api 里大量 `?tk=cj_...`，属于分享者个人令牌，可能绑设备。要入库先剥离/哈希掉 query 中的敏感参数，原值不要写进公开仓库。
- **csp 条目只能做包级健康**：单独测某个 `csp_*` 的 `play` 需要对应订阅内核运行环境；在没用该运行时跑通前，这些条目标 `unverified`，排序时降权，不当作已测速源。
- **脚本不可信**：第三方 js/py/jar 都在用户设备上执行，检测必须在一次性沙箱里跑（无 secret、限资源、限出网）；`spider` 的 md5 后缀要校验。
- **数据分级**：这些上游多为影视聚合/采集，部分含成人或推广条目；入库前过白名单/黑名单，检测与发布分开权限。

## 已实现的流水线

零依赖，Node >= 22，在仓库根目录运行。先抓取，再归一化：

```powershell
node ingest/fetch.mjs       # 或 npm run ingest:fetch
node ingest/normalize.mjs   # 或 npm run ingest:normalize
```

### 1. `fetch.mjs`：抓取快照

- 只处理 `enabled: true` 且 `kind: subscription-json` 的条目（音乐源、导航页跳过）。
- 原始字节写入 `ingest/.cache/<id>/raw.bin`；该目录在 `.gitignore` 里，**不进 git**。
- 每次抓取更新 `ingest/state/snapshots.json`：成功记录 `status: ok`、HTTP 状态、`finalUrl`、字节数、`sha256`、`change`（`new` / `unchanged` / `changed`）；失败记录 `status: blocked`、错误原因，并把上一次成功快照放进 `lastOk`，供下一步继续使用旧快照。
- 默认用 Node 内置 fetch（GitHub Actions 直接跑）。本机需要走系统代理时用 curl 模式：

  ```powershell
  $env:INGEST_HTTP = 'curl'; $env:HTTPS_PROXY = 'http://127.0.0.1:7897'; node ingest/fetch.mjs
  ```

  也可加 `--http curl`。`--only id1,id2` 只抓指定上游，`--attempts` / `--delay` / `--timeout` 控制重试（默认 3 次、800ms、30s）。4xx 不重试（408/425/429 除外）；`sun.json` 目前返回 403，标 blocked，不影响其他源。

### 2. `normalize.mjs`：归一化 + 去重 + 脱敏

- 优先用上游 `status: ok` 的快照，否则用 `lastOk`；读快照前校验 `sha256`。内容 hash 相同的两个上游只收一个。
- JSON 解析容忍整行 `//` 注释；空 `api` 的占位条目（如 `--- 1 ---`）跳过。
- `probeClass`：`cms-http`（type 0 或路径含 `provide/vod`）、`remote-json`（type 1）、`script-http`（相对/绝对 URL 的 .js/.py 等）、`spider-class`（`csp_*`）、`http-other` / `other`。
- 去重指纹：URL 类用规范化 URL（host 小写、去默认端口和 `#`、去尾斜杠、**去掉敏感 query**、其余 query 排序）；`csp_*` 用「规范化 spider URL + `;md5;` 值 + 类名」。相对路径先按订阅的 `finalUrl` 解析为绝对 URL。相同指纹合并为一条，保留 `aliases: [{upstream,key,name}]` 和 `sources`。
- 脱敏：查询参数 `tk`、`token`、`key`、`sign`、`password` 等敏感值在公开输出里替换成 `REDACTED`，且不参与指纹。候选 `id = c_ + sha256(fingerprint).slice(0,12)`。
- 输出两个文件：
  - `pool/candidates.json`：公开候选池（可提交）。字段：`id` / `name` / `probeClass` / `type` / `api`（已脱敏）/ `hasSecret` / `sensitiveParams` / `spider`（若有）/ `sources` / `aliases`，外加顶层 `stats`。
  - `ingest/.cache/candidates.internal.json`：内部候选池，额外含真实 `apiRaw` / `extRaw` / `spiderRaw` / `fingerprint`，**只留本地或 CI cache，不进 git**。

2026-12-15 的结果：启用 5 个上游，成功 4、blocked 1（sun）；看到 601 条，缺 api 跳过 8 条；唯一候选 **501**，合并重复 92；`cms-http` 20、`remote-json` 1、`script-http` 254、`spider-class` 226；带敏感参数的候选 186 条（`tk`）。

## 下一步（尚未实现）

- `probe/`：先做 `cms-http` / `remote-json` 的 L1 结构 → L2 API 延迟 → L3 链路 → L4 媒体首字节测速；脚本类和 spider 类留到隔离环境里再跑（见根 README 的评分方案与上面的约束）。
- 排序输出 `dist/`：`sites` 数组按分数降序；`lite` 取 Top N；附 `health` 结果页。
