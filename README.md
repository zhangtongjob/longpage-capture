# 长页截图 LongPage Capture

Chrome 扩展：整页 / 元素长截图。展开横向与纵向滚动容器、处理 modal / fixed 覆盖层、超长页面分片拼接，截图可预览、下载、复制到剪贴板。

基于 CDP `Page.captureScreenshot` 真实渲染截图（非 DOM 重绘），字体与 CSS 还原度和浏览器一致。

![popup](docs/images/popup.png)

## 功能

- **截取整个页面**：整页长图，含展开后的横向溢出内容（宽表格等）
- **选取元素**：页面内悬浮拾取器（hover 高亮 + 尺寸提示），点击任意 DOM 元素作为截图根，`Esc` 取消
- **展开滚动容器**：`overflow: auto / scroll / hidden / clip` 的容器（含 shadow DOM）展开到完整内容
  - 横向：表格等溢出宽度全部入图
  - 纵向：内部滚动区（SPA 的 `main` 滚动容器等）全部入图
  - 两个方向各自可开关
- **多轮收敛展开**：祖先的裁剪会随子元素展开而显现（如 modal 的 `overflow: hidden` 外壳），迭代多轮直至收敛
- **modal / 固定覆盖层**：整页度量取「文档盒 ∪ fixed/sticky 覆盖层外溢范围」；flex 居中的 modal 上下双向溢出时对齐到起点，避免负坐标丢内容
- **超长页面**：按 8000px 分片截图后在 OffscreenCanvas 拼接，理论高度无上限（受画布面积上限约束）
- **懒加载**：截图前逐屏滚动触发 lazy-load / IntersectionObserver，并等待图片加载完成
- **选项**（自动保存）：展开横向滚动、展开纵向滚动、隐藏悬浮元素（fixed/sticky）、完成后自动下载、1x/2x 清晰度、PNG/JPG
- **预览**：popup 内缩放预览，可下载、复制到剪贴板、新标签打开原图

## 安装

1. 打开 `chrome://extensions`，开启右上角「开发者模式」
2. 「加载已解压的扩展程序」选择本目录
3. 点击工具栏图标使用

> 截取时标签页顶部会出现「长页截图 已开始调试此标签页」提示条，属 `chrome.debugger` 的正常现象；若该标签页开着 DevTools 会提示先关闭。

## 使用示例

### 1. 整页长图（含宽表格）

「截取整个页面」+ 默认选项。测试页中 2600px 宽表格、3200px 裁剪区全部展开入图，整页 3221×13873：

![整页示例](docs/images/example-full.png)

### 2. 弹窗 / 固定层里的报告

业务系统常把长内容放在 modal（`position: fixed` 遮罩 + 内部滚动）里。扩展会展开 modal 链路上的所有裁剪容器，并把 fixed 覆盖层的外溢范围并入整页度量，截出完整报告（3490×14530）：

![modal 示例](docs/images/example-modal.png)

### 3. 元素截图

点「选取元素」后到页面上点选任意元素（高亮框 + 尺寸提示），`Esc` 取消；截出该元素区域（含其横/纵溢出内容，随展开开关）：

![拾取器](docs/images/picker.png)

![元素示例](docs/images/example-element.png)

### 4. 选项速查

| 选项 | 默认 | 说明 |
| --- | --- | --- |
| 展开横向滚动超出内容 | 开 | 横向溢出容器展开到 scrollWidth |
| 展开纵向滚动超出内容 | 开 | 纵向内部滚动区展开到 scrollHeight |
| 隐藏悬浮元素 | 关 | 隐藏 fixed / sticky 元素 |
| 完成后自动下载 | 关 | 截图完成直接落盘 |
| 清晰度 | 1x | 2x 时输出像素翻倍（画布面积上限减半） |
| 格式 | PNG | JPG 体积更小（白底） |

## 技术要点

- `chrome.debugger` 附加当前标签页 → `Runtime.evaluate` 注入准备脚本（滚动触发懒加载、多轮展开滚动容器、还原样式）→ `Page.captureScreenshot({ clip, captureBeyondViewport: true })` 分片截图 → OffscreenCanvas 拼接 → dataURL 回传 popup
- clip 坐标为**文档坐标**，分片偏移需叠加元素区域原点（元素模式）
- 单片 ≤ 8000px（低于 16384 纹理限制）；拼接画布面积上限约 268MP，超限会提示降低清晰度或改选小元素
- MV3 service worker 中没有 `URL.createObjectURL`，自动下载走 data URL

## 已知限制

- iframe 内部的横向滚动不会展开（只处理主文档与 shadow DOM）
- 页面极宽 / 极高时受画布面积上限约束（约 268MP，2x 模式减半）
- 固定 / 粘性元素在长图中只出现一次（自然位置），可用「隐藏悬浮元素」去掉

## 开发 / 测试

```bash
node test/run-test.mjs
```

headless Chrome for Testing 加载扩展，通过 CDP 驱动 service worker 跑 5 组场景：
整页+展开横向、元素选取（模拟点击）、关闭展开、纵向容器展开、popup 消息链路。
截图 PNG 经 `chrome.downloads` 落盘到系统 Downloads 目录后由测试侧读取（CDP 回传大 dataUrl 不稳定）。
输出副本保存在 `test/out/`。

> 正式版 Chrome 137+ 禁用 `--load-extension` 命令行标志，测试用 Chrome for Testing：
> `npx @puppeteer/browsers install chrome@stable --path ~/.cache/lp-capture-e2e`
> 也可用 `CHROME_PATH` 环境变量指定浏览器。

## 目录

```
manifest.json      MV3 清单（debugger / activeTab / storage / downloads）
background.js      service worker：附加调试、准备页面、分片截图拼接、下载
popup.html|css|js  弹窗 UI：选项、预览、下载、复制
icons/             图标（scripts/make-icons.mjs 生成）
docs/images/       文档配图
test/              e2e 测试（test-page.html + run-test.mjs）
```

## English

**LongPage Capture** — a Chrome MV3 extension for full-page and element screenshots.

- Full-page long screenshots via CDP `Page.captureScreenshot` (real rendering, pixel-faithful)
- Element picker: hover highlight, click to capture any DOM element, `Esc` to cancel
- Expands horizontal & vertical scroll containers (tables, inner scrollers, shadow DOM), multi-pass convergence for clipped ancestors
- Handles modals & fixed overlays (union of document box and fixed/sticky overflow extents)
- Stitches super-tall pages in 8000px slices on an OffscreenCanvas
- Lazy-load aware; options for expansion, hidden fixed elements, 1x/2x scale, PNG/JPG, auto-download
- In-popup scaled preview with download / copy / open-in-tab

Install: `chrome://extensions` → Developer mode → Load unpacked → select this folder.

Test: `node test/run-test.mjs` (headless Chrome for Testing + CDP, 5 scenarios).

## License

MIT
