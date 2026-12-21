const $ = (s) => document.querySelector(s);

const DEFAULTS = { expandH: true, expandV: true, hideFixed: false, scale: 1, autoDownload: false, format: 'png' };
let current = null;

init();

async function init() {
  const st = await chrome.storage.local.get('lpOptions');
  const opts = { ...DEFAULTS, ...(st.lpOptions || {}) };
  for (const [k, v] of Object.entries(opts)) {
    const el = $('#' + k);
    if (!el) continue;
    if (el.type === 'checkbox') el.checked = !!v;
    else el.value = String(v);
  }
  $('#btnFull').addEventListener('click', () => run('full'));
  $('#btnElement').addEventListener('click', () => run('element'));
  $('#btnDownload').addEventListener('click', downloadCurrent);
  $('#btnCopy').addEventListener('click', copyCurrent);
  $('#preview').addEventListener('click', openFull);
  for (const el of document.querySelectorAll('.options input, .options select')) {
    el.addEventListener('change', saveOpts);
  }
  // 元素截图完成后 popup 被重开时，恢复最近一次结果
  const r = await chrome.runtime.sendMessage({ type: 'getResult' });
  if (r && !r.error && !r.cancelled && r.capturedAt && Date.now() - r.capturedAt < 120000) {
    showResult(r);
  }
}

function collect() {
  return {
    expandH: $('#expandH').checked,
    expandV: $('#expandV').checked,
    hideFixed: $('#hideFixed').checked,
    scale: Number($('#scale').value) || 1,
    format: $('#format').value,
    autoDownload: $('#autoDownload').checked,
  };
}

function saveOpts() {
  chrome.storage.local.set({ lpOptions: collect() });
}

async function run(mode) {
  const btns = [$('#btnFull'), $('#btnElement')];
  btns.forEach((b) => (b.disabled = true));
  const opts = collect();
  let tab = null;
  try { tab = (await chrome.tabs.query({ active: true, currentWindow: true }))[0]; } catch (e) {}
  setStatus(mode === 'element' ? '请到页面上点选元素（Esc 取消）…' : '正在截取，请稍候…');
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'capture', tabId: tab && tab.id, mode, options: opts });
    if (resp && resp.error) setStatus('⚠ ' + resp.error, true);
    else if (resp && resp.cancelled) setStatus('已取消元素选取');
    else if (resp) showResult(resp);
  } catch (e) {
    setStatus('⚠ ' + (e && e.message ? e.message : e), true);
  } finally {
    btns.forEach((b) => (b.disabled = false));
  }
}

function showResult(r) {
  current = r;
  $('#previewWrap').hidden = false;
  $('#preview').src = r.dataUrl;
  $('#pvTag').textContent = r.mode === 'element' ? '元素 ' + (r.selector || '') : '整页';
  $('#meta').textContent = r.width + '×' + r.height + ' · ' + fmtBytes(r.bytes);
  setStatus('');
}

async function blobOf() {
  return current ? await (await fetch(current.dataUrl)).blob() : null;
}

async function downloadCurrent() {
  if (!current) return;
  const blob = await blobOf();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = current.filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

async function copyCurrent() {
  if (!current) return;
  try {
    const blob = await blobOf();
    await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })]);
    setStatus('已复制到剪贴板');
  } catch (e) {
    setStatus('复制失败：' + (e && e.message ? e.message : e), true);
  }
}

async function openFull() {
  if (!current) return;
  const blob = await blobOf();
  const url = URL.createObjectURL(blob);
  chrome.tabs.create({ url });
}

function setStatus(msg, isErr = false) {
  const el = $('#status');
  el.hidden = !msg;
  el.textContent = msg || '';
  el.classList.toggle('err', !!isErr);
}

function fmtBytes(n) {
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1048576).toFixed(2) + ' MB';
}
