# Crawler Auto Record — 网页操作与接口抓包录制 Chrome 插件

一款面向**爬虫脚本编写**场景的 Chrome（Manifest V3）扩展插件。支持在侧边栏实时录制网页点击、文本输入、下拉选择、复选框、按键、文件上传、多标签页与 `iframe` 操作，**自动抓取页面 XHR / Fetch 网络接口**，支持点选标记「数据采集字段」与配置**列表翻页循环模板**，一键导出为多框架爬虫代码或结构化 JSON / AI 提示词。

## 核心功能

- **侧边栏实时录制（Side Panel）与会话隔离**：
  - 点击插件图标即可在浏览器右侧打开录制面板，操作左侧网页时面板不会自动关闭，支持实时编辑定位器、输入值与翻页配置。
  - 通过 `chrome.storage.session` 隔离当前录制目标标签页；浏览器重启后保留已录步骤并自动暂停，避免 tab ID 复用误录。关闭录制目标页或跳转至 `chrome://` 等受限页面时自动暂停。
  - 支持同源 `iframe`（记录 `framePath` 路径）与点击触发的新标签页/弹窗自动接管。
- **网络接口（XHR / Fetch）抓包录制**：
  - 在 `document_start` 阶段通过 `MAIN` 世界轻量 Hook 拦截 `fetch` 与 `XMLHttpRequest`，并通过私有 `MessageChannel` 通道同步给扩展，避免页面公开 `postMessage` 伪造抓包数据，同时支持扩展重载后在已打开标签页重新接管抓包。
  - 内置启动早期缓冲（非静态接口优先淘汰静态资源），避免首屏业务请求丢失；静态资源过滤开关实时作用于 Fetch 与 XHR，仅按路径和主机名过滤噪音，不误伤查询参数中的文件名或业务接口。
  - 自动识别 JSON 响应并提取数据结构摘要（如 `JSON · data.items[20]`），保留大响应截断预览及截断标记，快速锁定承载列表数据的核心接口。
  - 支持在「网络抓包」标签页按关键字/仅 JSON 筛选，一键 **复制 cURL**、**复制 Python `requests` 代码**、**加入接口拦截步骤** 或 **绑定为翻页监听接口**，并对非法请求方法、截断请求体、二进制和文件上传请求提供不可重放保护。
- **列表翻页循环模板（Pagination Loop）**：
  - 支持三种常见爬虫翻页模式：**点击「下一页」按钮**、**下滑滚动加载更多**、**URL 页码参数递增（`{page}`）**，支持从第 `0` 页开始的 0 基分页。
  - 下滑滚动模式支持自动识别固定高度滚动容器与虚拟列表，逐轮提取并去重。
  - 支持页面直接点选「下一页」按钮与「列表项容器」（点选子元素时自动向上解析重复卡片容器，如 `.product-card`），并保留卡片所在 `iframe` 信息。
  - 支持与抓包接口联动监听：**Playwright（Python / Node.js）**、**DrissionPage** 与 **Selenium（Chrome CDP performance log）** 均在触发操作前挂起监听、支持跨新标签页续接监听与去重，并可保存为 `crawled_data.json`、`crawled_data.csv` 和 `crawled_api_responses.json`。
  - `Python requests` 直连翻页支持 query、表单（`application/x-www-form-urlencoded`）及嵌套 JSON/数组中的页码字段，同步更新重复参数并保留业务筛选字段。
- **智能稳定定位器引擎**：
  - 自动过滤动态 ID（UUID、随机哈希、React/Radix/ElementUI 自动 ID）与易变状态类（`active`、`hover`、CSS-in-JS 哈希类）。
  - 点击按钮内部 `<span>`/`<svg>`/`<path>` 时自动向上解析到交互祖先元素，每步保留最多 6 个候选定位器并支持实时高亮验证。
- **输入合并、中文输入法兼容与敏感信息脱敏**：
  - 连续输入防抖合并为单条 `fill`，兼容中文 IME 组合输入；文件上传不产生多余点击步骤；暂停或停止录制时逐 frame 刷新主页面与 `iframe` 中尚未提交的末次输入。
  - 自动脱敏密码输入、敏感认证头（`Authorization`、`Cookie`、`X-API-Key`、`X-Access-Token` 等）、URL 参数/片段、JSON 及表单中的敏感字段；重新开启脱敏时自动清洗历史步骤、抓包记录与翻页配置。
  - 含脱敏值的导出脚本和 cURL 会生成必填环境变量引用（如 `SITE_PASSWORD`、`SITE_URL_1`、`API_HEADER_AUTHORIZATION`、`API_BODY_PASSWORD`），避免泄露明文或静默发送占位符。
