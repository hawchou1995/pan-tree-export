# 网盘目录导出（多图标版+进度）

导出**分享页**的完整树状目录，一个脚本支持四家网盘：

| 平台 | 分享页 | 目录接口（实测） |
|---|---|---|
| 百度网盘 | `pan.baidu.com/s/*`、`yun.baidu.com/s/*` | `pan.baidu.com/s/` 当前页同源 `/share/list` 资源记录严格匹配本分享时：同源 GET `/share/list`（`root=1` / `root=0&dir=`，根首屏明确不支持回退旧协议一次）；其余保持 `/share/wxlist`（POST，首选）→ 失败降级 `/share/list`（GM）；旧链根 `errno=2` 时才按已证实 23 位段格式受限兼容一次 |
| 夸克网盘 | `pan.quark.cn/s/*` | `drive-pc.quark.cn/1/clouddrive/share/sharepage/detail` |
| 123 云盘 | `*.123pan.com/s/*`、`*.123pan.cn/123pan/*` 等镜像域 | `/api/share/get` |
| 迅雷云盘 | `pan.xunlei.com/s/*` | `api-pan.xunlei.com/drive/v1/share`（根）＋ `/share/detail`（子目录） |

右上角 📂 悬浮球 → 填目录层级深度（留空=全部）→ 导出 `.txt`：文件夹 `📂`、视频 `📽️`、图片 `🖼️`、
文档 `📝`、压缩包 `📦`、音频 `🎵`，带文件大小、文件夹递归总大小、导出进度百分比。

安装：装到 Tampermonkey / Violentmonkey 后打开分享页即可（123 云盘若设了提取码，用带 `?pwd=` 的完整链接打开）。
面板底部常驻「开源仓库 GitHub · 交流反馈 qingju.me」两个入口（截图：`docs/evidence/panel-baidu.png`、`panel-xunlei.png`，
用 `python tools/panel-shot.py baidu` 可复现）。

---

## 来源与署名

这一版不是从零写的，是把几家现成实现合成一个脚本。**百度网盘那段逻辑逐字节保留**（见下方"怎么证明"），
夸克网盘部分来自作者本人的现成脚本：

