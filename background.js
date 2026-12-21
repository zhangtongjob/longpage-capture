// 长页截图 · MV3 service worker
// 职责：附加 debugger、准备页面（懒加载 / 展开横向滚动 / 隐藏悬浮元素）、
// 用 CDP clip 分片截图并拼接成长图、自动下载与重开 popup 预览。

const MAX_SLICE = 8000; // 单片最大边长（低于 16384 的纹理限制）
const MAX_AREA = 280e6; // 拼接画布面积上限（Chrome canvas 约 268MP，留余量）

let lastResult = null;

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.type === 'capture') {
    handleCapture(msg).then(sendResponse, (e) => sendResponse({ error: errText(e) }));
    return true;
  }
  if (msg && msg.type === 'getResult') {
    sendResponse(lastResult);
  }
});

// 供 e2e 测试通过 CDP 直接调用
async function captureForTest(msg) {
  return handleCapture(msg);
}

function errText(e) {
  if (!e) return '未知错误';
  if (typeof e === 'string') return e;
  return e.message || String(e);
}

async function handleCapture(msg) {
  const { tabId, mode = 'full', options = {} } = msg;
  const opts = {
    expandH: options.expandH !== false,
    expandV: options.expandV !== false,
    hideFixed: !!options.hideFixed,
    scale: options.scale === 2 ? 2 : 1,
    format: options.format === 'jpeg' ? 'jpeg' : 'png',
    autoDownload: !!options.autoDownload,
  };
  const target = { tabId };
  try {
    await chrome.debugger.attach(target, '1.3');
  } catch (e) {
    if (/another debugger|already attached/i.test(errText(e))) {
      throw new Error('该标签页已被 DevTools 占用，请先关闭开发者工具再试');
    }
    throw e;
  }
  try {
    const prepared = await evalJs(target, buildPrepareScript(opts), { awaitPromise: true });
    const meta = { title: prepared && prepared.title, url: prepared && prepared.url };
    let region;
    if (mode === 'element') {
      region = await evalJs(target, buildPickerScript(opts), { awaitPromise: true });
      if (!region) return { cancelled: true };
    } else {
      region = prepared.metrics;
    }
    if (!region || !(region.w > 0) || !(region.h > 0)) throw new Error('页面尺寸无效');
    const shot = await captureRegion(target, region, opts);
    const result = {
      ...shot,
      mode,
      selector: region.sel || '',
      region: { x: region.x, y: region.y, w: region.w, h: region.h },
      filename: makeFilename(meta, opts),
      pageUrl: meta.url || '',
      capturedAt: Date.now(),
    };
    lastResult = result;
    if (opts.autoDownload) {
      try { await downloadInSw(result); } catch (e) { /* 下载失败不阻断预览 */ }
    }
    if (mode === 'element') {
      // 用户在页面点击选取时 popup 已被关闭，这里重新打开以展示预览
      try { await chrome.action.openPopup(); } catch (e) { /* 旧版 Chrome 无此 API */ }
    }
    return result;
  } finally {
    try { await evalJs(target, RESTORE_SCRIPT); } catch (e) { /* 页面可能已跳转 */ }
    try { await chrome.debugger.detach(target); } catch (e) { /* 忽略 */ }
  }
}

async function evalJs(target, expression, { awaitPromise = false } = {}) {
  const res = await chrome.debugger.sendCommand(target, 'Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise,
    userGesture: true,
  });
  if (res.exceptionDetails) {
    const d = res.exceptionDetails;
    const desc = (d.exception && d.exception.description) || d.text || '';
    throw new Error('页面脚本异常: ' + desc);
  }
  return res.result ? res.result.value : undefined;
}

