# PersonnalStation · 订阅源与验证流水线

这个目录有一份**已经跑通**的基础订阅（`subscription.json` + `open-archive.js`），
以及把候选池变成新版订阅的完整方法。下面先说机制，再说怎么用。

---

## 一、订阅到底是什么

播放器本身**不带任何片源**，它只是一个外壳。你导入的"订阅"，
本质就是一个 JSON 文件（或它的 URL），告诉播放器：

| 字段 | 作用 |
|---|---|
| `sites` | 点播源列表：每个源怎么拿数据、怎么搜、怎么取剧集 |
| `lives` | 直播源：m3u / txt 频道列表 |
| `parses` | 解析器：把"网页播放地址"还原成真实 m3u8/mp4 的服务 |
| `flags` / `ijk` / `ads` | 播放器选项、软硬解、去广告规则 |

所以"订阅源"不是视频文件，是一张**取数说明书**。视频始终从原始站点拉流。

---

## 二、`sites` 里四种 type 的差别

这是理解"订阅源生态"的关键：

| type | 名称 | `api` 填什么 | 谁来写解析逻辑 |
|---|---|---|---|
| **0** | CMS / 采集接口 | 一个 `.../api.php/provide/vod/` 地址 | 不用写。站点已经按标准返回 JSON |
| **1** | 远程 JSON | 一个返回固定结构的 JSON 接口 | 不用写 |
| **3** | JS 插件（drpy/hipy 风格） | 一个 `.js` 文件 URL | 你写 6 个函数 |
| **4** | JAR 插件 | 一个 `.jar` URL + `--api csp_Xxx` | Java 作者写 |

**type 0 是市面上 90% 订阅的来源。** 这类站用苹果 CMS（MacCMS）搭，自带一套
`provide/vod` 接口，返回结构固定的 JSON：

```
?ac=list               → 分类列表
?ac=videolist&t=1&pg=1 → 分类下的影片
?ac=detail&ids=123     → 详情 + 播放地址
?wd=关键词              → 搜索
```

写订阅的人根本不用碰网页结构，只要把域名塞进 `api` 字段就行 —— 这就是为什么
"采集站"换域名、订阅就整批失效，也是为什么订阅需要频繁更新。

**type 3 是"自己造数据"的路子。** 当目标站没有标准接口（或者你想接一个完全
不同的数据源），就写一个 JS 文件，导出这几个函数：

```js
export default { init, home, homeVod, category, detail, search, play };
```

播放器在桌面端用 Node 跑，在手机端用 QuickJS 跑，
所以只能用它预置的 `req()`、`pdfh`/`pdfa`（cheerio）等全局函数，
不能用 `require`、`process`、`Buffer` 的花样用法。

---

## 三、一份订阅是怎么"生成"出来的

真实流程是这样，跟写爬虫没区别：

1. **选题材**：找一个数据稳定、授权干净的来源。
2. **找数据入口**：优先找官方/半官方 API，其次才是抓 HTML。
3. **映射字段**：把来源的字段翻译成 `vod_*` 字段。
4. **写 6 个函数**：`home`（分类）、`category`（列表）、`detail`（剧集）、
   `search`、`play`（出直链）、`homeVod`（首页推荐）。
5. **本地验证**：完整走一遍
   `home → category → detail → play → 拉媒体首字节`。
6. **分发**：把 `subscription.json` 和 `.js` 扔到一个能公开访问的地址上，
   把 URL 给用户。**订阅的本质就是一个 URL。**

第 6 步是生态里最脆的一环：`api: "./open-archive.js"` 是相对路径，
必须和 JSON 同目录托管；换了托管位置就要改路径。

---

## 四、本目录这份源做了什么

`open-archive.js` 接的是 **Internet Archive（archive.org）的开放影片库**：
主要是版权过期的老电影、默片、经典动画。

| 方法 | 实现 |
|---|---|
| `home` | 返回 6 个分类（长片 / 默片 / 经典动画 / 动画短片 / 短片 / 全部） |
| `homeVod` | 按下载量取长片首页 |
| `category` | `advancedsearch.php` 按 collection + 分页查询，24 条/页 |
| `detail` | `metadata/{id}` 取文件列表，筛出 mp4/m4v/webm/ogv 当剧集 |
| `search` | `title:(关键词) AND mediatype:movies` |
| `play` | 直接返回 `archive.org/download/...` 直链，`parse: 0` |

已验证（桌面 Node 运行时 / 手机 QuickJS 运行时，两条都过）：

```
PASS 开放影视库   javascript 5.0s · MP4
PASS 开放影视库   javascript 3.9s · MP4
```

链路包含媒体首字节校验。注意：archive.org 是用户上传的开放图书馆，
大多数条目属公共领域或开放许可，但并非每一件都无争议，使用前可看条目的 rights 字段。

---

## 五、怎么用（已托管到 GitHub，公网可直接用）

订阅地址（jsDelivr，推荐）：

```
https://cdn.jsdelivr.net/gh/shenlongxiaotian/PersonnalStation@main/subscription.json
```