| 部分 | 来源 | 许可 |
|---|---|---|
| 百度网盘目录导出（多图标版+进度）v2.1 | greasyfork 脚本 [`562519`](https://greasyfork.org/zh-CN/scripts/562519)，作者 XAUTHUB / intumu.com | MIT |
| 夸克网盘目录导出（夸克在线分享链接文件目录导出）v1.6 | greasyfork 脚本 [`534789`](https://greasyfork.org/zh-CN/scripts/534789)，作者 知识君眼镜哥（XAUTHUB） | MIT |
| 123 云盘分享目录接口口径 | 本机已实测的 [`123pan_unlock`](https://github.com/hawchou1995/123pan_unlock)（greasyfork [598793](https://greasyfork.org/zh-CN/scripts/598793)） | Apache-2.0 |
| 迅雷云盘分享目录接口 | 2026-10-10 在真实分享页抓包定格，原始记录见 `docs/evidence/xunlei-*.json` | — |

夸克部分的功能与文件名解析口径照搬自 534789，仅做了「接入统一取列表层」的封装；原作者署名保留在上表与本仓库提交记录里。

---

## 结构（为什么只有这么点改动）

脚本里多了一层，只加这一层：

```js
// 每个平台只交两件事：detect() 认页，list(handle) 列一层
{ id, name, filePrefix, detect(), list(handle) -> [{ isDir, name, size, handle }] }
```

目录树构建、进度统计、文本渲染、UI 全部四家共用，**不按平台复制**。
百度网盘原有的 `initApi` / `wxlist`⇄`share/list` 双方案降级 / `yunData` 三路获取 / `tplconfig` 签名 /
风控限速全部原样保留，只把「取列表」包了一层壳。3.0.6 在 `pan.baidu.com/s/` 上增加 `pagelist` 同源 GET `/share/list`
分支：仅当当前页面同源 `/share/list` 资源记录中的 `shorturl` 与本分享严格匹配（`/s/` 段 = 一位前缀 + shorturl）时主动选中；
无资源证据先走旧链（自然分享缺资源、旧式 `1+22` 段仅旧接口可用等仍走旧路径）。旧链根 `wxlist` `errno=2` 时，才对
已证实 23 位 `/s/` 段按当前分享段去首位做一次受限兼容（不采信无关分享资源）；资源匹配页根首屏明确不支持
（`errno=2`/`140`）时只回退旧协议一次；子目录/翻页中途失败不回退、不导出残缺结果。

改动集中在 37 个补丁锚点（`tools/build.py` 里逐条列出，每条锚点必须命中恰好 1 次否则整体中止不落盘）。

---

## 怎么证明"百度那段没被动过"

```bash
python tools/verify_preserved.py
# 还原结果 == 底稿 : YES
# 结论：百度网盘那段逻辑除 37 处补丁锚点外，与线上 v2.1.0 逐字节一致。
```

做法：把产物反向套用补丁表（new → old），要求还原结果与 `baseline/562519-v2.1.0-online.user.js`
**逐字节相同**。有人绕过 builder 手改产物，这条就会红。

---

## 验证

```bash
node test/pan-tree-export.test.js        # 122 项，测产物字节本身
node test/baidu-share-list-protocol.test.js  # 107 项，百度新分享页协议回归（独立文件，走真实产物）
python tools/verify_preserved.py         # 百度逻辑逐字节保留
python tools/e2e-providers.py            # 夸克 / 123 / 迅雷 真机（公开分享链接）
python tools/e2e-baidu-regression.py     # 百度：v2.1 与新版同链接跑，目录树逐字节比
```

单测在 vm 里跑**产物原文**（只在末尾把 `})();` 换成导出钩子），覆盖：四平台认页、条目字段归一、
`formatSize`/图标边界、`shareKey`/`shareId`/提取码兜底、迅雷三个必需请求头来源、建树与目录总大小、
`exportText` 全文渲染与落盘文件名、123 与迅雷的载荷与翻页、以及**反向用例**（旧产物字段名不许被别的平台误吃）。

活体结果（2026-10-10，公开分享链接，证据在 `docs/evidence/`）：

| 平台 | 样本 | 节点 | 目录 | 文件 | 实测最深 | 单目录最大项数 |
|---|---|---|---|---|---|---|
| 夸克网盘 | 微信读书榜单合集 | 138 | 14 | 124 | 3 层 | 14 |
| 123 云盘 | 新概念3 李延隆版 | 692 | 62 | 630 | 3 层 | **314** |
| 迅雷云盘 | 主机掌机游戏合集 | 1601 | 1050 | 551 | 4 层 | **937** |

**翻页是真跑过的**：脚本发请求时 `Limit` / `limit` 都是 100，而上面出现 314 项、937 项的单目录，
说明服务端确实按页返回、脚本把后续页取全了 —— 123 云盘的 `Total` + `Page` 与迅雷的 `page_token`
两条翻页路径都被真实流量覆盖（见 `docs/evidence/e2e-pan123.json`、`e2e-xunlei.json` 里的
`maxDirChildren` / `dirsOver100`）。

百度：v2.1 与新版在同一链接上输出**完全相同**的目录树（`docs/evidence/e2e-baidu-regression.json`）。
（该回归是在 3.0.0 产物上跑的；3.0.1 与之只差 `@version` 一行。）

---

产物 sha256：`d9361dd1a9f655973eb9e06fd23603cbcf8679ab193af54d20dda1c8a655b29b`（69,889 B，纯 LF，无 BOM）。

## 发布记录

greasyfork：[脚本 562519](https://greasyfork.org/zh-CN/scripts/562519) 已更新到 **3.0.4**（2026-10-10）。脚本页属性
`data-script-version="3.0.4"`，代码页可见 P17 那段 `<style>` 隔离规则。

发布后把线上文件抓回来做**字节级验收**：线上 51,498 B = 本地 51,102 B + Greasy Fork 自己注入的
`@downloadURL` / `@updateURL` 两行（396 B）；剥掉这两行后原始字符串 `-ceq` 比较为 **True**，
sha256 = `096f0e411cc584a1c3e81534cc173315fc56e81c113bbfa30a598cd0810f3abc`，与仓库产物一致。
验算方式：用 `[System.IO.File]::ReadAllText` 取原始字符串、`[regex]::Replace` 剥掉注入行，再全等比对 ——
**不要用 `Get-Content` / `Set-Content` 中转**，它会把 CRLF 压成 LF，字节数差恰好等于行数，看起来像内容不一致。

> **CDN 陈旧读数的坑**：`update.greasyfork.org` 在发布后一段时间内可能仍返回**上一版本**的整份内容
> （本轮抓回 47,673 B / 1,116 行 / `@version 3.0.3` / 没有 `<style>` 块），而同一时刻 greasyfork API 报的
> `code_size` 已经是新版本的 51,102 B。两个来源打架时**不要判「发布失败」，更不要 bump 版本号重发**
> （Greasy Fork 拒绝重复版本号，只会白折腾）。加 `?cb=<ts>` + `Cache-Control: no-cache` 轮询到读数稳定，
> 再按上面的剥离法比对。

- **3.0.6**：修复百度新 `/s/<23位>` 分享页（含 `#list/path=%2F`）导出失败。页面自身用同源 GET `/share/list`：`shorturl` 为 `/s/` 段去首位后的 22 位（首位不一定是 `1`），根目录 `root=1` 不带 `dir`，子目录 `root=0&dir=<接口原始 path 单次编码>`；旧 `/share/wxlist` 与缺 `shorturl/root` 的旧 `/share/list` 实测返回 `errno=2`。判定与回退：仅当当前页面同源 `/share/list` 资源记录中的 `shorturl` 与本分享严格匹配时主动走同源 `fetch`（`credentials: 'same-origin'`，不依赖 `uk/shareid/sign`，不手取凭据）；无资源证据先走旧链，旧式 `1+22` 且资源给完整段、自然分享缺资源等仍走旧路径；旧链根首屏 `errno=2` 时仅对已证实 23 位 `/s/` 段做一次受限兼容（只用当前分享段，不借无关分享资源）；资源匹配页根首屏明确不支持（`errno=2`/`140`）时只回退旧协议一次，子目录/翻页中途失败不当作根不支持、不导出残缺结果；两条退路互斥避免循环。同源 `fetch` 连接与 `res.json()` 共用一个 30 秒超时，超时 abort 并清理定时器，面板保留可重试；响应按 `errno` + `list` 数组校验；分页按 `list.length < num` 或空页终止（不依赖 `cur_total`），空页不误判重复，持续回同一满页/满页循环按满页签名检测报错，不设任意分页上限；新路径日志只保留页码/根标记/`errno`/条数等状态摘要，不输出目录路径与原始错误内容。`wxlist`/`tplconfig` 原语义、旧页面/旧分享与非百度平台保持不变。新增独立回归 `test/baidu-share-list-protocol.test.js`（107 项），原有 122 项回归保留。
![导出面板](docs/evidence/panel-baidu.png)

- **3.0.5**：修复百度分享页导出失败/空结果时面板被 `finally` 无条件移除、无法看到错误也无法重试的问题；
  wxlist / share/list 的非零 `errno`、异常与中途页失败不再吞成空列表或部分结果，降级 share/list 可复用 wxlist 根响应的 `uk/shareid`，
  错误面板保留并透出 `errno` 与 `show_msg`；`tplconfig` 的 `sign/timestamp` 仅缓存成功结果并按分享隔离，失败后重试会重新获取；
  wxlist 翻页时保留首个根响应的 `uk/shareid` 不被后续缺字段页覆盖，同一分享内的元数据不跨分享复用。
- **3.0.4**：面板样式隔离与统一。宿主页 CSS 泄漏导致迅雷的勾选框"可见但看不见"、字号被顶到 24px；
  改成作用域限定的 `!important` 规则后四平台计算样式完全一致（见上"面板样式与一致性"）。
  同时把体检判据收紧到 appearance / 尺寸区间 / 跨平台一致性。
- **3.0.3**：附加信息里加了一张导出面板截图（外链 jsDelivr，GF 的允许清单明确放行 `<img src=(https)>`）；
  装之前就能看见面板长什么样。已实测清洗器没吞掉这张图。
- **3.0.2**：对话框底部加常驻页脚 —— 开源仓库 GitHub 与交流反馈 qingju.me。面板是用户唯一会看到的那一屏，
  引流不该只躺在发布页和仓库 README 上。同一版把 `verify_preserved.py` 的锚点数改成自动统计，不再写死。
- **3.0.1**：修掉 3.0.0 首次上传时被分片切坏的一个注释字符（分片边界正好落在「步」字的 3 个字节中间）。
  Greasy Fork 不接受重复版本号，所以用 3.0.1 覆盖修正，功能与 3.0.0 完全相同。
- 百度回归 diff 是在 3.0.0 产物上跑的；3.0.1 与之只差 `@version`，3.0.2 另加面板页脚。

## 面板样式与一致性

宿主页的 CSS 会泄漏进脚本注入的 DOM，而且**每个站泄漏得还不一样**：迅雷把 `input[type=checkbox]` 的
`appearance` 抹成 `none`（原生勾选框不再绘制，用户看到一个空框、以为"不可选"），又把继承字号顶到 24px
把整块面板放大；夸克和迅雷还把深度输入框的 `appearance` 改成 `none`，数字增减箭头时有时无。

修法是**样式隔离**，不是逐站打补丁：面板内嵌一段作用域限定在 `#baiduExportDialog` 的 `!important` 规则
（`tools/build.py` 的 P17），把字号、控件尺寸、勾选框外观、按钮样式一次性钉死。

体检脚本 `python tools/panel-audit.py`：四个平台各开一次面板，量计算样式 + **真点一下看能不能切**，并出图。
判据里刻意包含"跨平台一致性"，否则修完还会悄悄退化（第一版判据只看 display/visibility，就漏判了
`appearance: none` 这种"可见但看不见"的情况）：

| 指标 | 修前 | 修后 |
|---|---|---|
| 面板字号 | 13 / 14 / 16 / **24** px 各不相同 | **14px**（四平台同一个值） |
| 勾选框 appearance | 迅雷 `none`（空框） | **auto**（原生绘制） |
| 勾选框继承字号 | 13.33 / **24** px | **14px** |
| 深度输入框 appearance | 有的 auto 有的 none（箭头时有时无） | **auto** |
| 控件尺寸 | 输入框 33/39/54、按钮 33/37/52 | 输入框 320×34、按钮高 **34** |
| 面板宽度 | 320 / 360 / 393 | **360** |
| 勾选框点击翻转 | 能切但看不见 | 能切且命中即勾选框本身 |

证据：`docs/evidence/panel-audit-summary.json`、`panel-audit-<平台>.json`、`panel-<平台>.png`。

---

## 已知边界

- **翻页**：已验证（见上方"翻页是真跑过的"）。123 云盘的分页实现里仍留一处 `shortcut:` 注释：
  当前按 `Total` + `Page` 翻页，若服务端将来只认 `Next` 游标，需改成游标翻页。
- **百度在"没有油猴引擎"的页面里**：`e2e-baidu-regression.py` 垫的 `GM_xmlhttpRequest` 用 `fetch` 实现，
  设不了微信 UA（fetch 禁止改 UA 头）。两台脚本面对同一套垫片，所以对比结论仍然有效，
  但这不是"真油猴环境"的端到端。
- 非分享页只挂悬浮球，不发任何请求。

---

## 许可

MIT，见 [LICENSE](LICENSE)。

- 讨论区：<https://qingju.me>
- 仓库：<https://github.com/hawchou1995/pan-tree-export>