// —— 页面准备脚本：懒加载滚动、展开横向滚动容器、隐藏悬浮元素、度量整页尺寸 ——
function buildPrepareScript(opts) {
  const opt = JSON.stringify({ expandH: opts.expandH, expandV: opts.expandV, hideFixed: opts.hideFixed });
  return `(async () => {
  const OPT = ${opt};
  const de = document.documentElement;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // 1) 逐屏滚动触发懒加载（高度连续 3 次不变即停止，最多 200 次）
  let prevH = -1;
  let stable = 0;
  for (let i = 0; i < 200 && stable < 3; i++) {
    window.scrollTo({ top: de.scrollHeight, behavior: 'instant' });
    await sleep(90);
    const h = de.scrollHeight;
    if (h === prevH) { stable++; if (stable >= 3) break; } else { stable = 0; }
    prevH = h;
  }
  window.scrollTo({ top: 0, behavior: 'instant' });

  // 2) 等待未完成加载的图片（最多 4s）
  const pending = Array.from(document.images).filter((im) => !im.complete);
  if (pending.length) {
    await Promise.race([
      Promise.all(pending.map((im) => new Promise((r) => { im.onload = im.onerror = r; }))),
      sleep(4000),
    ]);
  }

  // 3) 收集元素（含 shadow DOM）
  const saved = (window.__lpSaved = window.__lpSaved || []);
  const save = (el) => saved.push({ el, css: el.getAttribute('style') || '' });
  const CLIPPED = ['auto', 'scroll', 'hidden', 'clip'];
  const collect = () => {
    const out = [de, document.body].filter(Boolean);
    const rec = (node) => {
      const kids = node.querySelectorAll('*');
      for (const el of kids) { out.push(el); if (el.shadowRoot) rec(el.shadowRoot); }
    };
    rec(de);
    return [...new Set(out)];
  };

  // 4) 展开滚动/裁剪容器（横、纵两轴；overflow 单轴 visible 会被另一轴钳制，故两轴一起放开）
  //    祖先的裁剪会随子元素展开而显现，需多轮迭代直至收敛
  const els = collect();
  if (OPT.expandH || OPT.expandV) {
    const savedSet = new Set();
    let pass = 0;
    let changed = true;
    while (changed && pass++ < 12) {
      changed = false;
      for (const el of els) {
        const isRoot = el === de || el === document.body;
        const cs = getComputedStyle(el);
        if (!isRoot && (cs.position === 'fixed' || cs.position === 'sticky')) continue;
        const needX = OPT.expandH && CLIPPED.indexOf(cs.overflowX) >= 0 && el.scrollWidth > el.clientWidth + 1;
        const needY = OPT.expandV && CLIPPED.indexOf(cs.overflowY) >= 0 && el.scrollHeight > el.clientHeight + 1;
        if (!needX && !needY) continue;
        if (!savedSet.has(el)) {
          savedSet.add(el);
          save(el);
        }
        el.style.setProperty('overflow-x', 'visible', 'important');
        el.style.setProperty('overflow-y', 'visible', 'important');
        if (needX) {
          const need = el.scrollWidth;
          if (!isRoot && el.getBoundingClientRect().width < need) {
            el.style.setProperty('width', need + 'px', 'important');
          }
        }
        if (needY) {
          const needH = el.scrollHeight;
          if (!isRoot && el.getBoundingClientRect().height < needH) {
            el.style.setProperty('height', needH + 'px', 'important');
          }
        }
        changed = true;
      }
    }
  }

  // 4b) 固定覆盖层内容外溢时（flex 居中的 modal 会上下双向溢出、产生负坐标），
  //     对齐到起点，使外溢内容落在捕获区域内
  for (const el of els) {
    const cs = getComputedStyle(el);
    if (cs.position !== 'fixed' && cs.position !== 'sticky') continue;
    if (!(el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1)) continue;
    save(el);
    if (cs.display === 'flex' || cs.display === 'inline-flex') {
      el.style.setProperty('align-items', 'flex-start', 'important');
      el.style.setProperty('justify-content', 'flex-start', 'important');
    }
  }

  // 5) 可选隐藏悬浮元素（fixed/sticky）
  if (OPT.hideFixed) {
    for (const el of els) {
      const cs = getComputedStyle(el);
      if (cs.position === 'fixed' || cs.position === 'sticky') {
        save(el);
        el.style.setProperty('visibility', 'hidden', 'important');
      }
    }
  }

  // 6) 度量整页尺寸：文档盒 ∪ 固定/粘性覆盖层的外溢范围
  //    （modal 等 fixed 容器不撑文档滚动高度，只按文档度量会截不到）
  let w = Math.max(de.scrollWidth, document.body ? document.body.scrollWidth : 0);
  let h = Math.max(de.scrollHeight, document.body ? document.body.scrollHeight : 0);
  for (const el of els) {
    const cs = getComputedStyle(el);
    if (cs.position !== 'fixed' && cs.position !== 'sticky') continue;
    const r = el.getBoundingClientRect();
    w = Math.max(w, r.left + window.scrollX + Math.max(r.width, el.scrollWidth));
    h = Math.max(h, r.top + window.scrollY + Math.max(r.height, el.scrollHeight));
  }
  w = Math.ceil(w);
  h = Math.ceil(h);
  window.__lpExpand = OPT.expandH;
  return { metrics: { x: 0, y: 0, w, h }, title: document.title || '', url: location.href };
})()`;
}