备用地址（GitHub Raw）：

```
https://raw.githubusercontent.com/shenlongxiaotian/PersonnalStation/main/subscription.json
```

在播放器的「设置 › 订阅」里填上面任意一个地址即可，
**不需要电脑开着，也不需要同 Wi-Fi**。

原理：仓库根目录同时放着 `subscription.json` 和 `open-archive.js`，
`subscription.json` 里 `api` 写的是 `./open-archive.js`，
播放器按订阅地址所在目录解析成
`https://cdn.jsdelivr.net/gh/.../open-archive.js`。
**JSON 和 JS 必须同目录**，少一个就会报"依赖 open-archive.js"。

更新订阅：改完仓库里的文件（push 到 `main`）即可。
jsDelivr 的 `@main` 有缓存，若没立刻生效可访问
`https://purge.jsdelivr.net/gh/shenlongxiaotian/PersonnalStation@main/subscription.json` 清缓存，
或改用 commit 号 / `@latest`。

---

## 六、这套机制的现实约束

- **采集站换域名就全挂**：`api` 写死域名，没有自动发现机制，只能等订阅作者更新。
- **解析器是另一条命脉**：很多源的 `play` 只能给出网页地址，需要 `parses`
  里的解析服务二次转换；解析服务挂了，源看起来"能搜到但播不了"。
- **跨源搜索是并发的**：所有 `searchable: 1` 的源同时被搜，结果陆续合并。
  所以源越多，首屏越慢，也越容易触发限流。
- **手机端运行时更窄**：QuickJS 没有 Node 的完整 API，堆也小，
  抓大页面、跑重正则的源在手机上会比桌面上更容易崩。
- **法律边界**：订阅源只是说明书，但指向盗版站和指向 archive.org
  是两件事。这个目录里的示例刻意选了后者。

---

## 七、直播源（`lives`）

同一份 JSON 里还能带直播。`lives` 和 `sites` 是平行的，互不影响：

```json
"lives": [
  { "name": "公共直播·中国大陆", "type": 0,
    "url": "https://iptv-org.github.io/iptv/countries/cn.m3u", "playerType": 1 }
]
```

`type: 0` = 普通的 m3u/txt 频道表，播放器自己解析。这份示例用的是
iptv-org 的公开频道表（按国家/分类切分，一直在更新）。

直播源的通病是**频道可用率很低**——列表里的地址是各家电视台的公开流，
有地域限制、有失效、有换地址，能播的比例通常远低于 100%。这也是为什么
直播订阅经常要"每天更新"。

---

## 八、私有脚本格式（`.yxjs`）

生态里很多订阅作者不直接发 `.js`，而是发加密的 `.yxjs` 私有脚本。
它只能被配套的 App 打开，别的播放器读不了，也没法反编译回源码：

```
open-archive.yxjs  JavaScript · key k1 · 2.4 KB
```

原文件 4295 字节 → 加密后 2456 字节。用的时候只需改 `api` 的指向：

```json
"api": "./open-archive.yxjs"
```

三条注意：

1. **命令行工具跑不了私有脚本**，只认明文，所以流程永远是"先测明文 → 再加密"。
2. **加密不可逆**，原文件务必留好。
3. `k1` 是给正式版 App 的 key；`dev` 只能在调试版打开。

这就是为什么你下载到的第三方订阅里，`api` 有时是 `.js`、有时是 `.yxjs`、
有时是 `.jar` —— 前者是开源分享，后两者是"能跑但看不懂"。

---

## 九、自己新增一个源的检查清单

照着这个顺序做，基本不会卡住：

1. **先确认数据源能不能直连**。用 `curl`/浏览器打开接口，看到 JSON 或 HTML 再说。
   （如果本地要走代理，注意 Node 22.16 的 `fetch` 默认不读代理环境变量；
   采集脚本可加 `--http curl` 让系统 curl 走代理，见 `ingest/README.md`。）
2. **用模板生成骨架**，别从空白文件开始。
3. **先只填 `category`**，反复调，把列表调对再往下走。
4. **再填 `detail`**，重点是 `vod_play_from` / `vod_play_url` 的
   `名字$地址#名字$地址` 这个格式，写错就播不了。
5. **`play` 能返回直链就 `parse: 0`**；只能给网页地址才需要 `parses`。
6. **完整跑一遍检查**，必须看到 `PASS` 且带媒体类型（`MP4` / `HLS playlist`）。
   只显示 `partial` 说明没校验到媒体字节，多半是地址不对。
7. **用手机端运行时再跑一遍**，手机端限制更多，这一步不能省。
8. **真机试一遍**，看有没有报错。

---

## 十、文件说明

