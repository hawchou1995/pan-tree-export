"""把 baseline/562519-v2.1.0-online.user.js 编成 pan-tree-export.user.js。

做法：在底稿上打有锚点的补丁，每条锚点必须命中**恰好 1 次**，否则整体中止、不落盘。
百度网盘那段逻辑除下列 4 处外逐字保留（见 tools/verify-baidu-preserved.mjs 的机械核验）。

    python tools/build.py
"""
import hashlib
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "baseline" / "562519-v2.1.0-online.user.js"
DST = ROOT / "pan-tree-export.user.js"

HEADER = """// ==UserScript==
// @name          网盘目录导出（多图标版+进度）
// @namespace     https://greasyfork.org/zh-CN/users/1465036
// @version       3.0.6
// @description   导出分享页完整树状目录，支持 百度网盘 / 夸克网盘 / 123云盘 / 迅雷云盘，适配文件夹📂、视频📽️、图片🖼️、文档📝、压缩包📦等图标，显示导出进度。百度网盘部分沿用 v2.1 原逻辑。
// @author        intumu.com + AI Fix
// @match         https://pan.baidu.com/s/*
// @match         https://pan.baidu.com/disk/*
// @match         https://yun.baidu.com/s/*
// @match         https://pan.quark.cn/s/*
// @match         *://*.123pan.com/*
// @match         *://*.123pan.cn/*
// @match         *://*.123684.com/*
// @match         *://*.123865.com/*
// @match         *://*.123952.com/*
// @match         *://*.123912.com/*
// @match         https://pan.xunlei.com/s/*
// @grant         unsafeWindow
// @grant         GM_xmlhttpRequest
// @grant         GM_registerMenuCommand
// @connect       pan.baidu.com
// @connect       yun.baidu.com
// @connect       drive-pc.quark.cn
// @connect       www.123pan.com
// @connect       api-pan.xunlei.com
// @run-at        document-end
// @license       MIT
// @homepageURL   https://github.com/hawchou1995/pan-tree-export
// @supportURL    https://qingju.me
// ==/UserScript=="""