// —— 元素拾取脚本：悬浮高亮 + 点击选取，返回文档坐标区域 ——
function buildPickerScript(opts) {
  const expand = opts.expandH ? 'true' : 'false';
  return `(new Promise((resolve) => {
  const hi = document.createElement('div');
  const tip = document.createElement('div');
  hi.setAttribute('style', 'position:fixed;left:0;top:0;z-index:2147483646;pointer-events:none;border:2px solid #3b82f6;background:rgba(59,130,246,0.08);box-shadow:0 0 0 9999px rgba(15,23,42,0.28);display:none;');
  tip.setAttribute('style', 'position:fixed;left:0;top:0;z-index:2147483647;pointer-events:none;background:#1d4ed8;color:#fff;font:12px/1.5 -apple-system,system-ui,sans-serif;padding:2px 8px;border-radius:4px;white-space:nowrap;display:none;');
  document.documentElement.appendChild(hi);
  document.documentElement.appendChild(tip);
  const nameOf = (el) => {
    const t = el.tagName.toLowerCase();
    let s = '<' + t + (el.id ? '#' + el.id : '');
    if (el.className && typeof el.className === 'string') {
      const cls = el.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2);
      if (cls.length) s += '.' + cls.join('.');
    }
    return s + '>';
  };
  const finish = (v) => {
    document.removeEventListener('mousemove', onMove, true);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('keydown', onKey, true);
    hi.remove();
    tip.remove();
    resolve(v);
  };
  const place = (el) => {
    if (!el) { hi.style.display = 'none'; tip.style.display = 'none'; return; }
    const r = el.getBoundingClientRect();
    const w = Math.max(r.width, el.scrollWidth);
    const h = Math.max(r.height, el.scrollHeight);
    hi.style.display = 'block';
    hi.style.transform = 'translate(' + Math.round(r.left) + 'px,' + Math.round(r.top) + 'px)';
    hi.style.width = Math.round(w) + 'px';
    hi.style.height = Math.round(h) + 'px';
    tip.style.display = 'block';
    tip.textContent = nameOf(el) + ' · ' + Math.round(w) + '×' + Math.round(h) + ' · 点击截取';
    let ty = r.top - 26;
    if (ty < 4) ty = r.bottom + 8;
    tip.style.transform = 'translate(' + Math.max(4, Math.min(r.left, window.innerWidth - 230)) + 'px,' + Math.round(ty) + 'px)';
  };
  const onMove = (e) => { place(document.elementFromPoint(e.clientX, e.clientY)); };
  const onClick = (e) => {
    e.preventDefault();
    e.stopPropagation();
    const el = document.elementFromPoint(e.clientX, e.clientY);
    if (!el) { finish(null); return; }
    const r = el.getBoundingClientRect();
    const EXP = ${expand};
    const w = EXP ? Math.max(r.width, el.scrollWidth) : r.width;
    const h = Math.max(r.height, el.scrollHeight);
    finish({
      sel: nameOf(el),
      x: Math.round(r.left + window.scrollX),
      y: Math.round(r.top + window.scrollY),
      w: Math.ceil(w),
      h: Math.ceil(h),
    });
  };
  const onKey = (e) => { if (e.key === 'Escape') finish(null); };
  document.addEventListener('mousemove', onMove, true);
  document.addEventListener('click', onClick, true);
  document.addEventListener('keydown', onKey, true);
}))`;
}

