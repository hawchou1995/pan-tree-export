/**
 * pan-tree-export v3.0.6 百度新分享页协议回归（独立文件，不改动前轮锁定的 test/pan-tree-export.test.js 用例）。
 *
 *   node test/baidu-share-list-protocol.test.js
 *
 * 被测的是产物字节本身：读 pan-tree-export.user.js 原文，仅在末尾把 IIFE 收尾 `})();`
 * 换成导出钩子，然后放进 vm 里跑；同源 fetch / 资源记录 / GM 均为沙箱替身。
 *
 * 实测口径（2026-12 用户原 /s/<23位>#list/path=%2F 页面同源单变量）：
 *   - GET /share/list 的 shorturl = /s/ 段去首位后的 22 位（首位不一定是 '1'）；
 *   - 根目录 root=1 且不带 dir；子目录 root=0&dir=<接口原始 path 单次编码>；
 *   - 完整 23 位作 shorturl 返回 140，root=0 不带 dir 返回 2；旧 wxlist 返回 2。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'pan-tree-export.user.js');

let pass = 0;
const failures = [];
function ok(name, cond, extra) {
    if (cond) { pass++; console.log('  ok   ' + name); }
    else { failures.push(name + (extra ? ' :: ' + extra : '')); console.log('  FAIL ' + name + (extra ? ' :: ' + extra : '')); }
}
function eq(name, got, want) {
    ok(name, JSON.stringify(got) === JSON.stringify(want),
        'got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want));
}

const EXPORTS = ['PROVIDERS', 'PROVIDER', 'exportText', 'getShortUrl', 'extractItemFields'];

const OPTS = { includeTree: true, includeIcons: true, includeSize: true, includeHeader: true, includeStats: true };

// 22 位短链体 + 1 位前缀 = 23 位 /s/ 段；首位刻意不是 '1'
const BODY_A = 'Ab3dE6gH9jK2mN5pQ8sT1v';
const SEG_A = 'k' + BODY_A;
const BODY_B = 'Xy7wV4uS3rQ2pO1nM0lK9j'; // 22 位
const SEG_B = 'z' + BODY_B;
const LONG_BODY = 'Zz9Yy8Xx7Ww6Vv5Uu4Tt3Ss'; // 23 位
const LONG_SEG = 'q' + LONG_BODY;              // 24 位，非 23 位格式
const LEGACY_SEG = '1gf562519';

function jsonResponse(obj, status = 200) {
    return { status, ok: status >= 200 && status < 300, json: async () => obj, text: async () => JSON.stringify(obj) };
}
function rawParam(url, key) {
    const m = new RegExp('[?&]' + key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '=([^&]*)').exec(url);
    return m ? m[1] : null;
}

// ---------------------------------------------------------------- 沙箱

function makeStorage() {
    const m = new Map();
    return {
        getItem: (k) => (m.has(String(k)) ? m.get(String(k)) : null),
        setItem: (k, v) => m.set(String(k), String(v)),
        removeItem: (k) => m.delete(String(k)),
        key: (i) => Array.from(m.keys())[i] ?? null,
        get length() { return m.size; }
    };
}

function makeSandbox(start = {}) {
    const box = {};
    const logs = [];
    box.__logs = logs;
    box.console = {
        log: (...a) => logs.push(a.map(String).join(' ')),
        warn: (...a) => logs.push(a.map(String).join(' ')),
        error: (...a) => logs.push(a.map(String).join(' '))
    };

    const loc = {
        hostname: start.hostname || 'pan.baidu.com',
        pathname: start.pathname || ('/s/' + SEG_A),
        search: start.search || '',
        hash: start.hash || '',
        origin: 'https://' + (start.hostname || 'pan.baidu.com')
    };
    loc.href = loc.origin + loc.pathname + loc.search + loc.hash;
    box.location = loc;

    box.__resources = start.resources || [];
    box.performance = {
        getEntriesByType(type) { return type === 'resource' ? box.__resources.slice() : []; }
    };

    box.localStorage = makeStorage();
    box.sessionStorage = makeStorage();
    box.navigator = { userAgent: 'node-test' };
    box.document = {
        cookie: '',
        readyState: 'loading',
        body: { appendChild() { }, removeChild() { } },
        addEventListener() { },
        getElementById() { return null; },
        querySelectorAll() { return []; },
        createElement() { return { style: {}, appendChild() { }, removeChild() { }, addEventListener() { } }; }
    };
    box.window = { addEventListener() { }, location: box.location };
    box.unsafeWindow = {};
    box.alert = () => { };
    box.GM_registerMenuCommand = () => { };
    box.Blob = function (parts) { box.__blob = parts.join(''); };
    box.URL = URL;
    box.URLSearchParams = URLSearchParams;
    box.URL.createObjectURL = () => 'blob:test';
    box.URL.revokeObjectURL = () => { };
    // 假时钟：普通 delay 立即执行；>=30s 的 fetch 超时定时器暂存，由用例手动触发（非真实等待）
    box.__longTimers = new Map();
    box.__nextTimerId = 1;
    box.setTimeout = (fn, ms) => {
        if (ms >= 30000) {
            const id = box.__nextTimerId++;
            box.__longTimers.set(id, { fn, ms });
            return id;
        }
        fn();
        return 0;
    };
    box.clearTimeout = (id) => { box.__longTimers.delete(id); };
    box.AbortController = AbortController;

    // GM 请求：真实 3.0.5 走 wxlist 会拿到 errno=2；记录每一次调用供断言「新协议不依赖 GM」
    box.__gmCalls = [];
    box.__gmHandler = null;
    box.GM_xmlhttpRequest = (opts) => {
        box.__gmCalls.push({ url: opts.url, method: opts.method || 'GET', data: opts.data || null });
        const res = box.__gmHandler ? box.__gmHandler(opts) : { errno: 2 };
        if (res && res.__networkError) { opts.onerror({ message: res.__networkError }); return; }
        if (res && res.__status && res.__status !== 200) { opts.onload({ status: res.__status, responseText: '' }); return; }
        opts.onload({ status: 200, responseText: JSON.stringify(res) });
    };

    // 同源 fetch 替身：记录 url/init
    box.__fetchCalls = [];
    box.__fetchHandler = async () => { throw new Error('未设置 fetch handler'); };
    box.fetch = async (input, init) => {
        box.__fetchCalls.push({ url: String(input), init: init || {} });
        return box.__fetchHandler(String(input), init || {});
    };
    return box;
}

function loadProduct(box) {
    const src = fs.readFileSync(SRC, 'utf8');
    const tail = '})();';
    if (!src.trimEnd().endsWith(tail)) throw new Error('产物结尾不是 })(); —— 结构变了，测试拒绝继续');
    const hook = '\n    globalThis.__T = { ' + EXPORTS.join(', ') + ' };\n})();';
    const patched = src.trimEnd().slice(0, -tail.length) + hook;
    vm.createContext(box);
    vm.runInContext(patched, box, { filename: 'pan-tree-export.user.js' });
    if (!box.__T) throw new Error('导出钩子没生效');
    return box.__T;
}

function setPage(box, opts) {
    const loc = box.location;
    loc.hostname = opts.hostname || 'pan.baidu.com';
    loc.pathname = opts.pathname;
    loc.search = opts.search || '';
    loc.hash = opts.hash || '';
    loc.origin = 'https://' + loc.hostname;
    loc.href = loc.origin + loc.pathname + loc.search + loc.hash;
    if (opts.resources) box.__resources = opts.resources;
}

function makeExportDom(bbox) {
    const body = {
        id: '',
        children: [],
        parentNode: null,
        appendChild(el) { el.parentNode = body; body.children.push(el); },
        removeChild(el) {
            const i = body.children.indexOf(el);
            if (i >= 0) body.children.splice(i, 1);
            el.parentNode = null;
        }
    };
    const find = (root, id) => {
        if (root.id === id) return root;
        for (const child of root.children || []) {
            const hit = find(child, id);
            if (hit) return hit;
        }
        return null;
    };
    const create = (tag) => ({
        tagName: String(tag).toUpperCase(), id: '', style: {}, parentNode: null, children: [],
        disabled: false, innerText: '', value: '', href: '', download: '', onclick: null,
        appendChild(child) { child.parentNode = this; this.children.push(child); },
        removeChild(child) { const i = this.children.indexOf(child); if (i >= 0) this.children.splice(i, 1); child.parentNode = null; },
        addEventListener() { },
        click() { bbox.__clickedDownload = this.download; bbox.__downloadCount = (bbox.__downloadCount || 0) + 1; }
    });
    bbox.document.body = body;
    bbox.document.createElement = create;
    bbox.document.getElementById = (id) => find(body, id);
    const dialog = create('div');
    dialog.id = 'baiduExportDialog';
    body.appendChild(dialog);
    const confirmBtn = create('button');
    confirmBtn.id = 'confirmBtn';
    confirmBtn.innerText = '导出';
    dialog.appendChild(confirmBtn);
    return { body, dialog, confirmBtn, find };
}

function loadPage(opts = {}) {
    const box = makeSandbox(opts);
    const T = loadProduct(box);
    const dom = makeExportDom(box);
    box.__downloadCount = 0;
    box.__blob = '';
    return { T, box, dom };
}

async function listOrError(T, handle = null) {
    const baidu = T.PROVIDERS.find((p) => p.id === 'baidu');
    try { return { list: await baidu.list(handle), error: null }; }
    catch (e) { return { list: null, error: e }; }
}

async function waitFor(cond, tries = 200) {
    for (let i = 0; i < tries; i++) {
        if (cond()) return true;
        await new Promise((r) => setImmediate(r));
    }
    return !!cond();
}

function triggerLongTimers(box) {
    const timers = Array.from(box.__longTimers.entries());
    for (const [id, t] of timers) {
        box.__longTimers.delete(id);
        t.fn();
    }
    return timers.length;
}

function resourceEntry(shorturl, extraQuery = '', status = 200) {
    return {
        name: 'https://pan.baidu.com/share/list?web=1&app_id=250528&desc=1&showempty=0&page=1&num=100&order=time' +
            '&shorturl=' + shorturl + '&root=1&view_mode=1&channel=chunlei&clienttype=0' + extraQuery,
        responseStatus: status
    };
}

const COMMON_PARAMS = ['web', 'app_id', 'desc', 'showempty', 'page', 'num', 'order', 'shorturl', 'root', 'view_mode', 'channel', 'clienttype'];
const ABSENT_PARAMS = ['uk', 'shareid', 'sign', 'timestamp', 'bdstoken'];

// 模拟真实新页面 /share/list 的响应：参数不对按实测返回 2 / 140
function makeProtocolHandler(opts) {
    const calls = [];
    const handler = async (url, init) => {
        const u = new URL(url);
        calls.push({ url, init, u, q: u.searchParams });
        if (u.origin !== 'https://pan.baidu.com' || u.pathname !== '/share/list') {
            throw new Error('意外的 fetch 地址: ' + url);
        }
        const q = u.searchParams;
        const shorturl = q.get('shorturl');
        const root = q.get('root');
        const dir = q.get('dir');
        if (opts.shorturl && shorturl !== opts.shorturl) {
            return jsonResponse({ errno: shorturl && shorturl.length === 23 ? 140 : 2 });
        }
        if (root === '1' && !q.has('dir')) {
            return jsonResponse({ errno: 0, list: typeof opts.root === 'function' ? opts.root(q) : (opts.root || []) });
        }
        if (root === '0' && q.has('dir') && (!opts.dirOk || opts.dirOk(dir))) {
            const list = typeof opts.dir === 'function' ? opts.dir(dir, q) : (opts.dir || []);
            return jsonResponse({ errno: 0, list });
        }
        return jsonResponse({ errno: 2 });
    };
    handler.calls = calls;
    return handler;
}

async function main() {

// ---------------------------------------------------------------- 用例

console.log('\n[14] 新协议：根/子/孙目录 + 页面参数 + #list/path=%2F + 特殊字符单次编码');
{
    ok('测试段长：23 位 / 首位非 1', SEG_A.length === 23 && SEG_A[0] !== '1' && BODY_A.length === 22, SEG_A.length + '/' + SEG_A[0]);

    const folderName = '中文 空格 & # % ? + 目录';
    const folderPath = '/' + folderName;
    const subName = '子 目录 & 2';
    const subPath = folderPath + '/' + subName;
    const childFiles = Array.from({ length: 14 }, (_, i) => ({
        isdir: 0, server_filename: `第 ${i + 1} 个 & #.txt`, size: 10, path: `${folderPath}/第 ${i + 1} 个 & #.txt`
    }));
    const grandFiles = Array.from({ length: 8 }, (_, i) => ({
        isdir: 0, server_filename: `深层 ${i + 1} [x] %.txt`, size: 100, path: `${subPath}/深层 ${i + 1} [x] %.txt`
    }));
    const rootItems = [{ isdir: 1, server_filename: folderName, size: 0, path: folderPath }];
    const childItems = [{ isdir: 1, server_filename: subName, size: 0, path: subPath }, ...childFiles];

    const { T, box, dom } = loadPage({
        pathname: '/s/' + SEG_A, search: '?pwd=ab12', hash: '#list/path=%2F',
        resources: [resourceEntry(BODY_A, '&bdstoken=very-secret-token')]
    });
    eq('getShortUrl 从 /s/ 取 23 位段（hash 不干扰）', T.getShortUrl(), SEG_A);

    const handler = makeProtocolHandler({
        shorturl: BODY_A,
        root: rootItems,
        dir: (dir) => (dir === folderPath ? childItems : (dir === subPath ? grandFiles : [])),
        dirOk: (dir) => (dir === folderPath || dir === subPath)
    });
    box.__fetchHandler = handler;

    box.__blob = '';
    await T.exportText(Infinity, dom.dialog, OPTS);

    ok('根/子/孙：成功下载一次', box.__downloadCount === 1, String(box.__downloadCount));
    ok('落盘文件名 BaiduPan_Tree_*.txt', /^BaiduPan_Tree_\d+\.txt$/.test(String(box.__clickedDownload)), String(box.__clickedDownload));
    const lines = box.__blob.split('\n');
    ok('根目录 1 项：带聚合大小的文件夹行',
        lines.includes('📂 中文 空格 & # % ? + 目录/ (940.00 B)'), JSON.stringify(lines));
    ok('子目录 15 项之一：二级文件夹行',
        lines.includes('    📂 子 目录 & 2/ (800.00 B)'), JSON.stringify(lines));
    ok('再下一层 8 项：含中文/空格/特殊字符的文件行',
        lines.includes('        📝 深层 1 [x] %.txt (100.00 B)'), JSON.stringify(lines));
    ok('统计正确（2 文件夹 / 22 文件 / 940 B）',
        lines[lines.length - 1] === '统计: 2 个文件夹, 22 个文件, 总大小 940.00 B', lines[lines.length - 1]);
    ok('全程未走 GM（不依赖测试 GM shim）', box.__gmCalls.length === 0, JSON.stringify(box.__gmCalls.map((c) => c.url)));

    const calls = handler.calls;
    eq('新协议请求数：预扫描 + 建树各一遍（根/子/孙 ×2）', calls.length, 6);
    const rootCall = calls[0];
    ok('根请求：同源 GET /share/list', !!rootCall && rootCall.u.origin === 'https://pan.baidu.com' && rootCall.u.pathname === '/share/list' && (rootCall.init.method || 'GET') === 'GET', rootCall && rootCall.url);
    eq('根请求：credentials 同源', rootCall ? rootCall.init.credentials : null, 'same-origin');
    eq('根请求：shorturl 为 22 位去首位段', rootCall ? rootCall.q.get('shorturl') : null, BODY_A);
    eq('根请求：root=1', rootCall ? rootCall.q.get('root') : null, '1');
    eq('根请求：不带 dir', rootCall ? rootCall.q.has('dir') : null, false);
    ok('根请求：页面参数齐全',
        !!rootCall && COMMON_PARAMS.every((k) => rootCall.q.has(k) && rootCall.q.get(k) !== ''),
        rootCall ? COMMON_PARAMS.filter((k) => !rootCall.q.has(k)).join(',') : 'no call');
    eq('根请求：app_id=250528', rootCall ? rootCall.q.get('app_id') : null, '250528');
    ok('根请求：不依赖 uk/shareid/sign/timestamp，不手取 bdstoken',
        !!rootCall && ABSENT_PARAMS.every((k) => !rootCall.q.has(k)),
        rootCall ? ABSENT_PARAMS.filter((k) => rootCall.q.has(k)).join(',') : 'no call');

    const childCall = calls.find((c) => c.q.get('root') === '0' && c.q.get('dir') === folderPath);
    ok('子请求：root=0 且 dir 为接口原始 path', !!childCall, JSON.stringify(calls.map((c) => c.url)));
    if (childCall) {
        eq('子请求：shorturl 同一分享', childCall.q.get('shorturl'), BODY_A);
        eq('子请求：credentials 同源', childCall.init.credentials, 'same-origin');
        eq('子请求：dir 原始查询串单次编码', rawParam(childCall.url, 'dir'), encodeURIComponent(folderPath));
        ok('子请求：不含双重编码 %25', !rawParam(childCall.url, 'dir').includes('%2525'), rawParam(childCall.url, 'dir'));
    }
    const grandCall = calls.find((c) => c.q.get('root') === '0' && c.q.get('dir') === subPath);
    ok('孙请求：含中文/空格/特殊字符的 dir 单次编码', !!grandCall && rawParam(grandCall.url, 'dir') === encodeURIComponent(subPath), grandCall && rawParam(grandCall.url, 'dir'));
    ok('日志不含页面 token 与目录路径', !box.__logs.join('\n').includes('very-secret-token') && !box.__logs.join('\n').includes(folderPath) && !box.__logs.join('\n').includes(folderName), box.__logs.join('\n').slice(0, 300));
    ok('成功后关闭面板并清理超时定时器', dom.dialog.parentNode === null && box.__longTimers.size === 0, String(box.__longTimers.size));
}

console.log('\n[15] shorturl 出处：资源记录优先、无记录只认 23 位格式、不盲目切首位');
{
    // 15.1a 无资源记录，23 位段：先走旧链，旧 wxlist 可用就绝不切首位/切页面接口
    {
        const { T, box, dom } = loadPage({ pathname: '/s/' + SEG_A, hash: '#list/path=%2F', resources: [] });
        box.__gmHandler = (opts) => {
            const p = new URLSearchParams(opts.data || '');
            if (/\/share\/wxlist/.test(opts.url) && p.get('shorturl') === SEG_A && p.get('root') === '1') {
                return { errno: 0, data: { list: [{ isdir: 0, server_filename: 'natural-legacy.txt', size: 3, path: '/natural-legacy.txt' }] } };
            }
            return { errno: 2 };
        };
        box.__fetchHandler = makeProtocolHandler({
            shorturl: BODY_A,
            root: [{ isdir: 0, server_filename: 'should-not-use.txt', size: 1, path: '/should-not-use.txt' }]
        });
        await T.exportText(Infinity, dom.dialog, OPTS);
        ok('无资源记录 23 位段：旧 wxlist 可用时保持旧链成功', box.__downloadCount === 1 && box.__blob.includes('natural-legacy.txt'), box.__blob);
        ok('无资源记录 23 位段：旧链成功时不发同源 fetch', box.__fetchCalls.length === 0, JSON.stringify(box.__fetchCalls.map((c) => c.url)));
        ok('无资源记录 23 位段：wxlist 原样发完整 23 位段（预扫描+建树各 1 次）',
            box.__gmCalls.length === 2 && box.__gmCalls.every((c) => new URLSearchParams(c.data || '').get('shorturl') === SEG_A),
            JSON.stringify(box.__gmCalls.map((c) => c.data)));
    }

    // 15.1b 无资源记录，23 位段（首位非 1）：旧 wxlist 根 errno=2 后做一次受限兼容 → 页面接口去首位 22 位
    {
        const { T, box, dom } = loadPage({ pathname: '/s/' + SEG_A, hash: '#list/path=%2F', resources: [] });
        box.__gmHandler = () => ({ errno: 2 });
        box.__fetchHandler = makeProtocolHandler({
            shorturl: BODY_A,
            root: [{ isdir: 0, server_filename: 'solo.txt', size: 3, path: '/solo.txt' }]
        });
        await T.exportText(Infinity, dom.dialog, OPTS);
        ok('无资源记录 23 位段 + wxlist errno=2：受限兼容走页面接口成功', box.__downloadCount === 1 && box.__blob.includes('📝 solo.txt (3.00 B)'), box.__blob);
        ok('无资源记录 23 位段 + wxlist errno=2：shorturl=去首位 22 位',
            box.__fetchCalls.length > 0 && new URL(box.__fetchCalls[0].url).searchParams.get('shorturl') === BODY_A,
            box.__fetchCalls[0] && box.__fetchCalls[0].url);
        ok('无资源记录 23 位段 + wxlist errno=2：旧链只探测一次，不循环',
            box.__gmCalls.length === 1,
            JSON.stringify(box.__gmCalls.map((c) => c.url)));
    }

    // 15.2 旧短链（非 23 位）无资源记录 → 保持 wxlist 原语义（完整段，不切首位）
    {
        const { T, box, dom } = loadPage({ pathname: '/s/' + LEGACY_SEG, resources: [] });
        box.__gmHandler = (opts) => {
            if (/\/share\/wxlist/.test(opts.url)) {
                const p = new URLSearchParams(opts.data || '');
                if (p.get('root') === '1') {
                    return { errno: 0, data: { uk: '1', shareid: '2', list: [{ isdir: 0, server_filename: 'legacy.txt', size: 5, path: '/legacy.txt' }] } };
                }
            }
            return { errno: 2 };
        };
        await T.exportText(Infinity, dom.dialog, OPTS);
        ok('旧短链：仍走 wxlist 并成功', box.__downloadCount === 1 && box.__blob.includes('📝 legacy.txt (5.00 B)'), box.__blob);
        ok('旧短链：未调用同源 fetch /share/list', box.__fetchCalls.length === 0, JSON.stringify(box.__fetchCalls.map((c) => c.url)));
        const gm = box.__gmCalls.find((c) => /\/share\/wxlist/.test(c.url));
        ok('旧短链：wxlist shorturl 保持完整段不切首位',
            !!gm && new URLSearchParams(gm.data || '').get('shorturl') === LEGACY_SEG,
            gm && gm.data);
    }

    // 15.3 非 23 位短段（22 位）无证据 → 不切首位，保持 wxlist
    {
        const seg22 = '1' + BODY_A.slice(0, 21);
        const { T, box, dom } = loadPage({ pathname: '/s/' + seg22, resources: [] });
        box.__gmHandler = (opts) => {
            const p = new URLSearchParams(opts.data || '');
            if (/\/share\/wxlist/.test(opts.url) && p.get('shorturl') === seg22 && p.get('root') === '1') {
                return { errno: 0, data: { list: [{ isdir: 0, server_filename: 'k22.txt', size: 1, path: '/k22.txt' }] } };
            }
            return { errno: 2 };
        };
        await T.exportText(Infinity, dom.dialog, OPTS);
        ok('22 位短段（无证据）：不切首位，走 wxlist 原样发送',
            box.__downloadCount === 1 && box.__gmCalls.some((c) => new URLSearchParams(c.data || '').get('shorturl') === seg22) && box.__fetchCalls.length === 0,
            JSON.stringify({ gm: box.__gmCalls.map((c) => c.data), fetch: box.__fetchCalls.length }));
    }

    // 15.4 只有别的分享的资源记录（当前段 22 位）→ 必须忽略，不跨分享借用
    {
        const seg22 = 'k' + BODY_A.slice(0, 21);
        const { T, box, dom } = loadPage({
            pathname: '/s/' + seg22,
            resources: [resourceEntry(BODY_B)]
        });
        box.__gmHandler = (opts) => {
            const p = new URLSearchParams(opts.data || '');
            if (/\/share\/wxlist/.test(opts.url) && p.get('shorturl') === seg22) {
                return { errno: 0, data: { list: [{ isdir: 0, server_filename: 'stale.txt', size: 2, path: '/stale.txt' }] } };
            }
            return { errno: 2 };
        };
        await T.exportText(Infinity, dom.dialog, OPTS);
        ok('跨分享资源记录：不采用别的分享 shorturl，回退 wxlist 原语义',
            box.__fetchCalls.length === 0 && box.__downloadCount === 1 && box.__blob.includes('stale.txt'),
            JSON.stringify({ fetch: box.__fetchCalls.map((c) => c.url), blob: box.__blob }));
    }

    // 15.5 资源记录证明的非 23 位格式（24 位段，记录里 shorturl=去首位 23 位）→ 有证据才用
    {
        const { T, box, dom } = loadPage({
            pathname: '/s/' + LONG_SEG,
            resources: [resourceEntry(LONG_BODY)]
        });
        box.__fetchHandler = makeProtocolHandler({
            shorturl: LONG_BODY,
            root: [{ isdir: 0, server_filename: 'long.txt', size: 4, path: '/long.txt' }]
        });
        await T.exportText(Infinity, dom.dialog, OPTS);
        ok('资源记录非 23 位格式：核实同一分享后采用记录里的 shorturl',
            box.__downloadCount === 1 && box.__blob.includes('long.txt') &&
            box.__fetchCalls.length > 0 && new URL(box.__fetchCalls[0].url).searchParams.get('shorturl') === LONG_BODY &&
            box.__gmCalls.length === 0,
            JSON.stringify({ fetch: box.__fetchCalls.map((c) => c.url), gm: box.__gmCalls.length }));
    }

    // 15.6 同样的 24 位段但没有资源记录 → 无已证实格式，不切首位，保持 wxlist
    {
        const { T, box, dom } = loadPage({ pathname: '/s/' + LONG_SEG, resources: [] });
        box.__gmHandler = (opts) => {
            const p = new URLSearchParams(opts.data || '');
            if (/\/share\/wxlist/.test(opts.url) && p.get('shorturl') === LONG_SEG) {
                return { errno: 0, data: { list: [{ isdir: 0, server_filename: 'long-legacy.txt', size: 1, path: '/long-legacy.txt' }] } };
            }
            return { errno: 2 };
        };
        await T.exportText(Infinity, dom.dialog, OPTS);
        ok('无资源记录非 23 位段：不切首位，wxlist 原样发送',
            box.__fetchCalls.length === 0 && box.__downloadCount === 1 &&
            box.__gmCalls.some((c) => new URLSearchParams(c.data || '').get('shorturl') === LONG_SEG),
            JSON.stringify({ fetch: box.__fetchCalls.map((c) => c.url), gm: box.__gmCalls.map((c) => c.data) }));
    }

    // 15.7 带 responseStatus 非 200 的资源记录不采信（只认成功请求证据）
    {
        const seg22 = 'k' + BODY_A.slice(0, 21);
        const { T, box, dom } = loadPage({
            pathname: '/s/' + seg22,
            resources: [resourceEntry(BODY_A, '', 500)]
        });
        box.__gmHandler = (opts) => {
            const p = new URLSearchParams(opts.data || '');
            if (/\/share\/wxlist/.test(opts.url) && p.get('shorturl') === seg22) {
                return { errno: 0, data: { list: [{ isdir: 0, server_filename: 'status.txt', size: 2, path: '/status.txt' }] } };
            }
            return { errno: 2 };
        };
        await T.exportText(Infinity, dom.dialog, OPTS);
        ok('失败（非 200）资源记录不采信，回退 wxlist',
            box.__fetchCalls.length === 0 && box.__downloadCount === 1 && box.__blob.includes('status.txt'),
            JSON.stringify({ fetch: box.__fetchCalls.length, blob: box.__blob }));
    }

    // 15.8 旧式 1+22 共 23 位短链：只有旧 wxlist 能用，无资源记录时不得强行切首位走页面接口
    {
        const oldSeg = '1' + BODY_A;
        ok('旧式 1+22 段长 23', oldSeg.length === 23 && oldSeg[0] === '1');
        const { T, box, dom } = loadPage({ pathname: '/s/' + oldSeg, resources: [] });
        box.__gmHandler = (opts) => {
            const p = new URLSearchParams(opts.data || '');
            if (/\/share\/wxlist/.test(opts.url) && p.get('shorturl') === oldSeg && p.get('root') === '1') {
                return { errno: 0, data: { list: [{ isdir: 0, server_filename: 'old23.txt', size: 4, path: '/old23.txt' }] } };
            }
            return { errno: 2 };
        };
        box.__fetchHandler = makeProtocolHandler({
            shorturl: BODY_A,
            root: [{ isdir: 0, server_filename: 'wrong-page.txt', size: 1, path: '/wrong-page.txt' }]
        });
        await T.exportText(Infinity, dom.dialog, OPTS);
        ok('同长旧短链（仅旧接口可用）：保持旧 wxlist 成功',
            box.__downloadCount === 1 && box.__blob.includes('old23.txt') && box.__gmCalls.length === 2 &&
            box.__gmCalls.every((c) => new URLSearchParams(c.data || '').get('shorturl') === oldSeg),
            JSON.stringify({ blob: box.__blob, gm: box.__gmCalls.map((c) => c.data) }));
        ok('同长旧短链（仅旧接口可用）：不主动发页面接口 fetch', box.__fetchCalls.length === 0, JSON.stringify(box.__fetchCalls.map((c) => c.url)));
    }

    // 15.9 旧式 1+22 共 23 位短链，页面资源记录给的是完整 23 位段 → 不算严格匹配，仍走旧链
    {
        const oldSeg = '1' + BODY_A;
        const { T, box, dom } = loadPage({ pathname: '/s/' + oldSeg, resources: [resourceEntry(oldSeg)] });
        box.__gmHandler = (opts) => {
            const p = new URLSearchParams(opts.data || '');
            if (/\/share\/wxlist/.test(opts.url) && p.get('shorturl') === oldSeg && p.get('root') === '1') {
                return { errno: 0, data: { list: [{ isdir: 0, server_filename: 'old23-res-full.txt', size: 4, path: '/old23-res-full.txt' }] } };
            }
            return { errno: 2 };
        };
        box.__fetchHandler = makeProtocolHandler({
            shorturl: BODY_A,
            root: [{ isdir: 0, server_filename: 'wrong-page.txt', size: 1, path: '/wrong-page.txt' }]
        });
        await T.exportText(Infinity, dom.dialog, OPTS);
        ok('旧短链资源记录给完整段：不误判为去首位新协议，保持旧链成功',
            box.__downloadCount === 1 && box.__blob.includes('old23-res-full.txt') && box.__fetchCalls.length === 0 &&
            box.__gmCalls.length === 2 && box.__gmCalls.every((c) => new URLSearchParams(c.data || '').get('shorturl') === oldSeg),
            JSON.stringify({ blob: box.__blob, fetch: box.__fetchCalls.map((c) => c.url), gm: box.__gmCalls.map((c) => c.data) }));
    }

    // 15.10 非 23 位段（24 位）旧链 errno=2：不属于已证实 23 位格式，不做兼容，也不切首位
    {
        const { T, box, dom } = loadPage({ pathname: '/s/' + LONG_SEG, resources: [] });
        box.__gmHandler = () => ({ errno: 2 });
        box.__fetchHandler = makeProtocolHandler({ shorturl: LONG_BODY, root: [] });
        await T.exportText(Infinity, dom.dialog, OPTS);
        ok('24 位段 + wxlist errno=2：不触发 23 位受限兼容，不切首位',
            box.__fetchCalls.length === 0 && box.__downloadCount === 0 && box.__gmCalls.length === 1,
            JSON.stringify({ fetch: box.__fetchCalls.map((c) => c.url), gm: box.__gmCalls.length, blob: box.__blob }));
    }

    // 15.11 过期/别的分享资源记录：旧链 errno=2 后受限兼容只用当前分享 23 位段的 shorturl，不拿无关资源兜底
    {
        const { T, box, dom } = loadPage({
            pathname: '/s/' + SEG_A,
            resources: [resourceEntry(BODY_B)]
        });
        box.__gmHandler = () => ({ errno: 2 });
        box.__fetchHandler = makeProtocolHandler({
            shorturl: BODY_A,
            root: [{ isdir: 0, server_filename: 'own-format.txt', size: 2, path: '/own-format.txt' }]
        });
        await T.exportText(Infinity, dom.dialog, OPTS);
        ok('无关分享资源不兜底：先旧链，再按当前分享 23 位格式兼容成功',
            box.__downloadCount === 1 && box.__blob.includes('own-format.txt') && box.__gmCalls.length === 1 &&
            box.__fetchCalls.length > 0 && box.__fetchCalls.every((c) => new URL(c.url).searchParams.get('shorturl') === BODY_A),
            JSON.stringify({ fetch: box.__fetchCalls.map((c) => c.url), gm: box.__gmCalls.length, blob: box.__blob }));
    }

    // 15.12 当前分享非 23 位且只有别的分享资源 + 旧链 errno=2：不兼容、不借别的分享 shorturl
    {
        const seg22 = 'k' + BODY_A.slice(0, 21);
        const { T, box, dom } = loadPage({
            pathname: '/s/' + seg22,
            resources: [resourceEntry(BODY_B)]
        });
        box.__gmHandler = () => ({ errno: 2 });
        box.__fetchHandler = makeProtocolHandler({ shorturl: BODY_B, root: [] });
        await T.exportText(Infinity, dom.dialog, OPTS);
        ok('22 位段 + 无关资源 + wxlist errno=2：不触发兼容、不借无关 shorturl',
            box.__fetchCalls.length === 0 && box.__downloadCount === 0 && box.__gmCalls.length === 1,
            JSON.stringify({ fetch: box.__fetchCalls.map((c) => c.url), blob: box.__blob }));
    }
}

console.log('\n[16] 分页：根目录分页、子目录分页、page/num 透传、中途出错不报成功');
{
    // 16.1 根目录分页（动态按服务端 num 翻页）
    {
        const { T, box } = loadPage({
            pathname: '/s/' + SEG_A,
            resources: [resourceEntry(BODY_A)]
        });
        const pages = [];
        let pageSize = 0;
        box.__fetchHandler = async (url) => {
            const q = new URL(url).searchParams;
            const page = Number(q.get('page'));
            const num = Number(q.get('num'));
            pages.push({ page, num, root: q.get('root'), shorturl: q.get('shorturl'), hasDir: q.has('dir') });
            if (q.get('root') === '1' && q.get('shorturl') === BODY_A) {
                if (page === 1) {
                    pageSize = num;
                    return jsonResponse({ errno: 0, list: Array.from({ length: num }, (_, i) => ({ isdir: 0, server_filename: `r${i}.txt`, size: 1, path: `/r${i}.txt` })) });
                }
                if (page === 2) {
                    return jsonResponse({ errno: 0, list: [{ isdir: 0, server_filename: 'r-last.txt', size: 1, path: '/r-last.txt' }] });
                }
            }
            return jsonResponse({ errno: 2 });
        };
        const r = await listOrError(T, null);
        ok('根分页：两页都成功且合并完整', !r.error && r.list && r.list.length === pageSize + 1 && r.list.some((x) => x.name === 'r-last.txt'),
            r.error ? String(r.error.message) : 'len=' + (r.list && r.list.length));
        eq('根分页：请求页序 [1,2]', pages.map((p) => p.page), [1, 2]);
        ok('根分页：两页都 root=1、不带 dir、shorturl 正确',
            pages.length === 2 && pages.every((p) => p.root === '1' && p.hasDir === false && p.shorturl === BODY_A && p.num === pageSize),
            JSON.stringify(pages));
    }

    // 16.2 子目录分页 + 导出全文
    {
        const folderPath = '/分页 目录';
        const pageSizeRef = { num: 0 };
        const { T, box, dom } = loadPage({
            pathname: '/s/' + SEG_A,
            resources: [resourceEntry(BODY_A)]
        });
        const childPages = [];
        box.__fetchHandler = async (url) => {
            const u = new URL(url);
            const q = u.searchParams;
            if (q.get('shorturl') !== BODY_A) return jsonResponse({ errno: 2 });
            if (q.get('root') === '1' && !q.has('dir')) {
                return jsonResponse({ errno: 0, list: [{ isdir: 1, server_filename: '分页 目录', size: 0, path: folderPath }] });
            }
            if (q.get('root') === '0' && q.get('dir') === folderPath) {
                const page = Number(q.get('page'));
                const num = Number(q.get('num'));
                childPages.push({ page, num, rawDir: rawParam(url, 'dir') });
                if (page === 1) {
                    pageSizeRef.num = num;
                    return jsonResponse({ errno: 0, list: Array.from({ length: num }, (_, i) => ({ isdir: 0, server_filename: `bulk-${i}.txt`, size: 1, path: `${folderPath}/bulk-${i}.txt` })) });
                }
                if (page === 2) {
                    return jsonResponse({ errno: 0, list: Array.from({ length: 5 }, (_, i) => ({ isdir: 0, server_filename: `tail-${i}.txt`, size: 1, path: `${folderPath}/tail-${i}.txt` })) });
                }
            }
            return jsonResponse({ errno: 2 });
        };
        await T.exportText(Infinity, dom.dialog, OPTS);
        ok('子目录分页：下载成功', box.__downloadCount === 1, String(box.__downloadCount));
        ok('子目录分页：两页合并（含首页末项与第二页项）',
            box.__blob.includes(`bulk-${pageSizeRef.num - 1}.txt`) && box.__blob.includes('tail-4.txt'),
            box.__blob.slice(0, 200));
        ok('子目录分页：统计文件数 = 两页之和',
            box.__blob.split('\n').pop() === `统计: 1 个文件夹, ${pageSizeRef.num + 5} 个文件, 总大小 ${pageSizeRef.num + 5}.00 B`,
            box.__blob.split('\n').pop());
        eq('子目录分页：预扫描与建树各翻两页', childPages.map((p) => p.page), [1, 2, 1, 2]);
        ok('子目录分页：每页都 root=0、dir 单次编码、num 一致',
            childPages.length === 4 && childPages.every((p) => p.num === pageSizeRef.num && p.rawDir === encodeURIComponent(folderPath)),
            JSON.stringify(childPages));
    }

    // 16.3 满页后以空页终止（5/5/5/0 同口径）：不依赖 cur_total
    {
        const { T, box } = loadPage({
            pathname: '/s/' + SEG_A,
            resources: [resourceEntry(BODY_A)]
        });
        const pages = [];
        let numSeen = 0;
        box.__fetchHandler = async (url) => {
            const q = new URL(url).searchParams;
            const page = Number(q.get('page'));
            const num = Number(q.get('num'));
            if (q.get('root') !== '1' || q.get('shorturl') !== BODY_A) return jsonResponse({ errno: 2 });
            pages.push(page);
            numSeen = num;
            if (page <= 2) {
                return jsonResponse({
                    errno: 0,
                    cur_total: num,
                    list: Array.from({ length: num }, (_, i) => ({ isdir: 0, server_filename: `e${page}-${i}.txt`, size: 1, path: `/e${page}-${i}.txt` }))
                });
            }
            return jsonResponse({ errno: 0, cur_total: 0, list: [] });
        };
        const r = await listOrError(T, null);
        ok('满页后空页终止：合并两满页且不把 cur_total 当总量',
            !r.error && r.list && r.list.length === numSeen * 2 && r.list.some((x) => x.name === `e2-${numSeen - 1}.txt`),
            r.error ? String(r.error.message) : 'len=' + (r.list && r.list.length));
        eq('满页后空页终止：请求页序 [1,2,3]', pages, [1, 2, 3]);
    }

    // 16.4 最大单目录恰好 100 项（1 满页 + 1 空页）：空页正常终止，不得误判重复
    {
        const { T, box } = loadPage({
            pathname: '/s/' + SEG_A,
            resources: [resourceEntry(BODY_A)]
        });
        const pages = [];
        let numSeen = 0;
        box.__fetchHandler = async (url) => {
            const q = new URL(url).searchParams;
            const page = Number(q.get('page'));
            const num = Number(q.get('num'));
            if (q.get('root') !== '1' || q.get('shorturl') !== BODY_A) return jsonResponse({ errno: 2 });
            pages.push({ page, num });
            numSeen = num;
            if (page === 1) {
                return jsonResponse({
                    errno: 0,
                    cur_total: num,
                    list: Array.from({ length: num }, (_, i) => ({ isdir: 0, server_filename: `exact-${i}.txt`, size: 1, path: `/exact-${i}.txt` }))
                });
            }
            return jsonResponse({ errno: 0, cur_total: 0, list: [] });
        };
        const r = await listOrError(T, null);
        ok('恰好一满页后空页：正常终止，不把空页误判为重复',
            !r.error && r.list && r.list.length === numSeen && r.list[numSeen - 1].name === `exact-${numSeen - 1}.txt`,
            r.error ? String(r.error.message) : 'len=' + (r.list && r.list.length));
        eq('恰好一满页后空页：请求页序 [1,2] 且 num 一致', pages, [{ page: 1, num: numSeen }, { page: 2, num: numSeen }]);
        ok('恰好一满页后空页：测试按实测满页阈值（100）构造', numSeen === 100, String(numSeen));
    }

    // 16.5 持续回同一满页：第 2 页即检测重复并报错（不设任意分页上限）
    {
        const { T, box } = loadPage({
            pathname: '/s/' + SEG_A,
            resources: [resourceEntry(BODY_A)]
        });
        let calls = 0;
        box.__fetchHandler = async (url) => {
            const q = new URL(url).searchParams;
            if (q.get('root') !== '1' || q.get('shorturl') !== BODY_A) return jsonResponse({ errno: 2 });
            calls++;
            if (calls > 6) throw new Error('too many pages');
            const num = Number(q.get('num'));
            return jsonResponse({
                errno: 0,
                cur_total: num,
                list: Array.from({ length: num }, (_, i) => ({ isdir: 0, server_filename: `same-${i}.txt`, size: 1, path: `/same-${i}.txt` }))
            });
        };
        const r = await listOrError(T, null);
        ok('持续同一满页：检测并抛重复页错误（不截断为成功）',
            !!r.error && /重复/.test(String(r.error.message)) && /第 2 页/.test(String(r.error.message)),
            String(r.error && r.error.message));
        eq('持续同一满页：第 2 页即停止，不循环', calls, 2);
    }

    // 16.6 满页循环（A/B/A）：按已见满页签名检测重复，不依赖连续相同
    {
        const { T, box } = loadPage({
            pathname: '/s/' + SEG_A,
            resources: [resourceEntry(BODY_A)]
        });
        let calls = 0;
        box.__fetchHandler = async (url) => {
            const q = new URL(url).searchParams;
            if (q.get('root') !== '1' || q.get('shorturl') !== BODY_A) return jsonResponse({ errno: 2 });
            calls++;
            if (calls > 5) throw new Error('too many pages');
            const num = Number(q.get('num'));
            const tag = calls === 2 ? 'B' : 'A';
            return jsonResponse({
                errno: 0,
                cur_total: num,
                list: Array.from({ length: num }, (_, i) => ({ isdir: 0, server_filename: `${tag}-${i}.txt`, size: 1, path: `/${tag}-${i}.txt` }))
            });
        };
        const r = await listOrError(T, null);
        ok('满页 A/B/A 循环：第 3 页检测重复并报错',
            !!r.error && /重复/.test(String(r.error.message)) && /第 3 页/.test(String(r.error.message)),
            String(r.error && r.error.message));
        eq('满页 A/B/A 循环：第 3 页即停止', calls, 3);
    }
}

console.log('\n[17] 跨分享隔离：切换分享后不串用 shorturl / 模式 / 缓存');
{
    function shareHandler() {
        const calls = [];
        const handler = async (url) => {
            const q = new URL(url).searchParams;
            calls.push({ shorturl: q.get('shorturl'), root: q.get('root'), hasDir: q.has('dir') });
            if (q.get('root') !== '1' || q.has('dir')) return jsonResponse({ errno: 2 });
            if (q.get('shorturl') === BODY_A) return jsonResponse({ errno: 0, list: [{ isdir: 0, server_filename: 'from-A.txt', size: 1, path: '/from-A.txt' }] });
            if (q.get('shorturl') === BODY_B) return jsonResponse({ errno: 0, list: [{ isdir: 0, server_filename: 'from-B.txt', size: 1, path: '/from-B.txt' }] });
            return jsonResponse({ errno: 2 });
        };
        handler.calls = calls;
        return handler;
    }

    const { T, box } = loadPage({
        pathname: '/s/' + SEG_A,
        resources: [resourceEntry(BODY_A)]
    });
    const handler = shareHandler();
    box.__fetchHandler = handler;
    const rA = await listOrError(T, null);
    ok('分享 A：用 A 的 shorturl 成功', !rA.error && rA.list && rA.list[0] && rA.list[0].name === 'from-A.txt', rA.error && String(rA.error.message));

    // 切到分享 B：资源记录仍只有 A 的旧记录 → 不能用 A，按 B 的 23 位格式去首位
    setPage(box, { pathname: '/s/' + SEG_B, resources: [resourceEntry(BODY_A)] });
    const rB = await listOrError(T, null);
    ok('分享 B（资源记录仅剩 A 旧记录）：不串用 A，按 B 格式成功',
        !rB.error && rB.list && rB.list[0] && rB.list[0].name === 'from-B.txt',
        rB.error ? String(rB.error.message) : JSON.stringify(rB.list));
    ok('分享 B：最后一次 fetch 的 shorturl 是 B 的 22 位',
        handler.calls.length >= 2 && handler.calls[handler.calls.length - 1].shorturl === BODY_B,
        JSON.stringify(handler.calls));

    // 切到旧式短链：必须从 pagelist 切回 wxlist，不沿用 B 的 shorturl，也不发 fetch
    const fetchCountBefore = box.__fetchCalls.length;
    setPage(box, { pathname: '/s/' + LEGACY_SEG });
    box.__gmHandler = (opts) => {
        const p = new URLSearchParams(opts.data || '');
        if (/\/share\/wxlist/.test(opts.url) && p.get('shorturl') === LEGACY_SEG && p.get('root') === '1') {
            return { errno: 0, data: { list: [{ isdir: 0, server_filename: 'legacy-switch.txt', size: 1, path: '/legacy-switch.txt' }] } };
        }
        return { errno: 2 };
    };
    const rL = await listOrError(T, null);
    ok('切到旧短链：模式切回 wxlist 且成功', !rL.error && rL.list && rL.list[0] && rL.list[0].name === 'legacy-switch.txt', rL.error && String(rL.error.message));
    eq('切到旧短链：不发出新的 /share/list fetch', box.__fetchCalls.length, fetchCountBefore);

    // 再切回分享 A（资源记录恢复为 A）：重新核实，不残留 wxlist 模式
    setPage(box, { pathname: '/s/' + SEG_A, resources: [resourceEntry(BODY_A)] });
    const rA2 = await listOrError(T, null);
    ok('切回分享 A：重新走同源 /share/list 成功', !rA2.error && rA2.list && rA2.list[0] && rA2.list[0].name === 'from-A.txt', rA2.error && String(rA2.error.message));
    ok('切回分享 A：fetch 带 A 的 shorturl', handler.calls.length > 0 && handler.calls[handler.calls.length - 1].shorturl === BODY_A);
}

console.log('\n[18] 失败与响应校验：不导出残缺结果、面板可重试、真实列表校验');
{
    // 18.1 根目录非“明确不支持”错误（errno=-1）→ 不回退旧协议，面板保留错误可重试，重试成功
    {
        const { T, box, dom } = loadPage({ pathname: '/s/' + SEG_A, resources: [resourceEntry(BODY_A)] });
        let mode = 'errno';
        box.__fetchHandler = async (url) => {
            const q = new URL(url).searchParams;
            if (q.get('shorturl') !== BODY_A) return jsonResponse({ errno: 2 });
            if (mode === 'errno') return jsonResponse({ errno: -1, show_msg: '分享链接错误' });
            return jsonResponse({ errno: 0, list: [{ isdir: 0, server_filename: 'ok.txt', size: 9, path: '/ok.txt' }] });
        };
        await T.exportText(Infinity, dom.dialog, OPTS);
        const tip = dom.find(dom.body, 'exportProgressTip');
        ok('根 errno=-1：不下载且面板保留', box.__downloadCount === 0 && dom.dialog.parentNode === dom.body, String(box.__downloadCount));
        ok('根 errno=-1：提示含 errno 与 show_msg', !!tip && /errno=-1/.test(tip.innerText) && /分享链接错误/.test(tip.innerText), tip && tip.innerText);
        ok('根 errno=-1：按钮恢复可重试', dom.confirmBtn.disabled === false && dom.confirmBtn.innerText === '导出');
        ok('根 errno=-1（非明确不支持）：不回退 GM wxlist', box.__gmCalls.length === 0);
        mode = 'ok';
        box.__blob = '';
        await T.exportText(Infinity, dom.dialog, OPTS);
        ok('根 errno=-1 后重试成功并关闭面板',
            box.__downloadCount === 1 && box.__blob.includes('📝 ok.txt (9.00 B)') && dom.dialog.parentNode === null,
            box.__blob);
    }

    // 18.1b 页面资源匹配但根请求明确不支持（errno=2）→ 回退旧协议一次成功（GM wxlist）
    {
        const { T, box, dom } = loadPage({ pathname: '/s/' + SEG_A, resources: [resourceEntry(BODY_A)] });
        box.__fetchHandler = async () => jsonResponse({ errno: 2, show_msg: '参数错误' });
        box.__gmHandler = (opts) => {
            const p = new URLSearchParams(opts.data || '');
            if (/\/share\/wxlist/.test(opts.url) && p.get('shorturl') === SEG_A && p.get('root') === '1') {
                return { errno: 0, data: { uk: '11', shareid: '22', list: [{ isdir: 0, server_filename: 'fallback-2.txt', size: 6, path: '/fallback-2.txt' }] } };
            }
            return { errno: 2 };
        };
        await T.exportText(Infinity, dom.dialog, OPTS);
        ok('资源匹配页根 errno=2：回退旧协议一次成功且不导出残缺',
            box.__downloadCount === 1 && box.__blob.includes('fallback-2.txt') && dom.dialog.parentNode === null,
            JSON.stringify({ blob: box.__blob, fetch: box.__fetchCalls.length, gm: box.__gmCalls.length }));
        ok('资源匹配页根 errno=2：页面接口只试 1 次，旧链成功（预扫描+建树各 1 次）',
            box.__fetchCalls.length === 1 && box.__gmCalls.length === 2,
            JSON.stringify({ fetch: box.__fetchCalls.length, gm: box.__gmCalls.length }));
    }

    // 18.1c 页面资源匹配 + 根 errno=140（shorturl 被拒）→ 同样只回退一次
    {
        const { T, box, dom } = loadPage({ pathname: '/s/' + SEG_A, resources: [resourceEntry(BODY_A)] });
        box.__fetchHandler = async () => jsonResponse({ errno: 140 });
        box.__gmHandler = (opts) => {
            const p = new URLSearchParams(opts.data || '');
            if (/\/share\/wxlist/.test(opts.url) && p.get('shorturl') === SEG_A && p.get('root') === '1') {
                return { errno: 0, data: { list: [{ isdir: 0, server_filename: 'fallback-140.txt', size: 6, path: '/fallback-140.txt' }] } };
            }
            return { errno: 2 };
        };
        await T.exportText(Infinity, dom.dialog, OPTS);
        ok('资源匹配页根 errno=140：回退旧协议一次成功',
            box.__downloadCount === 1 && box.__blob.includes('fallback-140.txt') &&
            box.__fetchCalls.length === 1 && box.__gmCalls.length === 2,
            JSON.stringify({ blob: box.__blob, fetch: box.__fetchCalls.length, gm: box.__gmCalls.length }));
    }

    // 18.1d 页面根明确不支持且旧协议也 errno=2 → 只往返一次即报错，不循环
    {
        const { T, box, dom } = loadPage({ pathname: '/s/' + SEG_A, resources: [resourceEntry(BODY_A)] });
        box.__fetchHandler = async () => jsonResponse({ errno: 2 });
        box.__gmHandler = () => ({ errno: 2 });
        await T.exportText(Infinity, dom.dialog, OPTS);
        const tip = dom.find(dom.body, 'exportProgressTip');
        ok('页面→旧协议均 errno=2：报错不循环、不下载、面板保留',
            box.__downloadCount === 0 && dom.dialog.parentNode === dom.body && !!tip && /errno=2/.test(tip.innerText) &&
            box.__fetchCalls.length === 1 && box.__gmCalls.length === 1,
            JSON.stringify({ fetch: box.__fetchCalls.length, gm: box.__gmCalls.length, tip: tip && tip.innerText }));
    }

    // 18.2 响应校验：errno=0 但缺 list / list 非数组 → 必须报错，不能当空目录；真空目录才保留空提示
    {
        const { T, box } = loadPage({ pathname: '/s/' + SEG_A, resources: [resourceEntry(BODY_A)] });
        let mode = 'missing';
        box.__fetchHandler = async (url) => {
            const q = new URL(url).searchParams;
            if (q.get('shorturl') !== BODY_A) return jsonResponse({ errno: 2 });
            if (mode === 'missing') return jsonResponse({ errno: 0 });
            if (mode === 'notarray') return jsonResponse({ errno: 0, list: { bad: true } });
            return jsonResponse({ errno: 0, list: [] });
        };
        const r1 = await listOrError(T, null);
        ok('缺 list 必须抛错', !!r1.error && /列表/.test(String(r1.error.message)), String(r1.error && r1.error.message));
        mode = 'notarray';
        const r2 = await listOrError(T, null);
        ok('list 非数组必须抛错', !!r2.error && /列表/.test(String(r2.error.message)), String(r2.error && r2.error.message));

        // 真空目录：errno=0, list=[] → 合法空结果，面板提示未获取到文件
        const { T: T3, box: b3, dom: d3 } = loadPage({ pathname: '/s/' + SEG_A, resources: [resourceEntry(BODY_A)] });
        b3.__fetchHandler = makeProtocolHandler({ shorturl: BODY_A, root: [] });
        await T3.exportText(Infinity, d3.dialog, OPTS);
        const tip3 = d3.find(d3.body, 'exportProgressTip');
        ok('真实空目录：不下载、面板保留空提示',
            b3.__downloadCount === 0 && d3.dialog.parentNode === d3.body && !!tip3 && /未获取到任何文件/.test(tip3.innerText),
            tip3 && tip3.innerText);
    }

    // 18.3 子目录分页第 2 页 errno=-1 → 不得以首页部分结果报成功；修复后重试成功
    {
        const folderPath = '/分页 目录';
        const { T, box, dom } = loadPage({ pathname: '/s/' + SEG_A, resources: [resourceEntry(BODY_A)] });
        let mode = 'midfail';
        let numSeen = 0;
        box.__fetchHandler = async (url) => {
            const q = new URL(url).searchParams;
            if (q.get('shorturl') !== BODY_A) return jsonResponse({ errno: 2 });
            if (q.get('root') === '1' && !q.has('dir')) {
                return jsonResponse({ errno: 0, list: [{ isdir: 1, server_filename: '分页 目录', size: 0, path: folderPath }] });
            }
            if (q.get('root') === '0' && q.get('dir') === folderPath) {
                const page = Number(q.get('page'));
                const num = Number(q.get('num'));
                numSeen = num;
                if (page === 1) {
                    return jsonResponse({ errno: 0, list: Array.from({ length: num }, (_, i) => ({ isdir: 0, server_filename: `part-${i}.txt`, size: 1, path: `${folderPath}/part-${i}.txt` })) });
                }
                if (mode === 'midfail') return jsonResponse({ errno: -1, show_msg: '服务繁忙' });
                return jsonResponse({ errno: 0, list: [{ isdir: 0, server_filename: 'after-retry.txt', size: 1, path: `${folderPath}/after-retry.txt` }] });
            }
            return jsonResponse({ errno: 2 });
        };
        await T.exportText(Infinity, dom.dialog, OPTS);
        const tip = dom.find(dom.body, 'exportProgressTip');
        ok('分页中途失败：不下载部分结果、面板保留错误',
            box.__downloadCount === 0 && dom.dialog.parentNode === dom.body && !!tip &&
            /errno=-1/.test(tip.innerText) && /第 2 页/.test(tip.innerText) && /不完整/.test(tip.innerText),
            tip && tip.innerText);
        ok('分页中途失败：不当作根不支持、不触发旧协议回退', box.__gmCalls.length === 0, JSON.stringify(box.__gmCalls.map((c) => c.url)));
        mode = 'fixed';
        box.__blob = '';
        await T.exportText(Infinity, dom.dialog, OPTS);
        ok('分页中途失败后重试：完整下载（首页 + 第二页）',
            box.__downloadCount === 1 && box.__blob.includes(`part-${numSeen - 1}.txt`) && box.__blob.includes('after-retry.txt') &&
            box.__blob.split('\n').pop() === `统计: 1 个文件夹, ${numSeen + 1} 个文件, 总大小 ${numSeen + 1}.00 B`,
            box.__blob.split('\n').pop());
    }

    // 18.4 目录中途（子目录首屏）失败 → 不导出残缺结果，修复后重试成功
    {
        const folderPath = '/子目录';
        const { T, box, dom } = loadPage({ pathname: '/s/' + SEG_A, resources: [resourceEntry(BODY_A)] });
        let mode = 'childfail';
        box.__fetchHandler = async (url) => {
            const q = new URL(url).searchParams;
            if (q.get('shorturl') !== BODY_A) return jsonResponse({ errno: 2 });
            if (q.get('root') === '1' && !q.has('dir')) {
                return jsonResponse({ errno: 0, list: [{ isdir: 1, server_filename: '子目录', size: 0, path: folderPath }] });
            }
            if (q.get('root') === '0' && q.get('dir') === folderPath) {
                if (mode === 'childfail') return jsonResponse({ errno: 2, show_msg: '目录不存在' });
                return jsonResponse({ errno: 0, list: [{ isdir: 0, server_filename: 'child-ok.txt', size: 1, path: `${folderPath}/child-ok.txt` }] });
            }
            return jsonResponse({ errno: 2 });
        };
        await T.exportText(Infinity, dom.dialog, OPTS);
        const tip = dom.find(dom.body, 'exportProgressTip');
        ok('子目录失败：不导出残缺根结果、面板可重试',
            box.__downloadCount === 0 && dom.dialog.parentNode === dom.body && !!tip && /errno=2/.test(tip.innerText),
            tip && tip.innerText);
        ok('子目录失败：不当作根不支持、不触发旧协议回退', box.__gmCalls.length === 0, JSON.stringify(box.__gmCalls.map((c) => c.url)));
        mode = 'fixed';
        box.__blob = '';
        await T.exportText(Infinity, dom.dialog, OPTS);
        ok('子目录失败后重试成功', box.__downloadCount === 1 && box.__blob.includes('child-ok.txt'), box.__blob);
    }

    // 18.5 网络异常 / HTTP 500 / 非 JSON 响应 → 明确失败且可重试
    {
        const { T, box } = loadPage({ pathname: '/s/' + SEG_A, resources: [resourceEntry(BODY_A)] });
        let mode = 'network';
        box.__fetchHandler = async (url) => {
            if (mode === 'network') throw new Error('network down');
            if (mode === 'http500') return jsonResponse({ errno: 0, list: [] }, 500);
            return { status: 200, ok: true, json: async () => { throw new Error('bad json'); } };
        };
        const e1 = await listOrError(T, null);
        ok('fetch 网络异常：抛错并带原因', !!e1.error && /请求失败/.test(String(e1.error.message)) && /network down/.test(String(e1.error.message)), String(e1.error && e1.error.message));
        mode = 'http500';
        const e2 = await listOrError(T, null);
        ok('HTTP 500：抛错并带状态码', !!e2.error && /请求失败/.test(String(e2.error.message)) && /HTTP 500/.test(String(e2.error.message)), String(e2.error && e2.error.message));
        mode = 'badjson';
        const e3 = await listOrError(T, null);
        ok('非 JSON 响应：抛错', !!e3.error && /请求失败/.test(String(e3.error.message)) && /JSON/.test(String(e3.error.message)), String(e3.error && e3.error.message));
        ok('异常场景也全程不调用 GM', box.__gmCalls.length === 0);
        ok('新路径异常日志不含原始错误内容', !box.__logs.join('\n').includes('network down') && !box.__logs.join('\n').includes('bad json'), box.__logs.join('\n').slice(0, 300));
    }

    // 18.6 同源 fetch 连接/读取 JSON 挂起：30 秒超时、abort、清理定时器，面板可重试（假时钟，不真等待）
    {
        const { T, box, dom } = loadPage({ pathname: '/s/' + SEG_A, resources: [resourceEntry(BODY_A)] });
        let mode = 'hang';
        let aborted = false;
        box.__fetchHandler = async (url, init) => {
            const q = new URL(url).searchParams;
            if (q.get('shorturl') !== BODY_A) return jsonResponse({ errno: 2 });
            if (mode === 'hang') {
                if (init.signal) {
                    init.signal.addEventListener('abort', () => { aborted = true; });
                }
                return new Promise(() => { });
            }
            return jsonResponse({ errno: 0, list: [{ isdir: 0, server_filename: 'after-timeout.txt', size: 5, path: '/after-timeout.txt' }] });
        };
        const p = T.exportText(Infinity, dom.dialog, OPTS);
        const gotTimer = await waitFor(() => box.__longTimers.size > 0);
        const timer = gotTimer ? Array.from(box.__longTimers.values())[0] : null;
        ok('连接挂起：注册约 30 秒超时定时器', gotTimer && !!timer && timer.ms === 30000, timer ? String(timer.ms) : '未注册定时器（请求会永久挂起）');
        if (gotTimer) { triggerLongTimers(box); await p; }
        const tip = dom.find(dom.body, 'exportProgressTip');
        ok('连接挂起超时：不下载、面板保留可重试、提示超时',
            box.__downloadCount === 0 && dom.dialog.parentNode === dom.body && !!tip && /超时/.test(tip.innerText) &&
            dom.confirmBtn.disabled === false && dom.confirmBtn.innerText === '导出',
            tip && tip.innerText);
        ok('连接挂起超时：abort 信号被触发', aborted === true);
        eq('连接挂起超时：定时器已清理', box.__longTimers.size, 0);
        mode = 'ok';
        box.__blob = '';
        await T.exportText(Infinity, dom.dialog, OPTS);
        ok('超时后重试成功并关闭面板、无残留定时器',
            box.__downloadCount === 1 && box.__blob.includes('after-timeout.txt') && dom.dialog.parentNode === null && box.__longTimers.size === 0,
            JSON.stringify({ blob: box.__blob, timers: box.__longTimers.size }));
    }

    // 18.7 res.json() 挂起：同样受 30 秒超时约束，不等待真实时间
    {
        const { T, box, dom } = loadPage({ pathname: '/s/' + SEG_A, resources: [resourceEntry(BODY_A)] });
        box.__fetchHandler = async () => ({
            status: 200, ok: true,
            json: () => new Promise((resolve) => { /* 永不解析 */ })
        });
        const p = T.exportText(Infinity, dom.dialog, OPTS);
        const gotTimer = await waitFor(() => box.__longTimers.size > 0);
        ok('JSON 读取挂起：注册约 30 秒超时定时器', gotTimer && Array.from(box.__longTimers.values())[0].ms === 30000, String(gotTimer));
        if (gotTimer) { triggerLongTimers(box); await p; }
        const tip = dom.find(dom.body, 'exportProgressTip');
        ok('JSON 读取挂起超时：不下载、面板保留、提示超时',
            box.__downloadCount === 0 && dom.dialog.parentNode === dom.body && !!tip && /超时/.test(tip.innerText) &&
            dom.confirmBtn.disabled === false,
            tip && tip.innerText);
        eq('JSON 读取挂起超时：定时器已清理', box.__longTimers.size, 0);
    }
}