PROVIDERS = r"""    // ==================== 平台适配层 ====================
    //
    // 每个平台只交两件事：detect()（本页是不是它的分享页）和 list(handle)（列一层）。
    // list 必须返回 [{ isDir, name, size, handle }]，handle 回传给下一层递归；
    // handle 为 null 表示根目录。目录树、进度、导出、UI 全部共用，不按平台复制。

    // ---------- 百度网盘：原有逻辑，只把「取列表」包一层 ----------
    const BAIDU = {
        id: 'baidu',
        name: '百度网盘',
        filePrefix: 'BaiduPan',
        detect: () => /(^|\.)(pan|yun)\.baidu\.com$/.test(location.hostname),
        list: async (handle) => (await baiduList(handle || '/')).map(extractItemFields)
    };

    // ---------- 夸克网盘：见 README「来源与署名」 ----------
    function quarkShareId() {
        const m = location.pathname.match(/\/s\/([a-zA-Z0-9_-]+)/);
        return m ? m[1] : '';
    }

    // 夸克的取件凭证（stoken）挂在会话上，页面同源 fetch 才带得动
    function quarkStoken() {
        try {
            const args = JSON.parse(sessionStorage.getItem('_share_args') || '{}');
            return (args && args.value && args.value.stoken) || '';
        } catch (e) {
            return '';
        }
    }

    async function quarkList(parentFileId) {
        const pageSize = 100;
        let page = 1;
        const allItems = [];
        while (true) {
            const url = new URL('https://drive-pc.quark.cn/1/clouddrive/share/sharepage/detail');
            const params = {
                pr: 'ucpro', fr: 'pc', uc_param_str: '', pwd_id: quarkShareId(),
                stoken: quarkStoken(), pdir_fid: parentFileId, force: 0,
                _page: page, _size: pageSize, _fetch_banner: 0,
                _fetch_share: 0, _fetch_total: 1,
                _sort: 'file_type:asc,updated_at:desc',
                __dt: 959945, __t: Date.now()
            };
            Object.entries(params).forEach(([k, v]) => url.searchParams.append(k, v));
            let json = null;
            try {
                const res = await fetch(url, {
                    headers: {
                        'Accept': 'application/json, text/plain, */*',
                        'Content-Type': 'application/json;charset=UTF-8',
                        'x-canary': 'client=web,app=adrive,version=v2.3.1'
                    }
                });
                json = await res.json();
            } catch (e) {
                if (page === 1) throw new Error('夸克网盘列表请求失败：' + (e && e.message ? e.message : e));
                break;
            }
            const items = (json && json.data && json.data.list) || [];
            allItems.push(...items);
            if (items.length < pageSize) break;
            page++;
            await delay(150);
        }
        return allItems.map(quarkNormalize);
    }

    function quarkNormalize(item) {
        return {
            isDir: !!item.dir,
            name: item.file_name || item.name || '未知文件',
            size: Number(item.size) || 0,
            handle: item.fid == null ? '' : String(item.fid)
        };
    }

    const QUARK = {
        id: 'quark',
        name: '夸克网盘',
        filePrefix: 'QuarkPan',
        detect: () => location.hostname === 'pan.quark.cn' && /\/s\//.test(location.pathname),
        list: async (handle) => await quarkList(handle == null ? '0' : handle)
    };

    // ---------- 123 云盘 ----------
    // 分享页 shareKey = 路径最后一段（去 .html、排除路由段）；口令兜底链与站点同口径。
    function pan123ShareKey() {
        const segs = location.pathname.split('/').filter(Boolean);
        let k = segs.length ? segs[segs.length - 1] : '';
        k = String(k).replace(/\.html$/i, '');
        if (k === '123pan' || k === 's' || k === 'mshare' || k === 'share') {
            k = segs.length > 1 ? segs[segs.length - 2] : k;
        }
        return k;
    }

    function pan123Pwd(shareKey) {
        const clean = (v) => String(v == null ? '' : v).replace(/^["']|["']$/g, '').trim();
        try {
            for (const prefix of ['sharePwdd_', 'sharePwd_']) {
                const v = localStorage.getItem(prefix + shareKey) || sessionStorage.getItem(prefix + shareKey);
                if (v) { const t = clean(v); if (t) return t; }
            }
        } catch (e) { }
        try {
            const p = new URLSearchParams(location.search).get('pwd');
            if (p) { const t = clean(p); if (t) return t; }
        } catch (e) { }
        for (const k of ['SharePwd', 'sharePwd', 'share_code', 'pwd']) {
            try {
                const v = localStorage.getItem(k) || sessionStorage.getItem(k);
                if (v) { const t = clean(v); if (t) return t; }
            } catch (e) { }
        }
        return '';
    }

    async function pan123List(parentFileId) {
        const shareKey = pan123ShareKey();
        const out = [];
        let page = 1;
        let total = Infinity;
        // shortcut: 只按 Total + Page 翻页，未见过服务端分页边界（本机样本都 <100 项），
        // 若某天出现漏项，改为按响应里的 Next 游标翻页。
        while (out.length < total && page <= 50) {
            const qs = new URLSearchParams({
                ShareKey: shareKey,
                ParentFileId: String(parentFileId == null ? 0 : parentFileId),
                Limit: '100',
                OrderBy: 'FileName',
                OrderDirection: 'asc',
                Next: '0',
                Page: String(page)
            });
            const pwd = pan123Pwd(shareKey);
            if (pwd) qs.set('SharePwd', pwd);   // 无码分享带空值会被服务端当成错码
            let json = null;
            try {
                const res = await fetch(location.origin + '/api/share/get?' + qs.toString(),
                    { credentials: 'include' });
                json = await res.json();
            } catch (e) {
                if (page === 1) throw new Error('123云盘列表请求失败：' + (e && e.message ? e.message : e));
                break;
            }
            if (!json || Number(json.code) !== 0) {
                if (page === 1) {
                    throw new Error('123云盘 /api/share/get 返回 code=' + (json && json.code) +
                        ' ' + ((json && json.message) || '') +
                        (pan123Pwd(shareKey) ? '' : '（该分享若设了提取码，请用带 ?pwd= 的完整链接打开）'));
                }
                break;
            }
            const d = json.data || {};
            const list = d.InfoList || d.FileList || d.infoList || d.fileList || [];
            total = Number(d.Total || d.total || 0) || total;
            if (!list.length) break;
            out.push(...list);
            page++;
            await delay(150);
        }
        return out.map(pan123Normalize);
    }

    function pan123Normalize(item) {
        return {
            isDir: Number(item.Type) === 1,
            name: item.FileName || item.fileName || '未知文件',
            size: Number(item.Size) || 0,
            handle: item.FileId == null ? '' : String(item.FileId)
        };
    }

    const PAN123 = {
        id: 'pan123',
        name: '123云盘',
        filePrefix: '123Pan',
        // 分享链接会跳到 <uid>.share.123pan.cn 这类镜像域（2026-10-10 实测），
        // 域名表与本机 123pan 脚本的 @match 保持一致
        detect: () => /(^|\.)(123pan\.com|123pan\.cn|123684\.com|123865\.com|123952\.com|123912\.com)$/.test(location.hostname) &&
            /^\/(s|123pan|mshare|share)\//.test(location.pathname),
        list: async (handle) => await pan123List(handle == null ? 0 : handle)
    };

    // ---------- 迅雷云盘 ----------
    const XUNLEI_ORIGIN = 'https://api-pan.xunlei.com/drive/v1';

    // 子目录列表必须带根目录响应给的 pass_code_token（站点自己也把它落成
    // localStorage.xlpan_pass_token）。以本次会话取到的为准，localStorage 只兜底。
    let xunleiPassToken = '';
    function xunleiToken() {
        if (xunleiPassToken) return xunleiPassToken;
        try { return localStorage.getItem('xlpan_pass_token') || ''; } catch (e) { return ''; }
    }

    function xunleiShareId() {
        const m = location.pathname.match(/\/s\/([A-Za-z0-9_-]+)/);
        return m ? m[1] : '';
    }

    function xunleiPassCode() {
        try {
            const p = new URLSearchParams(location.search).get('pwd');
            if (p) return p;
        } catch (e) { }
        try { return localStorage.getItem('xlpan_pass_code') || ''; } catch (e) { return ''; }
    }

    /**
     * 三个请求头缺一不可（2026-10-10 实测：少任一个都 400）。
     * 三者站点自己都写在 localStorage 里，不必去拦请求：
     *   x-device-id     <- localStorage.deviceid（cookie 同值）
     *   x-client-id     <- captcha_<clientId> / oauth_sign_in_<clientId> 键名的后缀
     *   x-captcha-token <- localStorage['captcha_<clientId>'] JSON 里的 token
     */
    function xunleiHeaders() {
        let deviceId = '';
        try { deviceId = localStorage.getItem('deviceid') || ''; } catch (e) { }
        if (!deviceId) {
            const m = document.cookie.match(/(?:^|;\s*)deviceid=([^;]*)/);
            deviceId = m ? decodeURIComponent(m[1]) : '';
        }
        let clientId = '';
        try {
            for (let i = 0; i < localStorage.length; i++) {
                const m = /^(?:captcha|oauth_sign_in)_(.+)$/.exec(localStorage.key(i) || '');
                if (m && m[1]) { clientId = m[1]; break; }
            }
        } catch (e) { }
        let captcha = '';
        try {
            const raw = localStorage.getItem('captcha_' + clientId);
            if (raw) { const j = JSON.parse(raw); captcha = (j && j.token) || ''; }
        } catch (e) { }
        return { 'x-device-id': deviceId, 'x-client-id': clientId, 'x-captcha-token': captcha };
    }

    async function xunleiGet(path, params) {
        const url = new URL(XUNLEI_ORIGIN + path);
        Object.entries(params).forEach(([k, v]) => {
            if (v !== undefined && v !== null) url.searchParams.append(k, v);
        });
        const res = await fetch(url.toString(), { headers: xunleiHeaders() });
        const json = await res.json().catch(() => null);
        if (!json) throw new Error('迅雷云盘返回非 JSON（HTTP ' + res.status + '）');
        return json;
    }

    // 根目录走 /share，子目录走 /share/detail?parent_id=（2026-10-10 抓包定格）
    async function xunleiList(parentId) {
        const isRoot = (parentId == null || parentId === '' || String(parentId) === '0');
        const out = [];
        let pageToken = '';
        let passCodeToken = isRoot ? '' : xunleiToken();
        for (let round = 0; round < 50; round++) {
            const params = {
                share_id: xunleiShareId(),
                limit: 100,
                keyword: '',
                page_token: pageToken,
                pass_code_token: passCodeToken,
                scene: 'NORMAL',
                order: 'DEFAULT_ORDER',
                thumbnail_size: 'SIZE_MEDIUM'
            };
            if (isRoot) params.pass_code = xunleiPassCode();
            else params.parent_id = String(parentId);
            const json = await xunleiGet(isRoot ? '/share' : '/share/detail', params);
            if (json.error) {
                throw new Error('迅雷云盘 ' + json.error + '：' + (json.error_description || ''));
            }
            if (json.pass_code_token) {
                passCodeToken = json.pass_code_token;
                if (isRoot) xunleiPassToken = passCodeToken;
            }
            const files = json.files || [];
            out.push(...files);
            pageToken = json.next_page_token || '';
            if (!pageToken) break;
            await delay(150);
        }
        return out.map(xunleiNormalize);
    }

    function xunleiNormalize(item) {
        return {
            isDir: String(item.kind || '').indexOf('folder') !== -1,
            name: item.name || '未知文件',
            size: Number(item.size) || 0,
            handle: item.id == null ? '' : String(item.id)
        };
    }

    const XUNLEI = {
        id: 'xunlei',
        name: '迅雷云盘',
        filePrefix: 'XunleiPan',
        detect: () => location.hostname === 'pan.xunlei.com' && /\/s\//.test(location.pathname),
        list: async (handle) => await xunleiList(handle)
    };

    const PROVIDERS = [BAIDU, QUARK, PAN123, XUNLEI];
    const PROVIDER = PROVIDERS.find((p) => p.detect()) || null;

    // ==================== 统一获取文件列表 ===================="""

COUNTTOTAL = r"""    // 预扫描统计总节点数
    async function countTotalNodes(handle = null, currentDepth = 1, maxDepth = Infinity) {
        if (currentDepth > maxDepth) return 0;

        const list = await PROVIDER.list(handle);
        let count = list.length;

        for (const fields of list) {
            if (fields.isDir && fields.handle) {
                count += await countTotalNodes(fields.handle, currentDepth + 1, maxDepth);
            }
        }

        return count;
    }"""

