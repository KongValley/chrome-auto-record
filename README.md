# Crawler Auto Record — 网页操作与接口抓包录制 Chrome 插件

一款面向**爬虫脚本编写**场景的 Chrome（Manifest V3）扩展插件。支持在侧边栏实时录制网页点击、文本输入、下拉选择、复选框、按键、文件上传、多标签页与 `iframe` 操作，**自动抓取页面 XHR / Fetch 网络接口**，支持点选标记「数据采集字段」与配置**列表翻页循环模板**，一键导出为多框架爬虫代码或结构化 JSON / AI 提示词。

## 核心功能

- **侧边栏实时录制（Side Panel）**：点击插件图标即可在浏览器右侧打开录制面板，操作左侧网页时面板不会自动关闭，实时查看与编辑每一步。
- **网络接口（XHR / Fetch）抓包录制**：
  - 通过 Manifest V3 `MAIN` 世界轻量 Hook 在页面加载早期拦截 `fetch` 与 `XMLHttpRequest`，自动过滤图片/CSS/JS 与常见埋点噪音。
  - 自动识别 JSON 响应并提取数据结构摘要（如 `JSON · data.items[20]`），快速锁定承载列表数据的核心接口。
  - 支持在「网络抓包」标签页按关键字/仅 JSON 筛选，一键 **复制 cURL**、**复制 Python `requests` 代码**、**加入接口拦截步骤** 或 **绑定为翻页监听接口**。
- **列表翻页循环模板（Pagination Loop）**：
  - 支持三种常见爬虫翻页模式：**点击「下一页」按钮**、**下滑滚动加载更多**、**URL 页码参数递增（`{page}`）**。
  - 支持页面直接点选「下一页」按钮与「列表项容器」（自动生成匹配整页多条卡片的列表定位器，如 `.product-card`）。
  - 支持与抓包接口联动监听（Playwright `expect_response` / DrissionPage `page.listen`），并自动生成保存 `crawled_data.json` 或 `crawled_data.csv` 的完整循环脚本。
- **智能稳定定位器引擎**：
  - 自动过滤动态 ID（UUID、随机哈希、React/Radix/ElementUI 自动 ID）与易变状态类（`active`、`hover`、CSS-in-JS 哈希类）。
  - 点击按钮内部 `<span>`/`<svg>`/`<path>` 时自动向上解析到交互祖先元素，每步保留最多 6 个候选定位器并支持实时高亮验证。
- **输入合并与中文输入法兼容**：
  - 连续输入防抖合并为单条 `fill`，兼容中文 IME 组合输入，支持密码与敏感认证头自动脱敏。
- **7 种格式一键导出（复制 / 下载）**：
  - `Playwright (Python)`
  - `DrissionPage (Python)`
  - `Selenium (Python)`
  - `Playwright (Node.js)`
  - `Python requests (API 抓包直连)`
  - `结构化 JSON`（含主/备选定位器、翻页配置与全部抓包接口）
  - `AI 爬虫提示词 (Markdown)`

## 安装方法（开发者模式加载）

1. 打开 Chrome 浏览器，地址栏输入 `chrome://extensions/` 并回车。
2. 打开右上角的 **「开发者模式」** 开关。
3. 点击左上角 **「加载已解压的扩展程序」**，选择目录 `F:\workspace\chrome-auto-record`（已通过 `manifest.json` `"key"` 固定扩展 ID：`glahcccemaoahmpkadeocneaphcngcke`）。
4. 点击工具栏上的插件图标打开右侧录制面板即可使用。

## 典型爬虫录制工作流

1. **普通浏览器自动化 + 列表翻页采集**：
   - 点击 **「● 开始录制」** 执行登录/搜索/筛选。
   - 点击 **「◎ 标记采集」** 点选列表中的标题、价格、链接等字段。
   - 点击 **「↻ 翻页循环」** 启用翻页模板，点选页面上的「下一页」按钮和可选的「列表项容器」，设置最大翻页数与输出格式（JSON/CSV）。
   - 切到 **「导出脚本」**，选择 `Playwright (Python)` / `DrissionPage (Python)` / `Selenium (Python)` 即可直接运行。
2. **接口直连爬虫（无浏览器渲染）**：
   - 点击 **「● 开始录制」** 触发目标页面数据加载或翻页。
   - 切到 **「网络抓包」** 勾选「仅 JSON」，找到目标数据接口，可直接点击 **「复制 cURL」** / **「复制 requests」**，或点击 **「绑定为翻页接口」** 后在「导出脚本」中选择 `Python requests (API 抓包直连)`。

## 项目结构

```text
chrome-auto-record/
├── manifest.json                   # Manifest V3 清单（含固定公钥 key 与 MAIN 世界抓包声明）
├── icons/                          # 扩展图标 (16 / 48 / 128)
├── src/
│   ├── shared/
│   │   ├── selector.js             # 多策略定位器与列表容器选择器引擎
│   │   ├── step-utils.js           # 步骤规范化、合并去重与翻页默认配置
│   │   ├── network-utils.js        # 抓包过滤、JSON 摘要、cURL / requests 生成器
│   │   └── exporters.js            # 多框架脚本、翻页循环模板与 API 直连导出器
│   ├── content/
│   │   ├── network-hook.js         # MAIN 世界 XHR / Fetch 拦截器
│   │   └── recorder.js             # 页面事件录制、元素拾取高亮、抓包桥接与悬浮条
│   ├── background/
│   │   └── service-worker.js       # 全局状态持久化、抓包/翻页状态管理与消息分发
│   └── sidepanel/
│       ├── sidepanel.html          # 侧边栏界面（步骤 / 抓包 / 翻页配置 / 导出）
│       ├── sidepanel.css           # 侧边栏样式
│       └── sidepanel.js            # 侧边栏交互逻辑
└── tests/
    └── run-tests.js                # 单元测试
```

## 运行单元测试

```bash
node tests/run-tests.js
```