| 文件 | 说明 |
|---|---|
| `subscription.json` | 订阅入口。`sites` 点播 + `lives` 直播 |
| `open-archive.js` | 源实现，120 行，只依赖 `req()` |
| `ingest/` | 上游登记表、抓取/归一化脚本和说明（见 `ingest/README.md`） |
| `pool/` | 去重、脱敏后的候选池 `candidates.json`（只登记，不代表可用） |
| `probe/run.mjs` | 对直连 API 候选做 L1–L4 探测，写 `probe/results.json` |
| `probe/results.json` | 最近一次探测快照：只有结果、host、耗时，不含片名或播放直链 |
| `build.mjs` | 只把通过 L4 的候选编进新订阅 |
| `.github/workflows/probe.yml` | 定时探测并自动更新订阅（每 6 小时 / 手动触发） |
| `dist/` | 生成的新版订阅，`subscription.json` 与它依赖的 `open-archive.js` 同目录 |
| `package.json` | 零依赖采集脚本的 npm 入口 |
| `README.md` | 本文件 |

---

## 十一、验证版订阅（新版）

这份订阅在原有开放影视库与两条直播之外，加入了本地**直连**实测走通
`接口 → 详情 → 播放地址 → HLS 媒体首字节`的 CMS API 源。

新订阅地址（jsDelivr，推荐）：

```
https://cdn.jsdelivr.net/gh/shenlongxiaotian/PersonnalStation@main/dist/subscription.json
```

备用地址（GitHub Raw）：

```
https://raw.githubusercontent.com/shenlongxiaotian/PersonnalStation/main/dist/subscription.json
```

下表中的分数与耗时是 2026-12-15 的单次冷测快照（无代理），不代表以后也如此；
实际名单由自动探测结果决定。
`open-archive` 仍保留；`dist/open-archive.js` 就是给相对路径 `./open-archive.js` 用的。

| 源 | 探测分（满分 100） | `ac=list` 总耗时 | HLS 到分片首字节累计 |
|---|---:|---:|---:|
| 艾旦 | 87 | 2.27s | 0.74s |
| 金鹰 | 83 | 2.58s | 1.92s |
| 优质 | 77 | 3.41s | 2.26s |
| 360 | 77 | 3.47s | 2.50s |
| 无尽 | 75 | 1.47s | 4.06s |

### 自动更新（已在 GitHub Actions 启用）

`.github/workflows/probe.yml` 每 6 小时（以及手动点击「Run workflow」时）执行：

1. `node probe/run.mjs --output probe/results.latest.json` 探测全部直连候选；
2. `node build.mjs --results probe/results.latest.json` 生成新订阅；
3. 若合格源少于 2 个，视为探测环境异常，保留现有订阅不发布；
4. 仅当 `dist/subscription.json` 内容确实变化时，才同步 `probe/results.json`、
   提交推送，并请求 `purge.jsdelivr.net` 刷新 CDN 缓存。

**订阅地址始终不变**：使用方保留同一个 URL，在映匣里「刷新/更新订阅」即可获取最新内容；
jsDelivr 对 `@main` 有缓存，推送后可能需要几分钟到几十分钟，也可临时改用 GitHub Raw 备用地址。

### 本地手动重跑

```sh
node probe/run.mjs     # 探测 21 个直连候选；默认强制直连
node build.mjs         # 只把 L1–L4 全过（qualified: true）的源写进 dist/
```

（等价的 npm 入口：`npm run probe`、`npm run build`、`npm run subscription`。
build 也支持 `--results <file>` 与 `--output <file>` 指定探测结果和输出路径。
如需本地走 Clash 等代理，可给 `probe/run.mjs` 加 `--proxy http://127.0.0.1:7897`；
默认探测是直连，结果里的 `options.usedProxy` 会记录是否走代理。）

`probe` 只处理 `pool/candidates.json` 里 `probeClass` 为 `cms-http` /
`remote-json` 的候选（当前 21 个）；脚本和 spider 包不执行。四道关：

1. **L1 结构**：`?ac=list` 返回 2xx JSON，`code=1`，`list` 非空且条目有 id/名称。
2. **L2 延迟**：同一次 `ac=list` 的 `time_total` 不超过 5s。
3. **L3 取链**：取列表第一条样本的 `vod_id` 请求 `ac=detail`，能从
   `vod_play_url` 解出 http(s) 的 m3u8 或媒体地址。
4. **L4 首字节**：请求播放地址；HLS 走 master → 最低码率 variant → 首个分片，
   直接文件读首个数据块；必须 2xx、非 HTML、拿到非空媒体字节。

每关计分 30 / 20 / 20 / 30（L2、L4 按耗时分档，最高分别为 20、30；总分 100）。
`stage` 是最高**连续**通过阶段，只有 `stage === "L4"` 才会被 `build.mjs` 收进新版。
另外用 `yingxia.cmd check dist/subscription.json --runtime api` 按真实查看器流程
（home → category → search → detail → play → media）复检：
5/5 完整链路通过；其中「无尽」的搜索接口即使换关键词也返回 HTTP 403，
所以发布时把它的 `searchable`/`quickSearch` 设为 0——可浏览/详情/播放，但不参与搜索。

限制：这是本机、单次、非真机的探测；不验证画质、字幕、每个分类每一集或版权授权。
第三方采集站的内容不是本仓库审核过的，采集站挂掉或换域名也会随时失效。