BUILDTREE = r"""    // 递归构建目录树
    async function buildTree(handle = null, currentDepth = 1, maxDepth = Infinity, onProgress = null) {
        const node = { children: [] };
        if (currentDepth > maxDepth) return node;

        const list = await PROVIDER.list(handle);

        for (const fields of list) {

            if (fields.isDir) {
                // 有的平台不返回目录句柄（例如百度没给 path/fsId），那就只留个空壳，别把整棵树搞崩
                const nextHandle = fields.handle;
                if (!nextHandle) {
                    console.warn(`[buildTree] 文件夹 "${fields.name}" 缺少目录句柄，无法进入子目录`);
                    node.children.push({ name: fields.name, size: 0, isDir: true, children: [] });
                    if (onProgress) onProgress();
                    continue;
                }

                const childNode = await buildTree(nextHandle, currentDepth + 1, maxDepth, onProgress);"""

PATCHES = [
    ("P1 头部", None, "HEADER"),

    ("P2 插入平台适配层",
     "    // ==================== 统一获取文件列表 ====================",
     "PROVIDERS"),

    ("P3 百度取列表改名",
     "    async function getList(path = '/') {",
     "    async function baiduList(path = '/') {"),

    ("P4 百度条目归一出 handle",
     """    function extractItemFields(item) {
        return {
            isDir: (getDataProp(item, 'isdir') === 1 || getDataProp(item, 'isdir') === '1'),
            name: getDataProp(item, 'server_filename', 'filename', 'name') || '未知文件',
            size: Number(getDataProp(item, 'size')) || 0,
            path: getDataProp(item, 'path') || '',
            fsId: getDataProp(item, 'fs_id', 'fsid') || ''
        };
    }""",
     """    function extractItemFields(item) {
        const path = getDataProp(item, 'path') || '';
        const fsId = getDataProp(item, 'fs_id', 'fsid') || '';
        return {
            isDir: (getDataProp(item, 'isdir') === 1 || getDataProp(item, 'isdir') === '1'),
            name: getDataProp(item, 'server_filename', 'filename', 'name') || '未知文件',
            size: Number(getDataProp(item, 'size')) || 0,
            path: path,
            fsId: fsId,
            handle: path || fsId
        };
    }"""),

    ("P5 预扫描改走平台层",
     """    // 预扫描统计总节点数
    async function countTotalNodes(path = '/', currentDepth = 1, maxDepth = Infinity) {
        if (currentDepth > maxDepth) return 0;

        const list = await getList(path);
        let count = list.length;

        for (const item of list) {
            const fields = extractItemFields(item);
            if (fields.isDir && fields.path) {
                count += await countTotalNodes(fields.path, currentDepth + 1, maxDepth);
            }
        }

        return count;
    }""",
     "COUNTTOTAL"),

    ("P6 建树改走平台层",
     """    // 递归构建目录树
    async function buildTree(path = '/', currentDepth = 1, maxDepth = Infinity, onProgress = null) {
        const node = { children: [] };
        if (currentDepth > maxDepth) return node;

        const list = await getList(path);

        for (const item of list) {
            const fields = extractItemFields(item);

            if (fields.isDir) {
                // 如果有 path，用 path 递归；否则尝试用 fsId
                const nextPath = fields.path || fields.fsId;
                if (!nextPath) {
                    // 没有 path 和 fsId，无法递归进入子目录
                    console.warn(`[buildTree] 文件夹 "${fields.name}" 缺少 path/fsId，无法进入子目录`);
                    node.children.push({ name: fields.name, size: 0, isDir: true, children: [] });
                    if (onProgress) onProgress();
                    continue;
                }

                const childNode = await buildTree(nextPath, currentDepth + 1, maxDepth, onProgress);""",
     "BUILDTREE"),

    ("P7 预扫描入口",
     "            const totalNodes = await countTotalNodes('/', 1, maxDepth);",
     "            const totalNodes = await countTotalNodes(null, 1, maxDepth);"),

    ("P8 建树入口",
     "            const treeData = await buildTree('/', 1, maxDepth, updateProgress);",
     "            const treeData = await buildTree(null, 1, maxDepth, updateProgress);"),

    ("P9 头部信息带平台名",
     """                lines.push(`百度网盘目录导出`);
                lines.push(`导出时间: ${new Date().toLocaleString()}`);
                lines.push(`导出层级: ${maxDepth === Infinity ? '全部' : maxDepth}`);
                if (wxlistMetadata) {
                    lines.push(`分享ID: ${wxlistMetadata.shareid || '-'}`);
                }""",
     """                lines.push(`${PROVIDER.name}目录导出`);
                lines.push(`导出时间: ${new Date().toLocaleString()}`);
                lines.push(`导出层级: ${maxDepth === Infinity ? '全部' : maxDepth}`);
                if (PROVIDER.id === 'baidu' && wxlistMetadata) {
                    lines.push(`分享ID: ${wxlistMetadata.shareid || '-'}`);
                }"""),

    ("P10 落盘文件名带平台前缀",
     "            a.download = `BaiduPan_Tree_${new Date().getTime()}.txt`;",
     "            a.download = `${PROVIDER.filePrefix}_Tree_${new Date().getTime()}.txt`;"),

    ("P11 对话框标题与平台行",
     """            <h3 style="margin-top:0">百度网盘目录导出 v2.1</h3>
            <div style="font-size:12px; color:#666; line-height:1.6; margin-bottom:8px;">""",
     """            <h3 style="margin-top:0">${PROVIDER.name}目录导出 v3.0</h3>
            <div style="font-size:12px; color:#1677ff; margin-bottom:6px;">当前平台：${PROVIDER.name}</div>
            <div style="font-size:12px; color:#666; line-height:1.6; margin-bottom:8px;">"""),

    ("P12 悬浮球标题",
     '        btn.title = "导出百度网盘目录树 v2.1";',
     '        btn.title = `导出${PROVIDER.name}目录树 v3.0`;'),

    ("P13 菜单命令文案",
     '            GM_registerMenuCommand("导出百度网盘目录树 v2.1", createDialog);',
     '            GM_registerMenuCommand(`导出${PROVIDER.name}目录树 v3.0`, createDialog);'),

    ("P14 加载日志",
     '    console.log("[百度导出] 脚本已加载 v2.1（修复版）");',
     '    console.log(`[网盘导出] 脚本已加载 v3.0（${PROVIDER ? PROVIDER.name : "本页无匹配平台"}）`);'),

    ("P15 无匹配平台不进 UI",
     """    function addButton() {
        // 检查是否已存在
        if (document.getElementById('baiduExportBtn')) return;""",
     """    function addButton() {
        // 检查是否已存在
        if (document.getElementById('baiduExportBtn')) return;
        if (!PROVIDER) return;"""),

    ("P17 面板样式隔离与统一",
     """            <h3 style="margin-top:0">${PROVIDER.name}目录导出 v3.0</h3>""",
     """            <style>
                /* 样式隔离：宿主页 CSS 会泄漏进注入的 DOM —— 迅雷把 input[type=checkbox] 的 appearance 抹成 none
                   （原生勾选框不再绘制，看起来"不可选"），还把继承字号顶到 24px 把整块面板放大。
                   这里用 #id 作用域 + !important 把面板钉回统一外观；刻意不写 background/border，
                   免得压掉原生勾选框自己的绘制。 */
                #baiduExportDialog, #baiduExportDialog * { box-sizing: border-box; }
                #baiduExportDialog {
                    font-family: -apple-system, "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif !important;
                    font-size: 14px !important; line-height: 1.5 !important; color: #1f2328 !important;
                    background: #fff !important; width: 360px; max-width: calc(100vw - 24px);
                    letter-spacing: normal !important; text-transform: none !important;
                    text-align: left !important; font-weight: normal !important;
                }
                #baiduExportDialog h3 {
                    margin: 0 0 6px !important; font-size: 16px !important;
                    font-weight: 600 !important; color: #1f2328 !important;
                }
                #baiduExportDialog label {
                    display: flex !important; align-items: center !important; font-size: 14px !important;
                    font-weight: normal !important; color: #1f2328 !important; line-height: 20px !important;
                    margin-bottom: 6px !important; cursor: pointer !important;
                }
                #baiduExportDialog input[type="checkbox"] {
                    -webkit-appearance: checkbox !important; appearance: auto !important;
                    display: inline-block !important; position: static !important;
                    width: 16px !important; height: 16px !important; min-width: 16px !important;
                    margin: 0 8px 0 0 !important; padding: 0 !important; opacity: 1 !important;
                    visibility: visible !important; transform: none !important; accent-color: #1677ff;
                    font-size: inherit !important;
                }
                #baiduExportDialog #depthInput {
                    width: 100% !important; height: 34px !important; padding: 6px 10px !important;
                    -webkit-appearance: auto !important; appearance: auto !important;
                    font-size: 14px !important; line-height: 20px !important; color: #1f2328 !important;
                    background: #fff !important; border: 1px solid #d0d7de !important; border-radius: 6px !important;
                }
                #baiduExportDialog button {
                    -webkit-appearance: none !important; appearance: none !important;
                    height: 34px !important; padding: 0 16px !important; font-size: 14px !important;
                    line-height: 32px !important; font-weight: 500 !important; border-radius: 6px !important;
                    cursor: pointer !important; margin: 0 !important; text-align: center !important;
                }
                #baiduExportDialog #cancelBtn {
                    margin-right: 8px !important; background: #f2f3f5 !important;
                    color: #1f2328 !important; border: 1px solid #d0d7de !important;
                }
                #baiduExportDialog #confirmBtn {
                    background: #1677ff !important; color: #fff !important; border: 1px solid #1677ff !important;
                }
                #baiduExportDialog a { color: #1677ff !important; text-decoration: none !important; }
                #baiduExportDialog a:hover { text-decoration: underline !important; }
            </style>
            <h3 style="margin-top:0">${PROVIDER.name}目录导出 v3.0</h3>"""),

    ("P16 面板页脚加 GitHub 与论坛引流",
     """                <button id="confirmBtn" style="padding:8px 15px; background:#1677ff; color:white; border:none; border-radius:4px; cursor:pointer">导出</button>
            </div>""",
     """                <button id="confirmBtn" style="padding:8px 15px; background:#1677ff; color:white; border:none; border-radius:4px; cursor:pointer">导出</button>
            </div>
            <div style="margin-top:12px; padding-top:10px; border-top:1px solid #eee; text-align:center; font-size:12px; color:#666;">
                开源仓库 <a href="https://github.com/hawchou1995/pan-tree-export" target="_blank" rel="noopener" style="color:#1677ff; text-decoration:none;">GitHub</a>
                &nbsp;·&nbsp;
                交流反馈 <a href="https://qingju.me" target="_blank" rel="noopener" style="color:#1677ff; text-decoration:none;">qingju.me</a>
            </div>"""),

    ("P18 wxlist 记录失败变量",
     """        let page = 1;
        let allItems = [];

        const shorturl = getShortUrl();""",
     """        let page = 1;
        let allItems = [];
        let failure = null;
        let failureErrno = null;
        let failurePage = 0;

        const shorturl = getShortUrl();"""),

    ("P19 wxlist 非零 errno 记录失败",
     """                if (data.errno !== 0) {
                    console.error(`[wxlist] API 错误: errno=${data.errno}, path=${path}`);

                    // errno=-130: 链接失效; errno=9019: 需要验证码; errno=5: 需要提取码但未提供
                    if (data.errno === 5 || data.errno === -130) {
                        console.error(`[wxlist] 提取码或链接问题: errno=${data.errno}`);
                    }
                    break;
                }""",
     """                if (data.errno !== 0) {
                    console.error(`[wxlist] API 错误: errno=${data.errno}, path=${path}`);

                    // errno=-130: 链接失效; errno=9019: 需要验证码; errno=5: 需要提取码但未提供
                    if (data.errno === 5 || data.errno === -130) {
                        console.error(`[wxlist] 提取码或链接问题: errno=${data.errno}`);
                    }
                    failure = `百度网盘 /share/wxlist 返回 errno=${data.errno}` +
                        (data.show_msg ? `（${data.show_msg}）` : '') +
                        (page > 1 ? `（第 ${page} 页，已取 ${allItems.length} 项，目录不完整）` : '') +
                        '；请确认分享链接和提取码有效，并使用原始分享短链重新打开页面后重试';
                    failureErrno = data.errno;
                    failurePage = page;
                    break;
                }"""),

    ("P20 wxlist 异常与尾部抛错",
     """            } catch (error) {
                console.error("[wxlist] 请求失败:", error);
                break;
            }
        }
        return allItems;
    }""",
     """            } catch (error) {
                console.error("[wxlist] 请求失败:", error);
                failure = `百度网盘 /share/wxlist 请求失败` +
                    (page > 1 ? `（第 ${page} 页，已取 ${allItems.length} 项，目录不完整）` : '') +
                    `：${error && error.message ? error.message : error}` +
                    '；请检查网络或稍后使用原始分享短链重试';
                break;
            }
        }
        if (failure) {
            const err = new Error(failure);
            err.errno = failureErrno;
            err.page = failurePage;
            throw err;
        }
        return allItems;
    }"""),

    ("P20b wxlist 根元数据只补缺不覆盖",
     """                // 保存根目录的 uk/shareid/seckey（后续可能需要）
                if (isRoot && data.data) {
                    wxlistMetadata = {
                        uk: getDataProp(data.data, 'uk'),
                        shareid: getDataProp(data.data, 'shareid'),
                        seckey: getDataProp(data.data, 'seckey', 'randsk')
                    };
                    console.log(`[wxlist] 保存元数据: uk=${wxlistMetadata.uk}, shareid=${wxlistMetadata.shareid}`);
                }""",
     """                // 保存根目录的 uk/shareid/seckey（后续可能需要；同分享保留首个根响应，后续页缺字段不覆盖）
                if (isRoot && data.data) {
                    const sameShare = !!(wxlistMetadata && wxlistMetadata.shorturl === shorturl);
                    const prevMeta = sameShare ? wxlistMetadata : {};
                    wxlistMetadata = {
                        shorturl,
                        uk: prevMeta.uk || getDataProp(data.data, 'uk'),
                        shareid: prevMeta.shareid || getDataProp(data.data, 'shareid'),
                        seckey: prevMeta.seckey || getDataProp(data.data, 'seckey', 'randsk')
                    };
                    console.log(`[wxlist] 保存元数据: uk=${wxlistMetadata.uk}, shareid=${wxlistMetadata.shareid}`);
                }"""),

    ("P21 share/list 失败变量与元数据兜底",
     """    async function getListByShareList(path) {
        const pageSize = 200;
        let page = 1;
        let allItems = [];

        const uk = getDataProp(yunDataCache, 'uk', 'SHARE_UK');
        const shareid = getDataProp(yunDataCache, 'shareid', 'SHARE_ID');
        const bdstoken = getDataProp(yunDataCache, 'bdstoken', 'BDSTOKEN') || getCookie('BDSTOKEN') || '';""",
     """    async function getListByShareList(path) {
        const pageSize = 200;
        let page = 1;
        let allItems = [];
        let failure = null;

        const rootMeta = (wxlistMetadata && wxlistMetadata.shorturl === getShortUrl()) ? wxlistMetadata : null;
        const uk = getDataProp(yunDataCache, 'share_uk', 'uk', 'SHARE_UK') || getDataProp(rootMeta, 'uk');
        const shareid = getDataProp(yunDataCache, 'shareid', 'SHARE_ID') || getDataProp(rootMeta, 'shareid');
        if (!uk || !shareid) {
            throw new Error('百度网盘 /share/list 缺少分享元数据（uk/shareid），无法获取目录；请使用原始分享短链打开页面并确认提取码后重试');
        }
        const bdstoken = getDataProp(yunDataCache, 'bdstoken', 'BDSTOKEN') || getCookie('BDSTOKEN') || '';"""),

    ("P21b share/list 签名按分享缓存且失败不锁死",
     """        if (!sign || !timestamp) {
            if (!signTimestampCache) {
                signTimestampCache = await getSignAndTimestamp(shareid, uk);
            }
            sign = signTimestampCache.sign || sign;
            timestamp = signTimestampCache.timestamp || timestamp;
        }""",
     """        if (!sign || !timestamp) {
            const signKey = `${getShortUrl()}|${uk}|${shareid}`;
            if (!signTimestampCache || signTimestampCache.key !== signKey) {
                const signData = await getSignAndTimestamp(shareid, uk);
                signTimestampCache = (signData && signData.sign && signData.timestamp)
                    ? { key: signKey, sign: signData.sign, timestamp: signData.timestamp }
                    : null;
            }
            sign = (signTimestampCache && signTimestampCache.sign) || sign;
            timestamp = (signTimestampCache && signTimestampCache.timestamp) || timestamp;
        }"""),

    ("P22 share/list 非零 errno 记录失败",
     """                if (data.errno !== 0) {
                    console.error(`[share/list] errno=${data.errno}, path=${path}`);

                    // 如果 share/list 失败，自动降级到 wxlist
                    if (data.errno === -2 && allItems.length === 0) {
                        console.warn("[百度导出] share/list 失败，尝试降级到 wxlist...");
                        apiMode = 'wxlist';
                        return await getListByWxList(path, (path === '/' || path === ''));
                    }
                    break;
                }""",
     """                if (data.errno !== 0) {
                    console.error(`[share/list] errno=${data.errno}, path=${path}`);

                    // 如果 share/list 失败，自动降级到 wxlist
                    if (data.errno === -2 && allItems.length === 0) {
                        console.warn("[百度导出] share/list 失败，尝试降级到 wxlist...");
                        apiMode = 'wxlist';
                        return await getListByWxList(path, (path === '/' || path === ''));
                    }
                    failure = `百度网盘 /share/list 返回 errno=${data.errno}` +
                        (data.show_msg ? `（${data.show_msg}）` : '') +
                        (page > 1 ? `（第 ${page} 页，已取 ${allItems.length} 项，目录不完整）` : '') +
                        '；请确认分享链接和提取码有效，并使用原始分享短链重新打开页面后重试';
                    break;
                }"""),

    ("P23 share/list 异常与尾部抛错",
     """            } catch (error) {
                console.error("[share/list] 请求失败:", error);
                break;
            }
        }
        return allItems;
    }""",
     """            } catch (error) {
                console.error("[share/list] 请求失败:", error);
                failure = `百度网盘 /share/list 请求失败` +
                    (page > 1 ? `（第 ${page} 页，已取 ${allItems.length} 项，目录不完整）` : '') +
                    `：${error && error.message ? error.message : error}` +
                    '；请检查网络或稍后使用原始分享短链重试';
                break;
            }
        }
        if (failure) throw new Error(failure);
        return allItems;
    }"""),

    ("P24a initApi 按分享隔离状态与缓存",
     """    let apiMode = null;          // 'wxlist' | 'sharelist'
    let yunDataCache = null;
    let signTimestampCache = null; // { sign, timestamp }
    let wxlistMetadata = null;    // { uk, shareid, sekey/randsk } 从 wxlist 根目录响应中保存

    async function initApi() {
        if (apiMode) return; // 已初始化

        // 尝试获取 yunData（重试5次）""",
     """    let apiMode = null;          // 'wxlist' | 'sharelist'
    let apiShareKey = null;      // 当前 apiMode 与缓存所属的分享短链
    let yunDataCache = null;
    let signTimestampCache = null; // { key, sign, timestamp } 按分享缓存，仅存成功结果
    let wxlistMetadata = null;    // { shorturl, uk, shareid, seckey } 从 wxlist 根目录响应中保存

    async function initApi() {
        const shareKey = getShortUrl();
        if (apiMode && apiShareKey === shareKey) return; // 已初始化
        if (apiMode) {
            // 切换分享后丢弃上一分享的初始化状态与缓存，避免串用
            apiMode = null;
            signTimestampCache = null;
            wxlistMetadata = null;
        }
        apiShareKey = shareKey;

        // 尝试获取 yunData（重试5次）"""),

    ("P24 initApi 优先取 share_uk",
     """        if (yunDataCache) {
            const uk = getDataProp(yunDataCache, 'uk', 'SHARE_UK');
            const shareid = getDataProp(yunDataCache, 'shareid', 'SHARE_ID');""",
     """        if (yunDataCache) {
            const uk = getDataProp(yunDataCache, 'share_uk', 'uk', 'SHARE_UK');
            const shareid = getDataProp(yunDataCache, 'shareid', 'SHARE_ID');"""),

    ("P24b initApi 仅缓存成功的 sign/timestamp（按分享隔离）",
     """            if (uk && shareid) {
                // 尝试获取 sign/timestamp
                signTimestampCache = await getSignAndTimestamp(shareid, uk);
                apiMode = 'sharelist';""",
     """            if (uk && shareid) {
                // 尝试获取 sign/timestamp（失败不缓存，重试时可重新获取）
                const signKey = `${getShortUrl()}|${uk}|${shareid}`;
                const signData = await getSignAndTimestamp(shareid, uk);
                signTimestampCache = (signData && signData.sign && signData.timestamp)
                    ? { key: signKey, sign: signData.sign, timestamp: signData.timestamp }
                    : null;
                apiMode = 'sharelist';"""),

    ("P25 baiduList 降级与错误透传",
     """    async function baiduList(path = '/') {
        await initApi();

        if (apiMode === 'wxlist') {
            const isRoot = (path === '/' || path === '' || !path);
            const items = await getListByWxList(path || '/', isRoot);
            // 如果 wxlist 也返回空，尝试降级到 share/list
            if (items.length === 0 && yunDataCache && apiMode === 'wxlist') {
                console.warn("[百度导出] wxlist 返回空，尝试降级到 share/list...");
                const shareItems = await getListByShareList(path);
                if (shareItems.length > 0) {
                    apiMode = 'sharelist';
                    return shareItems;
                }
            }
            return items;
        }

        if (apiMode === 'sharelist') {
            return await getListByShareList(path);
        }

        console.error("[百度导出] API 未初始化");
        return [];
    }""",
     """    async function baiduList(path = '/') {
        await initApi();

        if (apiMode === 'wxlist') {
            const isRoot = (path === '/' || path === '' || !path);
            let wxError = null;
            let items = [];
            try {
                items = await getListByWxList(path || '/', isRoot);
            } catch (e) {
                wxError = e;
                console.warn("[百度导出] wxlist 失败:", e && e.message ? e.message : e);
            }
            // 如果 wxlist 失败或返回空，尝试降级到 share/list
            const hasShareMeta = !!(wxlistMetadata && wxlistMetadata.shorturl === getShortUrl() && wxlistMetadata.uk && wxlistMetadata.shareid);
            if ((wxError || items.length === 0) && (yunDataCache || hasShareMeta) && apiMode === 'wxlist') {
                console.warn("[百度导出] wxlist 失败或返回空，尝试降级到 share/list...");
                try {
                    const shareItems = await getListByShareList(path);
                    if (shareItems.length > 0) {
                        apiMode = 'sharelist';
                        return shareItems;
                    }
                    if (!wxError) return shareItems;
                } catch (shareError) {
                    if (wxError) {
                        throw new Error((wxError.message || wxError) + '；降级 /share/list 也失败：' + (shareError.message || shareError));
                    }
                    console.warn("[百度导出] 降级 share/list 失败，沿用 wxlist 结果:", shareError && shareError.message ? shareError.message : shareError);
                }
            }
            if (wxError) throw wxError;
            return items;
        }

        if (apiMode === 'sharelist') {
            return await getListByShareList(path);
        }

        throw new Error("无法导出：未识别到分享短链或页面分享数据（uk/shareid）。请使用原始分享短链打开页面，确认提取码并等待页面加载完成后重试。");
    }"""),

    ("P26 exportText 提示可换行",
     '                pTip.style.cssText = "font-size:12px; color:#1677ff; margin-top:10px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;";',
     '                pTip.style.cssText = "font-size:12px; color:#1677ff; margin-top:10px; white-space:normal; word-break:break-word; line-height:1.5;";'),

    ("P27 exportText 重试时重置提示",
     '            pTip.innerText = "正在统计文件总数...";',
     """            pTip.style.color = '#1677ff';
            pTip.innerText = "正在统计文件总数...";"""),

    ("P28 exportText 空结果保留面板",
     """            if (totalNodes === 0) {
                pTip.innerText = "未获取到任何文件。可能原因：1)未输入提取码 2)链接已失效 3)页面未完全加载。请按F12查看控制台日志。";
                if (confirmBtn) {
                    confirmBtn.disabled = false;
                    confirmBtn.innerText = "导出";
                }
                return;
            }""",
     """            if (totalNodes === 0) {
                pTip.style.color = '#d93025';
                pTip.innerText = "未获取到任何文件。可能原因：1)未输入提取码 2)链接已失效 3)页面未完全加载。请处理后重新点击“导出”重试，或按F12查看控制台日志。";
                if (confirmBtn) {
                    confirmBtn.disabled = false;
                    confirmBtn.innerText = "导出";
                }
                return;
            }"""),

    ("P29 exportText 记录是否成功",
     """        try {
            const confirmBtn = document.getElementById('confirmBtn');""",
     """        let succeeded = false;

        try {
            const confirmBtn = document.getElementById('confirmBtn');"""),

    ("P30 exportText 失败保留面板可重试",
     """            URL.revokeObjectURL(url);

        } catch (error) {
            console.error("[百度导出] 导出失败:", error);
            alert('导出失败，请按F12查看控制台日志获取详细错误信息。');
        } finally {
            if (dialogElement && dialogElement.parentNode) {
                dialogElement.parentNode.removeChild(dialogElement);
            }
        }""",
     """            URL.revokeObjectURL(url);
            succeeded = true;

        } catch (error) {
            console.error("[百度导出] 导出失败:", error);
            const msg = (error && error.message) ? error.message : String(error);
            const failTip = document.getElementById('exportProgressTip');
            if (failTip) {
                failTip.style.color = '#d93025';
                failTip.innerText = `导出失败：${msg}。可修正后重新点击“导出”重试。`;
            }
            const failBtn = document.getElementById('confirmBtn');
            if (failBtn) {
                failBtn.disabled = false;
                failBtn.innerText = "导出";
            }
            alert(`导出失败：${msg}\\n请按F12查看控制台日志获取详细错误信息。`);
        } finally {
            if (succeeded && dialogElement && dialogElement.parentNode) {
                dialogElement.parentNode.removeChild(dialogElement);
            }
        }"""),

    ("P31 pagelist 状态变量",
     """    let apiMode = null;          // 'wxlist' | 'sharelist'
    let apiShareKey = null;      // 当前 apiMode 与缓存所属的分享短链
    let yunDataCache = null;""",
     """    let apiMode = null;          // 'wxlist' | 'sharelist' | 'pagelist'
    let apiShareKey = null;      // 当前 apiMode 与缓存所属的分享短链
    let yunDataCache = null;
    let shareListShortUrl = '';  // 'pagelist' 当前分享已核实/兼容的 shorturl
    let pageToLegacyFallbackUsed = false; // 页面接口根请求明确不支持 → 旧协议回退（每分享一次）
    let legacyToPageCompatUsed = false;   // 旧链根 wxlist errno=2 → 23 位格式兼容（每分享一次）"""),

    ("P32 新页面协议同源 GET /share/list",
     "    // ==================== 方案A：/share/wxlist（POST）— 最可靠 ====================",
     r"""    // ==================== 新页面协议：同源 GET /share/list ====================
    // 实测：新 /s/<23位> 分享页里，页面自身用同源 GET /share/list 取目录，
    // shorturl 是 /s/ 段去首位后的 22 位（首位不一定是 '1'）；根目录 root=1 不带 dir，
    // 子目录 root=0&dir=<接口原始 path>（单次编码），不再依赖 uk/shareid/sign。
    function isPanSharePage() {
        return location.hostname === 'pan.baidu.com' && /^\/s\/[^/]+/.test(location.pathname);
    }

    // 仅当当前页面同源 /share/list 资源记录中的 shorturl 与本分享严格匹配
    // （/s/ 段 = 一位前缀 + shorturl）时才主动选页面接口；旧式 1+22 若记录给完整段不匹配，保留旧链。
    function resolvePageShareListShortUrl(shareSeg) {
        if (!shareSeg || !isPanSharePage()) return '';
        try {
            if (typeof performance !== 'undefined' && performance && typeof performance.getEntriesByType === 'function') {
                const entries = performance.getEntriesByType('resource') || [];
                for (let i = entries.length - 1; i >= 0; i--) {
                    const entry = entries[i] || {};
                    const name = entry.name ? String(entry.name) : '';
                    if (!name) continue;
                    let u = null;
                    try { u = new URL(name, location.href); } catch (e) { continue; }
                    if (u.origin !== location.origin || u.pathname !== '/share/list') continue;
                    if (typeof entry.responseStatus === 'number' && entry.responseStatus !== 0 && entry.responseStatus !== 200) continue;
                    const s = u.searchParams.get('shorturl') || '';
                    if (!/^[A-Za-z0-9_-]+$/.test(s)) continue;
                    if (shareSeg.length === s.length + 1 && shareSeg.slice(1) === s) return s;
                }
            }
        } catch (e) { }
        return '';
    }

    // 已实测证实的 23 位 /s/ 段格式（去首位，不是只去 '1'）；只在旧链根 errno=2 后受限兼容一次
    function confirmed23ShortUrl(shareSeg) {
        if (!shareSeg || !isPanSharePage()) return '';
        if (!/^[A-Za-z0-9_-]{23}$/.test(shareSeg)) return '';
        return shareSeg.slice(1);
    }

    // 同源 GET /share/list：连接与 res.json() 共用一个 30 秒超时，超时 abort 并清理定时器
    async function fetchPageShareListJson(url) {
        const timeoutMs = 30000;
        let timer = null;
        let controller = null;
        if (typeof AbortController !== 'undefined') {
            try { controller = new AbortController(); } catch (e) { controller = null; }
        }
        const timeoutPromise = new Promise((resolve, reject) => {
            timer = setTimeout(() => {
                if (controller) { try { controller.abort(); } catch (e) { } }
                const err = new Error('请求超时（30 秒）');
                err.code = 'TIMEOUT';
                reject(err);
            }, timeoutMs);
        });
        try {
            const work = (async () => {
                const init = {
                    method: 'GET',
                    credentials: 'same-origin',
                    headers: { 'Accept': 'application/json, text/plain, */*' }
                };
                if (controller) init.signal = controller.signal;
                const res = await fetch(url, init);
                if (!res || (typeof res.ok === 'boolean' && !res.ok) || (res.status && res.status !== 200)) {
                    throw new Error('HTTP ' + (res && res.status ? res.status : '响应异常'));
                }
                try {
                    return await res.json();
                } catch (parseError) {
                    throw new Error('JSON Parse Error: ' + (parseError && parseError.message ? parseError.message : parseError));
                }
            })();
            work.catch(() => { }); // 超时后底层可能迟到 reject，避免未处理拒绝
            return await Promise.race([work, timeoutPromise]);
        } finally {
            if (timer !== null) clearTimeout(timer);
        }
    }

    async function getListByPageShareList(path, isRoot, shorturl) {
        const pageSize = 100;
        let page = 1;
        const allItems = [];
        let failure = null;
        let failureCode = null;
        let failureErrno = null;
        let failurePage = 0;
        const seenFullPages = new Set();

        while (true) {
            const params = {
                web: '1', app_id: '250528', desc: '1', showempty: '0',
                page, num: pageSize, order: 'time',
                shorturl, root: isRoot ? '1' : '0',
                view_mode: '1', channel: 'chunlei', clienttype: '0'
            };
            if (!isRoot) {
                if (!path || path === '/') {
                    failure = '百度网盘 /share/list 缺少子目录路径，无法获取目录';
                    failureCode = 'INVALID';
                    failurePage = page;
                    break;
                }
                params.dir = path;
            }
            // 参数逐个 encodeURIComponent 单次编码（空格 %20、& # % ? + 均不双重编码）
            const query = Object.entries(params)
                .filter(([, v]) => v !== undefined && v !== null && v !== '')
                .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
                .join('&');
            const url = `${location.origin}/share/list?${query}`;

            try {
                const data = await fetchPageShareListJson(url);

                console.log(`[share/list] page=${page}, root=${isRoot ? 1 : 0}, errno=${data && data.errno}`);

                if (!data || typeof data !== 'object' || Array.isArray(data) || typeof data.errno !== 'number') {
                    failure = '百度网盘 /share/list 响应不是有效对象' +
                        (page > 1 ? `（第 ${page} 页，已取 ${allItems.length} 项，目录不完整）` : '') +
                        '；请确认页面已正常加载后重试';
                    failureCode = 'INVALID';
                    failurePage = page;
                    break;
                }
                if (data.errno !== 0) {
                    console.error(`[share/list] errno=${data.errno}, page=${page}`);
                    failure = `百度网盘 /share/list 返回 errno=${data.errno}` +
                        (data.show_msg ? `（${data.show_msg}）` : '') +
                        (page > 1 ? `（第 ${page} 页，已取 ${allItems.length} 项，目录不完整）` : '') +
                        '；请确认分享链接和提取码有效，并使用原始分享短链重新打开页面后重试';
                    failureErrno = data.errno;
                    failurePage = page;
                    // 首个根请求明确不支持（实测 2=参数不匹配 / 140=shorturl 被拒）才允许回退一次旧协议
                    failureCode = (isRoot && page === 1 && (data.errno === 2 || data.errno === 140))
                        ? 'ROOT_UNSUPPORTED' : 'API';
                    break;
                }
                if (!Array.isArray(data.list)) {
                    failure = '百度网盘 /share/list 响应缺少有效列表' +
                        (page > 1 ? `（第 ${page} 页，已取 ${allItems.length} 项，目录不完整）` : '') +
                        '；请稍后使用原始分享短链重试';
                    failureCode = 'INVALID';
                    failurePage = page;
                    break;
                }

                const list = data.list;
                // 满页才做重复签名检测：正常大目录按 list.length < pageSize 或空页终止，
                // 空页不是重复；持续回同一满页/满页循环才报错。不设任意分页上限。
                if (list.length > 0 && list.length === pageSize) {
                    const pageSig = JSON.stringify(list);
                    if (seenFullPages.has(pageSig)) {
                        failure = `百度网盘 /share/list 返回重复的满页（第 ${page} 页），目录不完整；请稍后重试`;
                        failureCode = 'REPEAT';
                        failurePage = page;
                        break;
                    }
                    seenFullPages.add(pageSig);
                }
                allItems.push(...list);
                console.log(`[share/list] page=${page}, fetched=${list.length}`);
                if (list.length < pageSize) break;
                page++;
                await delay(500);
            } catch (error) {
                console.error(`[share/list] 请求失败 page=${page}`);
                failure = `百度网盘 /share/list 请求失败` +
                    (page > 1 ? `（第 ${page} 页，已取 ${allItems.length} 项，目录不完整）` : '') +
                    `：${error && error.message ? error.message : error}` +
                    '；请检查网络或稍后使用原始分享短链重试';
                failureCode = (error && error.code === 'TIMEOUT') ? 'TIMEOUT' : 'REQUEST';
                failurePage = page;
                break;
            }
        }
        if (failure) {
            const err = new Error(failure);
            err.code = failureCode;
            err.errno = failureErrno;
            err.page = failurePage;
            throw err;
        }
        return allItems;
    }

    // ==================== 方案A：/share/wxlist（POST）— 最可靠 ===================="""),

    ("P33 initApi 优先核实新页面协议 shorturl",
     """        apiShareKey = shareKey;

        // 尝试获取 yunData（重试5次）""",
     """        apiShareKey = shareKey;
        shareListShortUrl = '';
        pageToLegacyFallbackUsed = false;
        legacyToPageCompatUsed = false;

        // 仅在 pan.baidu.com/s/ 且当前页面同源 /share/list 资源记录与本分享严格匹配时主动选页面接口；
        // 无资源证据先走旧链，不在选择阶段强行切 23 位段。
        const pageShortUrl = resolvePageShareListShortUrl(shareKey);
        if (pageShortUrl) {
            shareListShortUrl = pageShortUrl;
            apiMode = 'pagelist';
            console.log("[百度导出] 模式：同源 GET /share/list（页面资源记录匹配当前分享）");
            return;
        }

        // 尝试获取 yunData（重试5次）"""),

    ("P34 baiduList 接入 pagelist 模式与一次性回退/兼容",
     """    async function baiduList(path = '/') {
        await initApi();

        if (apiMode === 'wxlist') {
            const isRoot = (path === '/' || path === '' || !path);
            let wxError = null;
            let items = [];
            try {
                items = await getListByWxList(path || '/', isRoot);
            } catch (e) {
                wxError = e;
                console.warn("[百度导出] wxlist 失败:", e && e.message ? e.message : e);
            }
            // 如果 wxlist 失败或返回空，尝试降级到 share/list
            const hasShareMeta = !!(wxlistMetadata && wxlistMetadata.shorturl === getShortUrl() && wxlistMetadata.uk && wxlistMetadata.shareid);
            if ((wxError || items.length === 0) && (yunDataCache || hasShareMeta) && apiMode === 'wxlist') {
                console.warn("[百度导出] wxlist 失败或返回空，尝试降级到 share/list...");
                try {
                    const shareItems = await getListByShareList(path);
                    if (shareItems.length > 0) {
                        apiMode = 'sharelist';
                        return shareItems;
                    }
                    if (!wxError) return shareItems;
                } catch (shareError) {
                    if (wxError) {
                        throw new Error((wxError.message || wxError) + '；降级 /share/list 也失败：' + (shareError.message || shareError));
                    }
                    console.warn("[百度导出] 降级 share/list 失败，沿用 wxlist 结果:", shareError && shareError.message ? shareError.message : shareError);
                }
            }
            if (wxError) throw wxError;
            return items;
        }

        if (apiMode === 'sharelist') {
            return await getListByShareList(path);
        }

        throw new Error("无法导出：未识别到分享短链或页面分享数据（uk/shareid）。请使用原始分享短链打开页面，确认提取码并等待页面加载完成后重试。");
    }""",
     """    async function baiduList(path = '/') {
        await initApi();

        const isRoot = (path === '/' || path === '' || !path);
        const shareKey = getShortUrl();

        // 新页面协议（pagelist）：资源严格匹配时主动选中；根首屏明确不支持时只回退旧协议一次。
        // 子目录/翻页中途失败直接抛错，不当作根不支持、不导出残缺结果。
        if (apiMode === 'pagelist') {
            if (!shareListShortUrl || apiShareKey !== shareKey) {
                throw new Error('百度网盘 /share/list 缺少已核实的分享短链，无法获取目录；请使用原始分享短链重新打开页面后重试');
            }
            try {
                return await getListByPageShareList(path || '/', isRoot, shareListShortUrl);
            } catch (e) {
                if (isRoot && e && e.code === 'ROOT_UNSUPPORTED' && !pageToLegacyFallbackUsed) {
                    pageToLegacyFallbackUsed = true;
                    apiMode = 'wxlist';
                    console.warn("[百度导出] 页面接口根请求明确不支持，回退旧协议一次");
                } else {
                    throw e;
                }
            }
        }

        if (apiMode === 'wxlist') {
            let wxError = null;
            let items = [];
            try {
                items = await getListByWxList(path || '/', isRoot);
            } catch (e) {
                wxError = e;
                console.warn("[百度导出] wxlist 失败");
            }

            // 无资源证据/资源过期：仅当旧 wxlist 根首屏 errno=2 时，对已证实 23 位 /s/ 段做一次受限兼容；
            // 只用当前分享段推导 shorturl，不采信无关资源；与页面→旧协议回退互斥，避免循环。
            if (isRoot && wxError && wxError.errno === 2 && wxError.page === 1 &&
                !legacyToPageCompatUsed && !pageToLegacyFallbackUsed) {
                const compatShortUrl = confirmed23ShortUrl(shareKey);
                if (compatShortUrl) {
                    legacyToPageCompatUsed = true;
                    console.warn("[百度导出] wxlist 根 errno=2，按已证实 23 位格式兼容页面接口一次");
                    try {
                        const compatItems = await getListByPageShareList(path || '/', true, compatShortUrl);
                        apiMode = 'pagelist';
                        shareListShortUrl = compatShortUrl;
                        return compatItems;
                    } catch (compatError) {
                        // 兼容尝试的根首屏明确不支持才继续原旧协议降级；中途/超时/其它错误直接抛错
                        if (!(compatError && compatError.code === 'ROOT_UNSUPPORTED')) {
                            throw compatError;
                        }
                        console.warn("[百度导出] 页面接口兼容尝试明确不支持，继续旧协议降级");
                    }
                }
            }

            // 如果 wxlist 失败或返回空，尝试降级到 share/list
            const hasShareMeta = !!(wxlistMetadata && wxlistMetadata.shorturl === getShortUrl() && wxlistMetadata.uk && wxlistMetadata.shareid);
            if ((wxError || items.length === 0) && (yunDataCache || hasShareMeta) && apiMode === 'wxlist') {
                console.warn("[百度导出] wxlist 失败或返回空，尝试降级到 share/list...");
                try {
                    const shareItems = await getListByShareList(path);
                    if (shareItems.length > 0) {
                        apiMode = 'sharelist';
                        return shareItems;
                    }
                    if (!wxError) return shareItems;
                } catch (shareError) {
                    if (wxError) {
                        throw new Error((wxError.message || wxError) + '；降级 /share/list 也失败：' + (shareError.message || shareError));
                    }
                    console.warn("[百度导出] 降级 share/list 失败，沿用 wxlist 结果");
                }
            }
            if (wxError) throw wxError;
            return items;
        }

        if (apiMode === 'sharelist') {
            return await getListByShareList(path);
        }

        throw new Error("无法导出：未识别到分享短链或页面分享数据（uk/shareid）。请使用原始分享短链打开页面，确认提取码并等待页面加载完成后重试。");
    }"""),
]


