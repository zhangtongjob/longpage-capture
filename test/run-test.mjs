// e2e：headless Chrome 加载扩展 → CDP 驱动 service worker 执行截图 → 校验输出
import { spawn } from 'node:child_process';
import { writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const OUT = path.join(HERE, 'out');
mkdirSync(OUT, { recursive: true });

// 优先级：CHROME_PATH 环境变量 > Chrome for Testing 缓存（正式版 Chrome 137+ 禁用 --load-extension）
// 重新获取：npx @puppeteer/browsers install chrome@stable --path ~/.cache/lp-capture-e2e
const HOME = process.env.HOME || '';
const CHROME = [
  process.env.CHROME_PATH,
  path.join(HOME, '.cache/lp-capture-e2e/chrome-for-testing/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean).find((p) => existsSync(p));
if (!CHROME) { console.error('未找到 Chrome（可用 npx @puppeteer/browsers install chrome@stable 安装）'); process.exit(1); }

const PORT = 9300 + Math.floor(Math.random() * 400); // 随机端口，避免僵尸实例占用
const PROFILE = `/tmp/lp-capture-e2e-${PORT}`; // 每轮唯一，避免旧实例占用
const TESTPAGE = 'file://' + path.join(HERE, 'test-page.html');

const chrome = spawn(CHROME, [
  '--headless=new',
  '--no-first-run',
  '--no-default-browser-check',
  `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${PROFILE}`,
  `--load-extension=${ROOT}`,
  '--window-size=1280,800',
  TESTPAGE,
], { stdio: 'ignore', detached: true });
process.on('exit', () => { try { process.kill(-chrome.pid, 'SIGTERM'); } catch (e) {} });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function listTargets() {
  const r = await fetch(`http://127.0.0.1:${PORT}/json/list`);
  return r.json();
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const pending = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message));
        else res(msg.result);
      }
    });
    ws.addEventListener('open', () =>
      resolve({
        send: (method, params = {}) =>
          new Promise((res, rej) => {
            const mid = ++id;
            pending.set(mid, { res, rej });
            ws.send(JSON.stringify({ id: mid, method, params }));
          }),
      })
    );
    ws.addEventListener('error', reject);
  });
}

// 等待页面与扩展 SW 就绪；逐个探测含 captureForTest 的 service worker
let page = null;
let swCdp = null;
let swUrl = '';
for (let i = 0; i < 60; i++) {
  let list = [];
  try { list = await listTargets(); } catch (e) {}
  page = list.find((t) => t.type === 'page' && t.url.startsWith('file://'));
  if (page) {
    for (const cand of list.filter((t) => t.type === 'service_worker')) {
      try {
        const cdp = await connect(cand.webSocketDebuggerUrl);
        const r = await cdp.send('Runtime.evaluate', { expression: "typeof captureForTest === 'function'", returnByValue: true });
        console.log('probe', cand.url, '=>', JSON.stringify(r.result));
        if (r.result && r.result.value === true) { swCdp = cdp; swUrl = cand.url; break; }
      } catch (e) { console.log('probe', cand.url, '=> ERR', e.message); }
    }
  }
  if (page && swCdp) break;
  await sleep(500);
}
if (!page || !swCdp) {
  console.error('缺少目标：page=' + !!page + ' sw=' + !!swCdp);
  try { process.kill(-chrome.pid, 'SIGTERM'); } catch (e) {}
  process.exit(1);
}
const pageCdp = await connect(page.webSocketDebuggerUrl);

async function swEval(expression, awaitPromise = false) {
  const r = await swCdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise });
  if (r.exceptionDetails) {
    throw new Error('SW 异常: ' + JSON.stringify(r.exceptionDetails).slice(0, 600));
  }
  return r.result.value;
}
async function pageEval(expression) {
  const r = await pageCdp.send('Runtime.evaluate', { expression, returnByValue: true });
  if (r.exceptionDetails) {
    throw new Error('页面异常: ' + JSON.stringify(r.exceptionDetails).slice(0, 600));
  }
  return r.result.value;
}

const results = [];
function check(name, cond, info) {
  results.push({ name, ok: !!cond });
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + '  ' + info);
}