console.log('\n[19] 兼容：旧页面/旧分享/非百度平台保持原语义');
{
    // 19.1 yun.baidu.com/s/<23位>：不在 pan.baidu.com，不走同源新协议，保持 wxlist
    {
        const { T, box, dom } = loadPage({ hostname: 'yun.baidu.com', pathname: '/s/' + SEG_A, resources: [] });
        box.__gmHandler = (opts) => {
            const p = new URLSearchParams(opts.data || '');
            if (/\/share\/wxlist/.test(opts.url) && p.get('shorturl') === SEG_A && p.get('root') === '1') {
                return { errno: 0, data: { list: [{ isdir: 0, server_filename: 'yun.txt', size: 1, path: '/yun.txt' }] } };
            }
            return { errno: 2 };
        };
        await T.exportText(Infinity, dom.dialog, OPTS);
        ok('yun.baidu.com：保持 wxlist 原语义成功，不走 fetch',
            box.__downloadCount === 1 && box.__blob.includes('yun.txt') && box.__fetchCalls.length === 0,
            JSON.stringify({ fetch: box.__fetchCalls.map((c) => c.url), blob: box.__blob }));
    }

    // 19.2 pan.baidu.com/disk/home + yunData：保持旧 share/list（GM、uk/shareid/sign）语义
    {
        const { T, box, dom } = loadPage({ pathname: '/disk/home', resources: [] });
        box.unsafeWindow.yunData = { share_uk: '77', uk: '88', shareid: '99', bdstoken: 'tk', sign: 'sg', timestamp: 123 };
        let listQuery = null;
        box.__gmHandler = (opts) => {
            if (/\/share\/list/.test(opts.url)) {
                listQuery = new URL(opts.url).searchParams;
                return { errno: 0, list: [{ isdir: 0, server_filename: 'disk.txt', size: 6, path: '/disk.txt' }] };
            }
            return { errno: 2 };
        };
        await T.exportText(Infinity, dom.dialog, OPTS);
        ok('旧 /disk/home：保持 GM share/list 成功且不走 fetch',
            box.__downloadCount === 1 && box.__blob.includes('disk.txt') && box.__fetchCalls.length === 0,
            JSON.stringify({ fetch: box.__fetchCalls.length, blob: box.__blob }));
        ok('旧 /disk/home：share/list 参数仍是 uk/shareid/sign/timestamp',
            !!listQuery && listQuery.get('uk') === '77' && listQuery.get('shareid') === '99' &&
            listQuery.get('sign') === 'sg' && listQuery.get('timestamp') === '123',
            listQuery ? listQuery.toString() : 'no call');
    }

    // 19.3 非百度平台（夸克）不受影响
    {
        const { T, box } = loadPage({ hostname: 'pan.quark.cn', pathname: '/s/a13350742770', resources: [] });
        box.__fetchHandler = async (url) => {
            ok('夸克只请求自己的接口，不请求百度 /share/list', /drive-pc\.quark\.cn\/1\/clouddrive\/share\/sharepage\/detail/.test(url), url);
            return jsonResponse({ code: 0, data: { list: [{ file_name: 'q.txt', dir: false, fid: 'f1', size: 7 }] } });
        };
        const quark = T.PROVIDERS.find((p) => p.id === 'quark');
        const list = await quark.list(null);
        eq('夸克列表归一化保持', list, [{ isDir: false, name: 'q.txt', size: 7, handle: 'f1' }]);
    }
}

}

main().then(() => {
    console.log('\n' + (failures.length ? 'FAILED ' + failures.length + ' 项' : 'PASS') + ' —— ' + pass + ' 项通过');
    if (failures.length) { failures.forEach((f) => console.log('  - ' + f)); process.exit(1); }
}, (err) => {
    console.error('测试自身崩了：', err);
    process.exit(2);
});