def apply(text: str) -> str:
    for name, old, new in PATCHES:
        if old is None:
            start = text.index("// ==UserScript==")
            end = text.index("// ==/UserScript==") + len("// ==/UserScript==")
            text = text[:start] + HEADER + text[end:]
            print("  ok  %-24s (header %d -> %d B)" % (name, end - start, len(HEADER)))
            continue
        body = {"PROVIDERS": PROVIDERS, "COUNTTOTAL": COUNTTOTAL, "BUILDTREE": BUILDTREE}.get(new, new)
        hits = text.count(old)
        if hits != 1:
            raise SystemExit("锚点 %s 命中 %d 次（应为 1），中止不落盘" % (name, hits))
        text = text.replace(old, body, 1)
        print("  ok  %-24s (%d -> %d B)" % (name, len(old), len(body)))
    return text


def main() -> int:
    src = SRC.read_text(encoding="utf-8")
    print("baseline %s  %d B  sha256=%s" % (
        SRC.name, len(src.encode("utf-8")),
        hashlib.sha256(src.encode("utf-8")).hexdigest()[:16]))
    out = apply(src)
    DST.write_text(out, encoding="utf-8", newline="\n")
    data = DST.read_bytes()
    print("built    %s  %d B  sha256=%s" % (DST.name, len(data),
                                            hashlib.sha256(data).hexdigest()[:16]))
    if data.startswith(b"\xef\xbb\xbf"):
        raise SystemExit("产物带 BOM，不合规")
    if b"\r\n" in data:
        raise SystemExit("产物含 CRLF，不合规")
    return 0


if __name__ == "__main__":
    sys.exit(main())