// CDP 回传大 dataUrl 不稳定，改为：SW 经 chrome.downloads 落盘（系统 Downloads 目录），测试侧轮询读文件
function loadDownloaded(filename) {
  const cands = [path.join(process.env.HOME || '', 'Downloads', filename), path.join(PROFILE, 'Download', filename)];
  for (let i = 0; i < 80; i++) {
    for (const c of cands) if (existsSync(c)) return readFileSync(c);
    const t0 = Date.now();
    while (Date.now() - t0 < 100) {}
  }
  throw new Error('download missing: ' + filename);
}
function savePngFrom(buf, name) {
  writeFileSync(path.join(OUT, name), buf);
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20), bytes: buf.length };
}

const tabId = await swEval(
  `(async () => { const ts = await chrome.tabs.query({}); const t = ts.find((t) => t.active) || ts[0]; return t ? t.id : null; })()`,
  true
);
if (tabId == null) { console.error('找不到测试页 tab'); process.exit(1); }

const OPTS_FULL = { expandH: true, hideFixed: true, scale: 1, format: 'png', autoDownload: true };
const LIGHT = `(r) => ({ w: r.width, h: r.height, bytes: r.bytes, fn: r.filename, selector: r.selector, region: r.region })`;
const capExpr = (mode, options) => `captureForTest(${JSON.stringify({ tabId, mode, options })}).then(${LIGHT})`;

// —— 测试 1：整页 + 展开横向滚动 ——
let t0 = Date.now();
const full = await swEval(capExpr('full', OPTS_FULL), true);
const fullInfo = savePngFrom(loadDownloaded(full.fn), 'out-full.png');
check('整页宽度含横向内容 (>3200)', fullInfo.w >= 3200, `${fullInfo.w}×${fullInfo.h}, ${(fullInfo.bytes / 1024).toFixed(0)}KB, ${Date.now() - t0}ms`);
check('整页高度覆盖长页 (>9500)', fullInfo.h >= 9500, `h=${fullInfo.h}`);
check('selector 为空（整页模式）', !full.selector, `selector="${full.selector}"`);

// —— 测试 2：元素选取（模拟页面点击 #target-block 角落） ——
t0 = Date.now();
const elPromise = swEval(capExpr('element', { ...OPTS_FULL }), true);
await sleep(1200); // 等拾取器挂载
const pos = await pageEval(`(() => {
  const el = document.querySelector('#target-block');
  el.scrollIntoView({ block: 'center' });
  const r = el.getBoundingClientRect();
  return { x: r.left + 30, y: r.top + 30 };
})()`);
await pageCdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pos.x, y: pos.y });
await sleep(100);
await pageCdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pos.x, y: pos.y, button: 'left', buttons: 1, clickCount: 1 });
await pageCdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pos.x, y: pos.y, button: 'left', buttons: 0, clickCount: 1 });
const elRes = await elPromise;
const elInfo = savePngFrom(loadDownloaded(elRes.fn), 'out-element.png');
check('元素选取命中 #target-block', /target-block/.test(elRes.selector || ''), `selector="${elRes.selector}" region=${JSON.stringify(elRes.region)}`);
check('元素尺寸约 800×600', Math.abs(elInfo.w - 800) <= 6 && Math.abs(elInfo.h - 600) <= 6, `${elInfo.w}×${elInfo.h}, ${Date.now() - t0}ms`);

// —— 测试 3：整页但不展开横向滚动（宽度应≈视口） ——
const noExp = await swEval(
  capExpr('full', { expandH: false, hideFixed: true, scale: 1, format: 'png', autoDownload: true }),
  true
);
const noExpInfo = savePngFrom(loadDownloaded(noExp.fn), 'out-noexpand.png');
check('关闭展开时宽度≈视口 (<=1320)', noExpInfo.w <= 1320, `w=${noExpInfo.w}, h=${noExpInfo.h}`);
check('关闭展开时仍为长页 (h>9500)', noExpInfo.h >= 9500, `h=${noExpInfo.h}`);