const RESTORE_SCRIPT = `(() => {
  const s = window.__lpSaved || [];
  for (const it of s) { try { it.el.setAttribute('style', it.css); } catch (e) {} }
  window.__lpSaved = [];
  window.__lpExpand = undefined;
})()`;

// —— 分片截图并拼接 ——
async function captureRegion(target, region, opts) {
  const scale = opts.scale;
  const W = Math.ceil(region.w * scale);
  const H = Math.ceil(region.h * scale);
  if (W * H > MAX_AREA) {
    throw new Error('结果图过大（' + W + '×' + H + '），可关闭 2x 高清或改选更小的元素');
  }
  const canvas = new OffscreenCanvas(W, H);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('画布创建失败（尺寸超限？）');
  if (opts.format === 'jpeg') {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, W, H);
  }
  const cols = Math.max(1, Math.ceil(region.w / MAX_SLICE));
  const rows = Math.max(1, Math.ceil(region.h / MAX_SLICE));
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      // 分片坐标 = 区域原点 + 片内偏移（clip 为文档坐标）
      const x = region.x + c * MAX_SLICE;
      const y = region.y + r * MAX_SLICE;
      const cw = Math.min(MAX_SLICE, region.x + region.w - x);
      const ch = Math.min(MAX_SLICE, region.y + region.h - y);
      const { data } = await chrome.debugger.sendCommand(target, 'Page.captureScreenshot', {
        format: 'png',
        clip: { x, y, width: cw, height: ch, scale },
        captureBeyondViewport: true,
      });
      const blob = await (await fetch('data:image/png;base64,' + data)).blob();
      const bmp = await createImageBitmap(blob);
      const dx = Math.round((x - region.x) * scale);
      const dy = Math.round((y - region.y) * scale);
      const dx2 = Math.round((x - region.x + cw) * scale);
      const dy2 = Math.round((y - region.y + ch) * scale);
      ctx.drawImage(bmp, dx, dy, dx2 - dx, dy2 - dy);
      bmp.close();
    }
  }
  const type = opts.format === 'jpeg' ? 'image/jpeg' : 'image/png';
  const blob = await canvas.convertToBlob({ type, quality: 0.92 });
  const dataUrl = await blobToDataUrl(blob);
  return { dataUrl, width: W, height: H, bytes: blob.size };
}

async function blobToDataUrl(blob) {
  const buf = new Uint8Array(await blob.arrayBuffer());
  let s = '';
  const CH = 0x8000;
  for (let i = 0; i < buf.length; i += CH) {
    s += String.fromCharCode.apply(null, buf.subarray(i, i + CH));
  }
  return 'data:' + blob.type + ';base64,' + btoa(s);
}

function makeFilename(meta, opts) {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const stamp = '' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  let base = (meta && meta.title) || '';
  if (!base && meta && meta.url) {
    try { base = new URL(meta.url).hostname; } catch (e) { base = ''; }
  }
  base = (base || 'page').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 60).replace(/_+$/, '') || 'page';
  return base + '-' + stamp + '.' + (opts.format === 'jpeg' ? 'jpg' : 'png');
}

async function downloadInSw(result) {
  // MV3 service worker 里没有 URL.createObjectURL，直接用 data URL
  await chrome.downloads.download({ url: result.dataUrl, filename: result.filename, conflictAction: 'uniquify' });
}