- **7 种格式一键导出（复制 / 下载）**：
  - `Playwright (Python)`
  - `DrissionPage (Python)`
  - `Selenium (Python)`
  - `Playwright (Node.js)`
  - `Python requests (API 抓包直连)`
  - `结构化 JSON`（含主/备选定位器、翻页配置与全部抓包接口）
  - `AI 爬虫提示词 (Markdown)`

## 安装方法（开发者模式加载）

1. 从 GitHub Releases 下载最新的 `crawler-auto-record-*.zip` 并解压，或直接克隆本仓库。
2. 打开 Chrome 浏览器，地址栏输入 `chrome://extensions/` 并回车。
3. 打开右上角的 **「开发者模式」** 开关。
4. 点击左上角 **「加载已解压的扩展程序」**，选择包含 `manifest.json` 的目录（已通过 `manifest.json` `"key"` 固定扩展 ID：`glahcccemaoahmpkadeocneaphcngcke`）。
5. 点击工具栏上的插件图标打开右侧录制面板，刷新目标网页即可使用。

## 操作手册

### 1. 界面速览

点击浏览器工具栏插件图标，在右侧打开录制面板：

- **主控区**：`● 开始录制`、`❚❚ 暂停`、`▶ 继续`、`■ 停止`、`◎ 标记采集`，以及右上角步骤数/接口数徽标与 `⚙`（录制设置）。
- **辅助操作栏**：`+ 等待`（插入 2000ms 等待步骤）、`↻ 翻页循环`（展开/收起翻页配置）、`清空`（清空已录步骤）以及当前录制状态提示。
- **三大标签页**：`操作步骤`（查看/编辑录制步骤）、`网络抓包`（筛选/复用 XHR 与 Fetch 接口）、`导出脚本`（预览/复制/下载代码）。
- **页面右下角悬浮条**：录制或暂停时在网页右下角显示当前步数与接口数，可直接点击 `标记采集`、`暂停`/`继续`、`停止`；处于点选模式时按 `Esc` 可立即退出。

### 2. 录制与编辑操作步骤

1. 切换到要录制的网页，点击侧边栏 **「● 开始录制」**（每次新开始录制会自动清空上一轮步骤、抓包与翻页配置，并记录初始访问地址）。
2. 正常在网页中执行点击、文本输入、下拉选择、勾选、按键、文件上传或跳转操作：
   - 连续输入自动防抖合并为一条 `fill`；文件上传仅记录 `upload`，不会额外生成 `click`。
   - 点击链接打开新标签页/弹窗会自动切换录制目标并记录 `new_tab`；同源 `iframe` 内操作会自动记录 `framePath`。
   - 若关闭目标标签页或跳转到 `chrome://`、`about:blank` 等受限页面，录制会自动暂停；切回目标网页后点击 **「▶ 继续」** 即可续录。
3. 录制中或停止后，在 **「操作步骤」** 中可以对每一步进行微调：
   - 悬停步骤卡片或点击右侧 `⌖` 可在当前页面高亮验证定位器；点击 `↑` / `↓` / `✕` 可调整顺序或删除。
   - 点击步骤卡片展开编辑区，可修改 URL、输入值、等待时长，或切换 CSS/XPath 与候选定位器芯片，点击 **「保存修改」** 立即生效。
   - 普通点击步骤展开后还支持点击 **「设为翻页按钮」**，直接将其填入翻页循环配置。

<p>
  <img src="docs/images/02-steps-editor.png" alt="侧边栏操作步骤列表与定位器编辑面板" width="420" />
</p>

### 3. 标记数据采集字段

1. 点击侧边栏 **「◎ 标记采集」**（或页面悬浮条「标记采集」），进入元素点选模式。
2. 移动鼠标查看绿色高亮框与定位器提示，点击要抓取的标题、价格、链接、图片等元素，插件会自动生成 `extract` 步骤并分配唯一字段名（如 `title`、`price`）。
3. 按 `Esc` 或再次点击 **「◎ 标记中(退出)」** 结束点选。
4. 展开对应 `extract` 步骤卡片，可自定义字段名、提取属性（`text` / `href` / `src` / `html` / `value`），以及勾选「提取匹配的全部列表元素」。