// —— 测试 4：纵向滚动容器展开（expandV 开关对比 + 元素截取） ——
const vOff = await swEval(
  capExpr('full', { expandH: true, expandV: false, hideFixed: true, scale: 1, format: 'png', autoDownload: true }),
  true
);
const vOn = await swEval(
  capExpr('full', { expandH: true, expandV: true, hideFixed: true, scale: 1, format: 'png', autoDownload: true }),
  true
);
savePngFrom(loadDownloaded(vOff.fn), 'out-noexpandv.png');
const vOnInfo = savePngFrom(loadDownloaded(vOn.fn), 'out-expandv.png');
check('纵向展开使长图增高 ≥2500', vOnInfo.h - vOff.h >= 2500, `off h=${vOff.h} on h=${vOnInfo.h}`);
// 元素截取 #vscroll：应得到其全部内部内容高度（≈3000）
const vElP = swEval(
  capExpr('element', { expandH: true, expandV: true, hideFixed: true, scale: 1, format: 'png', autoDownload: true }),
  true
);
await sleep(1000);
const vPos = await pageEval(`(() => {
  const el = document.querySelector('#vscroll');
  el.scrollIntoView({ block: 'center' });
  const r = el.getBoundingClientRect();
  // 找一个落在视口内的子块间隙（该处 elementFromPoint 命中容器本身）
  const kids = Array.from(el.children);
  let gapY = Math.min(Math.max(r.top + 30, 60), window.innerHeight - 60);
  for (let i = 0; i < kids.length; i++) {
    const g = kids[i].getBoundingClientRect().bottom + 4;
    if (g > 60 && g < window.innerHeight - 60) { gapY = g; break; }
  }
  return { x: r.left + 10, y: gapY };
})()`);
await pageCdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: vPos.x, y: vPos.y, button: 'left', buttons: 1, clickCount: 1 });
await pageCdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: vPos.x, y: vPos.y, button: 'left', buttons: 0, clickCount: 1 });
const vElRes = await vElP;
const vElInfo = savePngFrom(loadDownloaded(vElRes.fn), 'out-element-vscroll.png');
check('元素截取纵向容器命中 #vscroll', /vscroll/.test(vElRes.selector || ''), `selector="${vElRes.selector}" region=${JSON.stringify(vElRes.region)}`);
check('纵向容器元素高度≥3000（含全部内部内容）', vElInfo.h >= 3000, `${vElInfo.w}×${vElInfo.h}`);

// —— 测试 5：popup 接线（打开 popup.html，点按钮走完整消息链路） ——
{
  const ver = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
  const bws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((r) => bws.addEventListener('open', r));
  let bid = 0;
  const bpending = new Map();
  bws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && bpending.has(msg.id)) { const { res } = bpending.get(msg.id); bpending.delete(msg.id); res(msg.result); }
  });
  const bsend = (method, params = {}) => new Promise((res) => { const mid = ++bid; bpending.set(mid, { res }); bws.send(JSON.stringify({ id: mid, method, params })); });
  const extUrl = swUrl.replace(/\/[^/]*$/, '');
  const created = await bsend('Target.createTarget', { url: extUrl + '/popup.html' });
  const popupList = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const popupTarget = popupList.find((t) => t.url.endsWith('/popup.html'));
  const popupCdp = await connect(popupTarget.webSocketDebuggerUrl);
  const pEval = async (expression) => {
    const r = await popupCdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error('popup 异常: ' + JSON.stringify(r.exceptionDetails).slice(0, 400));
    return r.result.value;
  };
  await sleep(600);
  // 点击「截取整个页面」：popup 的 activeTab 即 popup 自身，截图它自己也能验证链路
  await pEval(`document.querySelector('#btnFull').click()`);
  let shown = false;
  for (let i = 0; i < 40; i++) {
    await sleep(300);
    shown = await pEval(`!document.querySelector('#previewWrap').hidden`);
    if (shown) break;
  }
  const meta = shown ? await pEval(`document.querySelector('#meta').textContent`) : '';
  const statusTxt = await pEval(`document.querySelector('#status').hidden ? '' : document.querySelector('#status').textContent`);
  check('popup 按钮触发截图并显示预览', shown, `meta="${meta}" status="${statusTxt}"`);
  bws.close();
}

// —— 汇总 ——
const fails = results.filter((r) => !r.ok);
console.log('\n' + (fails.length ? `FAIL ${fails.length}/${results.length}` : `全部通过 ${results.length}/${results.length}`));
chrome.kill('SIGTERM');
try { process.kill(-chrome.pid, 'SIGTERM'); } catch (e) {}
process.exit(fails.length ? 1 : 0);