<p>
  <img src="docs/images/01-recording-and-pick.png" alt="网页标记采集高亮框、定位器提示与右下角悬浮录制控制条" width="820" />
</p>

### 4. 配置列表翻页循环

点击 **「↻ 翻页循环」** 展开配置抽屉，勾选 **「启用列表翻页循环模板」** 后按页面翻页机制选择模式：

- **点击「下一页」按钮**：点击「下一页按钮定位器」右侧的 **「◎ 页面点选」**，在网页中点击分页按钮即可自动填入定位器。
- **下滑滚动加载更多**：适用于瀑布流和固定高度滚动列表；导出脚本会自动定位列表滚动容器并逐轮提取去重。
- **URL 页码参数递增 (`{page}`)**：填写包含 `{page}` 占位符的链接模板（如 `https://example.com/list?page={page}`），并设置「起始页（可填 0）」与「最大翻页数」。

可选增强项：

- **列表项容器定位器**：点击右侧 **「◎ 页面点选」** 并点选列表中的任意一张卡片（点击卡片内部元素时会自动向上识别重复卡片容器），开启后脚本会按卡片逐条输出结构化记录。
- **联动监听接口**：填入接口路径关键词（如 `/api/list`）或从「网络抓包」直接绑定，浏览器自动化脚本会在翻页时同步抓取接口 JSON 并保存为 `crawled_api_responses.json`。
- **结果保存**：支持保存为 `crawled_data.json`（JSON）、`crawled_data.csv`（CSV）或仅在控制台打印。

<p>
  <img src="docs/images/03-pagination-config.png" alt="列表翻页循环配置抽屉与生效状态横幅" width="420" />
</p>

### 5. 网络抓包与接口直连采集

1. 录制时在网页触发搜索、筛选或翻页操作，切到 **「网络抓包」** 标签页查看捕获的 XHR/Fetch 请求。
2. 可通过顶部搜索框按 URL/摘要过滤，或勾选 **「仅JSON」** 快速定位数据接口。
3. 点击某条接口卡片展开详情，可查看完整 URL、请求头、请求体（截断时标注 `· 已截断`）及响应预览，并执行以下操作：
   - **复制 cURL**：生成可直接运行的 shell 命令（含脱敏字段时使用必填环境变量占位）。
   - **复制 requests**：生成单条 Python `requests` 请求代码。
   - **+ 加入拦截步骤**：向操作步骤追加 `api_capture`，浏览器脚本会在触发操作前自动挂载监听。
   - **绑定为翻页接口**：将该接口绑定到翻页模板并自动识别 query / 表单 / 嵌套 JSON 中的起始页码（识别到 `pageIndex=0` 时自动设为 `0`，改绑 1 基接口时自动恢复为 `1`），随后切到「导出脚本」选择 `Python requests (API 抓包直连)` 即可生成纯接口翻页爬虫。

> 注意：请求体被截断、包含二进制数据或文件上传（`multipart/form-data`）的接口无法保证完整重放，点击复制或绑定翻页时会被自动阻止并提示。

<p>
  <img src="docs/images/04-network-capture.png" alt="网络抓包列表、敏感认证头脱敏展示与快捷操作按钮" width="420" />
</p>

### 6. 录制选项与敏感信息脱敏

点击顶部 `⚙` 展开录制选项（默认开启前 4 项及悬浮控制条）：

| 选项 | 默认 | 说明 |
| --- | --- | --- |
| 自动抓取 XHR / Fetch 网络接口请求与响应 | 开启 | 关闭后不再记录网络接口 |
| 自动过滤图片/样式/脚本与统计埋点噪音 | 开启 | 实时作用于 Fetch 与 XHR，关闭可查看静态资源请求 |
| 自动脱敏密码与敏感认证头 | 开启 | 自动脱敏密码、Token、Cookie、URL/请求体敏感键值；重新开启时会清洗历史数据 |
| 合并输入前的冗余点击 | 开启 | 聚焦输入框的 `click` 与紧随其后的 `fill` 自动合并 |
| 录制页面滚动操作 | 关闭 | 开启后按防抖合并记录主页面 `scroll` |
| 在页面右下角显示悬浮录制控制条 | 开启 | 控制页面内悬浮条显示与隐藏 |

当开启脱敏时，导出脚本与 cURL 会通过必填环境变量读取敏感值，运行前按脚本中的变量名配置：

```bash
# Linux / macOS (Bash / Zsh)
# 浏览器自动化脚本（密码或含敏感参数的页面地址）
export SITE_PASSWORD="your-password"
export SITE_URL_1="https://example.com/?token=real-token"

# Python requests / cURL 抓包脚本
export API_HEADER_AUTHORIZATION="Bearer real-token"
export API_QUERY_TOKEN="real-token"
export API_BODY_PASSWORD="your-password"
```

```powershell
# Windows PowerShell
$env:SITE_PASSWORD = "your-password"
$env:API_HEADER_AUTHORIZATION = "Bearer real-token"
```

### 7. 导出与运行脚本

1. 录制完成后切到 **「导出脚本」** 标签页，在下拉框中选择目标格式：
   - 浏览器自动化：`Playwright (Python)`、`Playwright (Node.js)`、`DrissionPage (Python)`、`Selenium (Python)`
   - 接口直连：`Python requests (API 抓包直连)`
   - 二次开发 / 提示词：`结构化 JSON`、`AI 爬虫提示词 (Markdown)`
2. 点击 **「复制」** 或 **「下载」** 保存脚本，安装对应依赖后运行：

<p>
  <img src="docs/images/05-export-script.png" alt="导出脚本标签页与 Playwright Python 翻页代码预览" width="420" />
</p>

```bash
# Playwright (Python)
pip install playwright && playwright install chromium

# DrissionPage / Selenium / requests
pip install DrissionPage selenium requests

# Playwright (Node.js)
npm install playwright
```

### 8. 常见问题

- **点击开始录制提示「当前页面不支持录制」**：Chrome 限制插件在 `chrome://`、Chrome 应用商店、`edge://` 及新标签页等内置页面注入脚本，请切换到普通 `http(s)://` 网页后再录制。
- **升级或重新加载插件后建议刷新页面**：虽然已打开页面支持重连抓包，但为确保 `document_start` 阶段完整捕获首屏请求，升级后仍建议刷新目标网页。
- **Selenium 接口拦截依赖 Chrome**：导出的 Selenium 接口拦截代码基于 Chrome CDP performance log，需使用 Chrome / Chromium 驱动运行。
- **文件上传步骤路径**：受浏览器安全限制，录制仅能获取原始文件名，运行导出脚本前需将文件名替换为本地真实绝对路径。

## 项目结构

```text
chrome-auto-record/
├── manifest.json                   # Manifest V3 清单（含固定公钥 key 与 MAIN 世界抓包声明）
├── icons/                          # 扩展图标 (16 / 48 / 128)
├── docs/
│   └── images/                     # README 操作手册真实界面截图
├── src/
│   ├── shared/
│   │   ├── selector.js             # 多策略定位器与列表容器/卡片解析引擎
│   │   ├── step-utils.js           # 步骤规范化、敏感清洗、合并去重与翻页默认配置
│   │   ├── network-utils.js        # 抓包过滤、脱敏、不可重放保护与 cURL / requests 生成器
│   │   └── exporters.js            # 多框架脚本、iframe/弹窗、滚动翻页与 API 直连导出器
│   ├── content/
│   │   ├── network-hook.js         # MAIN 世界 XHR / Fetch 拦截器与私有通道桥接
│   │   └── recorder.js             # 页面事件录制、元素拾取高亮、抓包转发与悬浮条
│   ├── background/
│   │   └── service-worker.js       # 会话隔离、状态持久化、抓包/翻页管理与消息分发
│   └── sidepanel/
│       ├── sidepanel.html          # 侧边栏界面（步骤 / 抓包 / 翻页配置 / 导出）
│       ├── sidepanel.css           # 侧边栏样式
│       └── sidepanel.js            # 侧边栏交互逻辑与错误反馈
└── tests/
    ├── run-tests.js                # Node.js 单元测试（定位器、脱敏、翻页与多框架导出）
    └── browser-regressions.py      # 真实 Chromium 扩展录制与导出回放回归测试
```

## 运行测试

Node.js 单元测试：

```bash
node tests/run-tests.js
```

真实 Chromium 扩展与导出回放回归测试（需安装 Python `playwright` 与 `requests`，可选通过 `TEST_CHROMIUM_PATH` 指定本地 Chromium 可执行文件）：

```bash
python tests/browser-regressions.py
```
