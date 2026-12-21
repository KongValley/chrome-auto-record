(function () {
  'use strict';

  const Exporters = globalThis.AutoRecordExporters;
  const NetworkUtils = globalThis.AutoRecordNetworkUtils;
  const StepUtils = globalThis.AutoRecordStepUtils;

  let currentState = {
    status: 'idle',
    pickMode: false,
    pickTarget: 'extract',
    activeTabUrl: '',
    startUrl: '',
    steps: [],
    networkRequests: [],
    pagination: Object.assign({}, StepUtils.DEFAULT_PAGINATION),
    settings: Object.assign({}, StepUtils.DEFAULT_SETTINGS)
  };

  let activeTab = 'steps';
  let expandedStepId = null;
  let expandedNetId = null;
  let selectedFormat = 'playwright-python';
  let toastTimer = null;
  let lastStepsSig = '';
  let lastNetSig = '';
  let settingsUpdateSeq = 0;
  let paginationUpdateSeq = 0;

  function computeStepsSig(steps) {
    if (!Array.isArray(steps)) return '0';
    return JSON.stringify(steps.map((s) => [s.id, s.timestamp, s.label, getStepSubline(s)]));
  }

  function computeNetSig(reqs) {
    if (!Array.isArray(reqs)) return '0';
    return `${reqs.length}:${reqs.length > 0 ? reqs[reqs.length - 1].id : ''}`;
  }

  function isEditingStepInline() {
    const active = document.activeElement;
    return Boolean(active && active.closest && active.closest('.step-editor'));
  }

  function hasSelectionInNetCode() {
    const sel = window.getSelection ? window.getSelection() : null;
    if (!sel || sel.isCollapsed) return false;
    const anchor = sel.anchorNode;
    const el = anchor && anchor.nodeType === 1 ? anchor : anchor && anchor.parentElement;
    return Boolean(el && el.closest && el.closest('.net-code'));
  }

  // DOM refs
  const statusDot = document.getElementById('statusDot');
  const stepBadge = document.getElementById('stepBadge');
  const netBadge = document.getElementById('netBadge');
  const statusText = document.getElementById('statusText');
  const startBtn = document.getElementById('startBtn');
  const pauseBtn = document.getElementById('pauseBtn');
  const resumeBtn = document.getElementById('resumeBtn');
  const stopBtn = document.getElementById('stopBtn');
  const pickBtn = document.getElementById('pickBtn');
  const addWaitBtn = document.getElementById('addWaitBtn');
  const paginationToggleBtn = document.getElementById('paginationToggleBtn');
  const clearBtn = document.getElementById('clearBtn');
  const settingsToggleBtn = document.getElementById('settingsToggleBtn');
  const settingsDrawer = document.getElementById('settingsDrawer');
  const paginationDrawer = document.getElementById('paginationDrawer');
  const closePaginationBtn = document.getElementById('closePaginationBtn');

  // Settings refs
  const optCaptureNetwork = document.getElementById('optCaptureNetwork');
  const optIgnoreStaticNetwork = document.getElementById('optIgnoreStaticNetwork');
  const optMaskPasswords = document.getElementById('optMaskPasswords');
  const optMergeClickBeforeFill = document.getElementById('optMergeClickBeforeFill');
  const optRecordScroll = document.getElementById('optRecordScroll');
  const optShowFloatingHud = document.getElementById('optShowFloatingHud');

  // Pagination refs
  const pgEnabled = document.getElementById('pgEnabled');
  const pgMode = document.getElementById('pgMode');
  const pgStartPage = document.getElementById('pgStartPage');
  const pgMaxPages = document.getElementById('pgMaxPages');
  const pgWaitMs = document.getElementById('pgWaitMs');
  const pgNextBtnGroup = document.getElementById('pgNextBtnGroup');
  const pgNextBtnSelector = document.getElementById('pgNextBtnSelector');
  const pickNextBtn = document.getElementById('pickNextBtn');
  const pgUrlTemplateGroup = document.getElementById('pgUrlTemplateGroup');
  const pgUrlTemplate = document.getElementById('pgUrlTemplate');
  const pgItemSelector = document.getElementById('pgItemSelector');
  const pickListItemBtn = document.getElementById('pickListItemBtn');
  const pgListenApi = document.getElementById('pgListenApi');
  const pgOutputFormat = document.getElementById('pgOutputFormat');
  const pgActiveBanner = document.getElementById('pgActiveBanner');
  const pgBannerText = document.getElementById('pgBannerText');
  const editPaginationBannerBtn = document.getElementById('editPaginationBannerBtn');

  // Tabs & Panels
  const tabSteps = document.getElementById('tabSteps');
  const tabNetwork = document.getElementById('tabNetwork');
  const tabExport = document.getElementById('tabExport');
  const stepsPanel = document.getElementById('stepsPanel');
  const networkPanel = document.getElementById('networkPanel');
  const exportPanel = document.getElementById('exportPanel');
  const emptyState = document.getElementById('emptyState');
  const stepList = document.getElementById('stepList');

  // Network refs
  const netSearchInput = document.getElementById('netSearchInput');
  const netJsonOnly = document.getElementById('netJsonOnly');
  const clearNetBtn = document.getElementById('clearNetBtn');
  const netEmptyState = document.getElementById('netEmptyState');
  const netList = document.getElementById('netList');

  // Export refs
  const exportFormatSelect = document.getElementById('exportFormatSelect');
  const copyCodeBtn = document.getElementById('copyCodeBtn');
  const downloadCodeBtn = document.getElementById('downloadCodeBtn');
  const exportMeta = document.getElementById('exportMeta');
  const codePreview = document.getElementById('codePreview');
  const toastEl = document.getElementById('toast');

  function sendMsg(payload) {
    return chrome.runtime.sendMessage(payload).catch((err) => ({
      ok: false,
      error: (err && err.message) || '无法连接录制服务'
    }));
  }

  function showToast(text) {
    toastEl.textContent = text;
    toastEl.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.classList.add('hidden');
    }, 1800);
  }

  function getResponseError(res, fallback) {
    const error = res && typeof res.error === 'string' ? res.error.trim() : '';
    return error || fallback;
  }

  function normalizeStartPage(value) {
    const fallback = StepUtils.DEFAULT_PAGINATION.startPage;
    if (value == null || value === '') return fallback;
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.max(0, Math.trunc(number));
  }

  function ensureReplayableRequest(req, actionLabel) {
    if (req && req.url && NetworkUtils.isReplayableRequest(req)) return true;
    showToast(`请求不可重放（截断、文件/二进制或非法请求头），已阻止${actionLabel}`);
    return false;
  }

  function hasMaskedPlaceholders(req) {
    return [req.url, req.requestBody, ...Object.values(req.requestHeaders || {})].some(NetworkUtils.hasMaskedValue);
  }

  function detectRequestPageParam(req) {
    const query = Object.fromEntries(new URL(req.url).searchParams);
    const key = NetworkUtils.findPageKey(query);
    if (key) return { source: 'query', path: [key], value: query[key] };
    if (!req.requestBody) return null;
    const form = NetworkUtils.isUrlEncoded(req);
    try {
      const body = form ? Object.fromEntries(new URLSearchParams(req.requestBody)) : JSON.parse(req.requestBody);
      const path = NetworkUtils.findPagePath(body);
      if (!path) return null;
      return { source: form ? 'form' : 'json', path, value: path.reduce((obj, part) => obj[part], body) };
    } catch (_err) {
      return null;
    }
  }

  function describePageParam(pageInfo) {
    if (!pageInfo) return '';
    const sourceLabel = pageInfo.source === 'query' ? 'query' : pageInfo.source === 'form' ? '表单' : 'JSON';
    const pathLabel = pageInfo.path.join('.');
    return `（识别到 ${sourceLabel} ${pathLabel}=${String(pageInfo.value)}）`;
  }

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function prettyPreview(str) {
    if (!str) return '';
    const trimmed = str.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return JSON.stringify(JSON.parse(trimmed), null, 2);
      } catch (_err) {
        return str;
      }
    }
    return str;
  }

  async function copyText(text, okMsg) {
    try {
      await navigator.clipboard.writeText(text);
      showToast(okMsg || '已复制到剪贴板');
    } catch (_err) {
      showToast('复制失败，请手动选中复制');
    }
  }

  function initFormatSelect() {
    exportFormatSelect.innerHTML = '';
    Exporters.FORMATS.forEach((fmt) => {
      const opt = document.createElement('option');
      opt.value = fmt.id;
      opt.textContent = fmt.label;
      if (fmt.id === selectedFormat) opt.selected = true;
      exportFormatSelect.appendChild(opt);
    });
  }

  function renderHeader() {
    const { status, pickMode, pickTarget, steps, networkRequests, pagination } = currentState;
    const reqCount = Array.isArray(networkRequests) ? networkRequests.length : 0;

    statusDot.className = 'status-dot' + (status === 'recording' ? ' recording' : status === 'paused' ? ' paused' : '');
    stepBadge.textContent = `${steps.length} 步`;
    netBadge.textContent = `${reqCount} API`;
    tabNetwork.textContent = reqCount > 0 ? `网络抓包 (${reqCount})` : '网络抓包';

    startBtn.classList.toggle('hidden', status !== 'idle');
    pauseBtn.classList.toggle('hidden', status !== 'recording');
    resumeBtn.classList.toggle('hidden', status !== 'paused');
    stopBtn.classList.toggle('hidden', status === 'idle');

    const isExtractPick = Boolean(pickMode && pickTarget === 'extract');
    pickBtn.classList.toggle('active', isExtractPick);
    pickBtn.textContent = isExtractPick ? '◎ 标记中(退出)' : '◎ 标记采集';

    paginationToggleBtn.classList.toggle('active', Boolean(pagination && pagination.enabled));
    paginationToggleBtn.textContent = pagination && pagination.enabled ? '↻ 翻页已启' : '↻ 翻页循环';

    if (pickMode) {
      if (pickTarget === 'next_button') {
        statusText.textContent = '请点击网页中的「下一页」按钮';
      } else if (pickTarget === 'list_item') {
        statusText.textContent = '请点击网页中的一个列表卡片项';
      } else {
        statusText.textContent = '请在网页点击要采集的元素';
      }
    } else if (status === 'recording') {
      statusText.textContent = '正在录制操作与接口...';
    } else if (status === 'paused') {
      statusText.textContent = '录制已暂停';
    } else {
      statusText.textContent = steps.length > 0 || reqCount > 0 ? '已完成，可导出脚本' : '就绪';
    }
  }

  function renderSettings() {
    const s = currentState.settings || {};
    optCaptureNetwork.checked = s.captureNetwork !== false;
    optIgnoreStaticNetwork.checked = s.ignoreStaticNetwork !== false;
    optMaskPasswords.checked = s.maskPasswords !== false;
    optMergeClickBeforeFill.checked = s.mergeClickBeforeFill !== false;
    optRecordScroll.checked = Boolean(s.recordScroll);
    optShowFloatingHud.checked = s.showFloatingHud !== false;
  }

  function renderPagination() {
    const pg = Object.assign({}, StepUtils.DEFAULT_PAGINATION, currentState.pagination || {});
    const startPage = normalizeStartPage(pg.startPage);
    pgEnabled.checked = Boolean(pg.enabled);
    pgMode.value = pg.mode || 'next_button';
    pgStartPage.value = startPage;
    pgMaxPages.value = pg.maxPages || 5;
    pgWaitMs.value = pg.waitAfterPageMs || 1500;
    if (document.activeElement !== pgNextBtnSelector) {
      pgNextBtnSelector.value = (pg.nextButtonSelector && pg.nextButtonSelector.value) || '';
    }
    if (document.activeElement !== pgUrlTemplate) {
      pgUrlTemplate.value = pg.urlTemplate || '';
    }
    if (document.activeElement !== pgItemSelector) {
      pgItemSelector.value = (pg.itemSelector && pg.itemSelector.value) || '';
    }
    if (document.activeElement !== pgListenApi) {
      pgListenApi.value = pg.listenApiPattern || '';
    }
    pgOutputFormat.value = pg.outputFormat || 'json';

    pgNextBtnGroup.classList.toggle('hidden', pg.mode !== 'next_button');
    pgUrlTemplateGroup.classList.toggle('hidden', pg.mode !== 'url_param');

    pickNextBtn.classList.toggle('active', Boolean(currentState.pickMode && currentState.pickTarget === 'next_button'));
    pickNextBtn.textContent =
      currentState.pickMode && currentState.pickTarget === 'next_button' ? '◎ 点选中(ESC退出)' : '◎ 页面点选';

    pickListItemBtn.classList.toggle('active', Boolean(currentState.pickMode && currentState.pickTarget === 'list_item'));
    pickListItemBtn.textContent =
      currentState.pickMode && currentState.pickTarget === 'list_item' ? '◎ 点选中(ESC退出)' : '◎ 页面点选';

    const modeLabels = {
      next_button: '点击下一页',
      infinite_scroll: '下滑滚动加载',
      url_param: 'URL页码递增'
    };
    pgActiveBanner.classList.toggle('hidden', !pg.enabled);
    if (pg.enabled) {
      const apiHint = pg.listenApiPattern ? ` · 监听 ${pg.listenApiPattern}` : '';
      pgBannerText.textContent = `↻ 翻页循环: ${modeLabels[pg.mode] || pg.mode} · 起始页 ${startPage} · 最多 ${pg.maxPages} 页${apiHint}`;
    }
  }

  function getStepSubline(step) {
    if (step.type === 'goto' || step.type === 'new_tab') return step.url || '';
    if (step.type === 'api_capture') return `${step.method || 'GET'} ${step.urlPattern || step.url || ''}`;
    if (step.type === 'wait') return `等待 ${step.durationMs || 1000} 毫秒`;
    if (step.type === 'scroll') return `window.scrollTo(${step.x || 0}, ${step.y || 0})`;
    const sel = step.selector && step.selector.value ? `${step.selector.type}: ${step.selector.value}` : '';
    const frameTag = step.isTopFrame === false ? '[iframe] ' : '';
    return frameTag + sel;
  }

  function renderSteps() {
    const steps = currentState.steps || [];
    emptyState.classList.toggle('hidden', steps.length > 0);
    stepList.innerHTML = '';

    steps.forEach((step, idx) => {
      const card = document.createElement('div');
      const isExpanded = expandedStepId === step.id;
      card.className = 'step-card' + (isExpanded ? ' expanded' : '');

      const header = document.createElement('div');
      header.className = 'step-card-header';
      header.innerHTML = `
        <span class="step-index">${idx + 1}</span>
        <span class="step-type-pill type-${escapeHtml(step.type)}">${escapeHtml(step.type)}</span>
        <div class="step-main">
          <div class="step-summary">${escapeHtml(step.label || step.type)}</div>
          <div class="step-sub" title="${escapeHtml(getStepSubline(step))}">${escapeHtml(getStepSubline(step))}</div>
        </div>
        <div class="step-actions">
          ${step.selector && step.selector.value ? '<button class="mini-btn" data-action="locate" title="在页面中高亮定位元素">⌖</button>' : ''}
          <button class="mini-btn" data-action="up" title="上移" ${idx === 0 ? 'disabled' : ''}>↑</button>
          <button class="mini-btn" data-action="down" title="下移" ${idx === steps.length - 1 ? 'disabled' : ''}>↓</button>
          <button class="mini-btn danger" data-action="delete" title="删除步骤">✕</button>
        </div>
      `;

      header.addEventListener('mouseenter', () => {
        if (step.selector && step.selector.value) {
          sendMsg({ type: 'HIGHLIGHT_STEP', selector: step.selector, scrollIntoView: false });
        }
      });

      header.addEventListener('mouseleave', () => {
        sendMsg({ type: 'CLEAR_HIGHLIGHT' });
      });

      header.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-action]');
        if (btn) {
          e.stopPropagation();
          const action = btn.getAttribute('data-action');
          if (action === 'delete') {
            if (expandedStepId === step.id) expandedStepId = null;
            sendMsg({ type: 'DELETE_STEP', stepId: step.id });
          } else if (action === 'up' || action === 'down') {
            sendMsg({ type: 'MOVE_STEP', stepId: step.id, direction: action });
          } else if (action === 'locate' && step.selector && step.selector.value) {
            sendMsg({ type: 'HIGHLIGHT_STEP', selector: step.selector, scrollIntoView: true });
          }
          return;
        }
        expandedStepId = isExpanded ? null : step.id;
        renderSteps();
      });

      card.appendChild(header);
      if (isExpanded) {
        card.appendChild(buildStepEditor(step));
      }
      stepList.appendChild(card);
    });
  }

  function buildStepEditor(step) {
    const editor = document.createElement('div');
    editor.className = 'step-editor';

    const hasSelector = !['goto', 'new_tab', 'wait', 'scroll', 'api_capture'].includes(step.type);

    if (step.type === 'goto' || step.type === 'new_tab') {
      const group = document.createElement('div');
      group.className = 'field-group';
      group.innerHTML = `
        <label class="field-label">页面 URL</label>
        <input class="text-input mono" data-field="url" value="${escapeHtml(step.url || '')}" />
      `;
      editor.appendChild(group);
    }

    if (step.type === 'api_capture') {
      const group = document.createElement('div');
      group.className = 'field-group';
      group.innerHTML = `
        <label class="field-label">接口 URL 匹配关键词（路径或子串）</label>
        <input class="text-input mono" data-field="urlPattern" value="${escapeHtml(step.urlPattern || step.url || '')}" />
      `;
      editor.appendChild(group);
    }

    if (hasSelector) {
      const sel = step.selector || { type: 'css', value: '' };
      const group = document.createElement('div');
      group.className = 'field-group';
      group.innerHTML = `
        <label class="field-label">
          <span>定位器</span>
          <span>${step.isTopFrame === false ? 'iframe 内元素' : '主文档'}</span>
        </label>
        <div class="inline-row">
          <select class="select-input" style="width:82px;flex-shrink:0" data-field="selectorType">
            <option value="css" ${sel.type !== 'xpath' ? 'selected' : ''}>CSS</option>
            <option value="xpath" ${sel.type === 'xpath' ? 'selected' : ''}>XPath</option>
          </select>
          <input class="text-input mono" data-field="selectorValue" value="${escapeHtml(sel.value || '')}" />
        </div>
      `;
      editor.appendChild(group);

      if (Array.isArray(step.selectors) && step.selectors.length > 0) {
        const candGroup = document.createElement('div');
        candGroup.className = 'field-group';
        const label = document.createElement('div');
        label.className = 'field-label';
        label.textContent = '候选定位器（点击快速切换）';
        const chips = document.createElement('div');
        chips.className = 'candidate-chips';

        step.selectors.forEach((cand) => {
          const chip = document.createElement('button');
          chip.type = 'button';
          chip.className = 'chip' + (sel.type === cand.type && sel.value === cand.value ? ' selected' : '');
          chip.title = `${cand.type}: ${cand.value}`;
          chip.textContent = `[${cand.strategy}] ${cand.value}`;
          chip.addEventListener('click', () => {
            const typeInput = editor.querySelector('[data-field="selectorType"]');
            const valInput = editor.querySelector('[data-field="selectorValue"]');
            if (typeInput) typeInput.value = cand.type;
            if (valInput) valInput.value = cand.value;
            sendMsg({ type: 'HIGHLIGHT_STEP', selector: cand, scrollIntoView: true });
          });
          chips.appendChild(chip);
        });

        candGroup.appendChild(label);
        candGroup.appendChild(chips);
        editor.appendChild(candGroup);
      }
    }

    if (step.type === 'fill' || step.type === 'select') {
      const group = document.createElement('div');
      group.className = 'field-group';
      group.innerHTML = `
        <label class="field-label"><span>${step.type === 'fill' ? '输入内容' : '选项值 (value)'}</span></label>
        <input class="text-input" data-field="value" value="${escapeHtml(step.value || '')}"
          ${step.masked && currentState.settings.maskPasswords ? 'readonly' : ''} />
        ${step.masked && currentState.settings.maskPasswords ? '<span>回放时从环境变量 SITE_PASSWORD 读取密码</span>' : ''}
      `;
      editor.appendChild(group);
    }

    if (step.type === 'press') {
      const group = document.createElement('div');
      group.className = 'field-group';
      group.innerHTML = `
        <label class="field-label">按键名</label>
        <input class="text-input mono" data-field="key" value="${escapeHtml(step.key || 'Enter')}" />
      `;
      editor.appendChild(group);
    }

    if (step.type === 'wait') {
      const group = document.createElement('div');
      group.className = 'field-group';
      group.innerHTML = `
        <label class="field-label">等待时长 (毫秒)</label>
        <input class="text-input" type="number" min="100" step="100" data-field="durationMs" value="${Number(step.durationMs) || 1000}" />
      `;
      editor.appendChild(group);
    }

    if (step.type === 'extract') {
      const group = document.createElement('div');
      group.className = 'field-group';
      const attr = step.extractAttr || 'text';
      group.innerHTML = `
        <label class="field-label">采集字段名 & 提取属性</label>
        <div class="inline-row">
          <input class="text-input" data-field="fieldName" placeholder="如 title / price" value="${escapeHtml(step.fieldName || '')}" />
          <select class="select-input" style="width:110px;flex-shrink:0" data-field="extractAttr">
            <option value="text" ${attr === 'text' ? 'selected' : ''}>text (文本)</option>
            <option value="href" ${attr === 'href' ? 'selected' : ''}>href (链接)</option>
            <option value="src" ${attr === 'src' ? 'selected' : ''}>src (图片/源)</option>
            <option value="html" ${attr === 'html' ? 'selected' : ''}>html (源码)</option>
            <option value="value" ${attr === 'value' ? 'selected' : ''}>value (值)</option>
          </select>
        </div>
        <label class="setting-item" style="margin-top:4px">
          <input type="checkbox" data-field="extractMultiple" ${step.extractMultiple ? 'checked' : ''} />
          <span>提取匹配的全部列表元素（如商品列表 / 文章列表）</span>
        </label>
      `;
      editor.appendChild(group);
    }

    const footer = document.createElement('div');
    footer.className = 'editor-footer';
    footer.innerHTML = `
      ${step.type === 'click' && step.selector && step.selector.value ? '<button type="button" class="btn btn-ghost btn-sm" data-editor-action="set-next">设为翻页按钮</button>' : ''}
      <button type="button" class="btn btn-ghost btn-sm" data-editor-action="cancel">收起</button>
      <button type="button" class="btn btn-primary btn-sm" data-editor-action="save">保存修改</button>
    `;

    footer.addEventListener('click', async (e) => {
      const actionBtn = e.target.closest('button[data-editor-action]');
      if (!actionBtn) return;
      const action = actionBtn.getAttribute('data-editor-action');
      if (action === 'cancel') {
        expandedStepId = null;
        renderSteps();
        return;
      }
      if (action === 'set-next' && step.selector) {
        const res = await sendMsg({
          type: 'UPDATE_PAGINATION',
          pagination: {
            enabled: true,
            mode: 'next_button',
            nextButtonSelector: {
              ...step.selector,
              framePath: step.framePath,
              frameUrl: step.isTopFrame === false ? step.frameUrl : undefined
            }
          }
        });
        if (!res?.ok || !res.state) {
          showToast(getResponseError(res, '翻页按钮设置失败，请重试'));
          return;
        }
        currentState = res.state;
        renderAll({ force: true });
        paginationDrawer.classList.remove('hidden');
        showToast('已将该按钮设为翻页「下一页」按钮');
        return;
      }
      if (action === 'save') {
        const patch = {};
        const urlInput = editor.querySelector('[data-field="url"]');
        if (urlInput) patch.url = urlInput.value.trim();

        const urlPatternInput = editor.querySelector('[data-field="urlPattern"]');
        if (urlPatternInput) patch.urlPattern = urlPatternInput.value.trim();

        const selTypeInput = editor.querySelector('[data-field="selectorType"]');
        const selValInput = editor.querySelector('[data-field="selectorValue"]');
        if (selTypeInput && selValInput) {
          patch.selector = {
            type: selTypeInput.value,
            strategy: 'custom',
            value: selValInput.value.trim(),
            unique: true,
            score: 100
          };
        }

        const valInput = editor.querySelector('[data-field="value"]');
        if (valInput) patch.value = valInput.value;

        const keyInput = editor.querySelector('[data-field="key"]');
        if (keyInput) patch.key = keyInput.value.trim() || 'Enter';

        const durInput = editor.querySelector('[data-field="durationMs"]');
        if (durInput) patch.durationMs = Math.max(100, Number(durInput.value) || 1000);

        const fieldNameInput = editor.querySelector('[data-field="fieldName"]');
        if (fieldNameInput) patch.fieldName = fieldNameInput.value.trim() || 'field';

        const attrInput = editor.querySelector('[data-field="extractAttr"]');
        if (attrInput) patch.extractAttr = attrInput.value;

        const multiInput = editor.querySelector('[data-field="extractMultiple"]');
        if (multiInput) patch.extractMultiple = Boolean(multiInput.checked);

        actionBtn.disabled = true;
        const res = await sendMsg({ type: 'UPDATE_STEP', stepId: step.id, patch });
        actionBtn.disabled = false;
        if (!res?.ok || !res.state) {
          showToast(getResponseError(res, '步骤保存失败，请重试'));
          return;
        }
        if (expandedStepId === step.id) {
          currentState = res.state;
          expandedStepId = null;
          renderAll({ force: true });
        }
        showToast('步骤已更新');
      }
    });

    editor.appendChild(footer);
    return editor;
  }

  function renderNetwork() {
    const allReqs = Array.isArray(currentState.networkRequests) ? currentState.networkRequests : [];
    const query = (netSearchInput.value || '').trim().toLowerCase();
    const onlyJson = Boolean(netJsonOnly.checked);

    const filtered = allReqs
      .slice()
      .reverse()
      .filter((req) => {
        if (onlyJson && !req.isJson) return false;
        if (query && !req.url.toLowerCase().includes(query) && !(req.jsonSummary || '').toLowerCase().includes(query)) {
          return false;
        }
        return true;
      });

    netEmptyState.classList.toggle('hidden', filtered.length > 0);
    netList.innerHTML = '';

    filtered.forEach((req) => {
      const card = document.createElement('div');
      const isExpanded = expandedNetId === req.id;
      card.className = 'net-card' + (isExpanded ? ' expanded' : '');

      const statusOk = req.status >= 200 && req.status < 400;
      const header = document.createElement('div');
      header.className = 'net-card-header';
      header.innerHTML = `
        <span class="method-pill method-${escapeHtml(req.method)}">${escapeHtml(req.method)}</span>
        <div class="net-main">
          <div class="net-path" title="${escapeHtml(req.url)}">${escapeHtml(req.pathname || req.url)}</div>
          <div class="net-meta">
            <span class="status-pill ${statusOk ? 'status-ok' : 'status-err'}">${req.status || 'ERR'}</span>
            <span>${escapeHtml((req.kind || 'fetch').toUpperCase())}</span>
            <span>${req.durationMs || 0}ms</span>
            ${req.jsonSummary ? `<span class="json-tag">${escapeHtml(req.jsonSummary)}</span>` : ''}
          </div>
        </div>
        <div class="step-actions">
          <button class="mini-btn danger" data-net-action="delete" title="删除">✕</button>
        </div>
      `;

      header.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-net-action]');
        if (btn && btn.getAttribute('data-net-action') === 'delete') {
          e.stopPropagation();
          if (expandedNetId === req.id) expandedNetId = null;
          sendMsg({ type: 'DELETE_NETWORK_REQUEST', requestId: req.id });
          return;
        }
        expandedNetId = isExpanded ? null : req.id;
        renderNetwork();
      });

      card.appendChild(header);

      if (isExpanded) {
        const detail = document.createElement('div');
        detail.className = 'net-detail';

        const actionBar = document.createElement('div');
        actionBar.className = 'net-action-bar';
        actionBar.innerHTML = `
          <button type="button" class="btn btn-ghost btn-sm" data-act="curl">复制 cURL</button>
          <button type="button" class="btn btn-ghost btn-sm" data-act="pyreq">复制 requests</button>
          <button type="button" class="btn btn-primary btn-sm" data-act="add-step">+ 加入拦截步骤</button>
          <button type="button" class="btn btn-extract btn-sm" data-act="bind-pg">绑定为翻页接口</button>
        `;
        actionBar.addEventListener('click', async (e) => {
          const btn = e.target.closest('button[data-act]');
          if (!btn) return;
          const act = btn.getAttribute('data-act');
          if (act === 'curl') {
            if (!ensureReplayableRequest(req, '复制 cURL')) return;
            const curl = NetworkUtils.toCurl(req);
            if (!curl) {
              showToast('生成 cURL 失败');
              return;
            }
            await copyText(
              curl,
              hasMaskedPlaceholders(req)
                ? '已复制 cURL，请先设置命令中的环境变量'
                : '已复制 cURL 命令'
            );
          } else if (act === 'pyreq') {
            if (!ensureReplayableRequest(req, '复制 Python requests 代码')) return;
            const code = NetworkUtils.toPythonRequests(req);
            if (!code) {
              showToast('生成 Python requests 代码失败');
              return;
            }
            await copyText(
              code,
              hasMaskedPlaceholders(req)
                ? '请求含脱敏占位符，已复制 Python 代码（请设置必填环境变量）'
                : '已复制 Python requests 代码'
            );
          } else if (act === 'add-step') {
            const pattern = NetworkUtils.extractUrlPattern(req.url);
            const res = await sendMsg({
              type: 'ADD_MANUAL_STEP',
              step: {
                type: 'api_capture',
                method: req.method,
                url: req.url,
                urlPattern: pattern,
                timestamp: Date.now()
              }
            });
            if (!res?.ok || !res.state) {
              showToast(getResponseError(res, '添加接口拦截步骤失败，请重试'));
              return;
            }
            currentState = res.state;
            renderAll();
            showToast(`已添加接口拦截步骤: ${pattern}`);
          } else if (act === 'bind-pg') {
            if (!ensureReplayableRequest(req, '绑定为翻页接口')) return;
            const pattern = NetworkUtils.extractUrlPattern(req.url);
            const pageInfo = detectRequestPageParam(req);
            const paginationPatch = {
              enabled: true,
              listenApiPattern: pattern,
              boundRequestId: req.id
            };
            if (pageInfo && pageInfo.value != null) {
              const detectedPage = Number(pageInfo.value);
              if (detectedPage === 0) {
                paginationPatch.startPage = 0;
              } else if (detectedPage >= 1 && normalizeStartPage(currentState.pagination?.startPage) === 0) {
                paginationPatch.startPage = 1;
              }
            }
            const res = await sendMsg({
              type: 'UPDATE_PAGINATION',
              pagination: paginationPatch
            });
            if (!res?.ok || !res.state) {
              showToast(getResponseError(res, '翻页接口绑定失败，请重试'));
              return;
            }
            currentState = res.state;
            renderAll({ force: true });
            showToast(`已绑定翻页监听接口: ${pattern}${describePageParam(pageInfo)}`);
          }
        });
        detail.appendChild(actionBar);

        const urlGroup = document.createElement('div');
        urlGroup.className = 'field-group';
        urlGroup.innerHTML = `
          <div class="field-label"><span>完整 URL</span><span>${escapeHtml(req.host || '')}</span></div>
          <pre class="net-code">${escapeHtml(req.url)}</pre>
        `;
        detail.appendChild(urlGroup);

        if (req.requestHeaders && Object.keys(req.requestHeaders).length > 0) {
          const hGroup = document.createElement('div');
          hGroup.className = 'field-group';
          hGroup.innerHTML = `
            <div class="field-label">请求头 (Headers)</div>
            <pre class="net-code">${escapeHtml(JSON.stringify(req.requestHeaders, null, 2))}</pre>
          `;
          detail.appendChild(hGroup);
        }

        if (req.requestBody) {
          const bGroup = document.createElement('div');
          bGroup.className = 'field-group';
          bGroup.innerHTML = `
            <div class="field-label">请求体 (Body)${req.bodyTruncated ? ' · 已截断' : ''}</div>
            <pre class="net-code">${escapeHtml(prettyPreview(req.requestBody))}</pre>
          `;
          detail.appendChild(bGroup);
        }

        const rGroup = document.createElement('div');
        rGroup.className = 'field-group';
        rGroup.innerHTML = `
          <div class="field-label"><span>响应预览${req.responseTruncated ? ' · 已截断' : ''}</span><span>${escapeHtml(req.responseContentType || '')}</span></div>
          <pre class="net-code">${escapeHtml(prettyPreview(req.responseBodyPreview || '(空响应体)'))}</pre>
        `;
        detail.appendChild(rGroup);

        card.appendChild(detail);
      }

      netList.appendChild(card);
    });
  }

  function renderExport() {
    const steps = currentState.steps || [];
    const reqs = currentState.networkRequests || [];
    const pagination = currentState.pagination || {};
    const code = Exporters.exportSteps(steps, selectedFormat, {
      startUrl: currentState.startUrl || currentState.activeTabUrl,
      networkRequests: reqs,
      pagination
    });
    const fmt = Exporters.FORMATS.find((f) => f.id === selectedFormat) || Exporters.FORMATS[0];
    const pgTag = pagination.enabled ? ` · 含翻页循环(${pagination.maxPages}页)` : '';
    exportMeta.textContent = `${fmt.label} · ${steps.length} 步 · ${reqs.length} 接口${pgTag}`;
    codePreview.textContent = code;
  }

  function renderAll(options) {
    const force = Boolean(options && options.force);
    renderHeader();
    renderSettings();
    renderPagination();

    if (activeTab === 'steps') {
      const sig = computeStepsSig(currentState.steps);
      if (force || (sig !== lastStepsSig && !isEditingStepInline())) {
        renderSteps();
        lastStepsSig = sig;
      }
    } else if (activeTab === 'network') {
      const sig = computeNetSig(currentState.networkRequests);
      if (force || (sig !== lastNetSig && !hasSelectionInNetCode())) {
        const prevScroll = networkPanel.scrollTop;
        renderNetwork();
        networkPanel.scrollTop = prevScroll;
        lastNetSig = sig;
      }
    } else {
      renderExport();
    }
  }

  function switchTab(tab) {
    activeTab = tab;
    tabSteps.classList.toggle('active', tab === 'steps');
    tabNetwork.classList.toggle('active', tab === 'network');
    tabExport.classList.toggle('active', tab === 'export');
    stepsPanel.classList.toggle('hidden', tab !== 'steps');
    networkPanel.classList.toggle('hidden', tab !== 'network');
    exportPanel.classList.toggle('hidden', tab !== 'export');
    renderAll({ force: true });
  }

  function paginationSelector(value, previous) {
    if (!value) return null;
    if (previous?.value === value) return previous;
    const type = value.startsWith('/') || value.startsWith('(') ? 'xpath' : 'css';
    return { type, value };
  }

  async function pushPaginationUpdate() {
    const seq = ++paginationUpdateSeq;
    const nextVal = pgNextBtnSelector.value.trim();
    const itemVal = pgItemSelector.value.trim();
    const res = await sendMsg({
      type: 'UPDATE_PAGINATION',
      pagination: {
        enabled: pgEnabled.checked,
        mode: pgMode.value,
        startPage: normalizeStartPage(pgStartPage.value),
        maxPages: Math.min(500, Math.max(1, Math.trunc(Number(pgMaxPages.value) || 5))),
        waitAfterPageMs: Math.max(100, Math.trunc(Number(pgWaitMs.value) || 1500)),
        nextButtonSelector: paginationSelector(nextVal, currentState.pagination.nextButtonSelector),
        itemSelector: paginationSelector(itemVal, currentState.pagination.itemSelector),
        urlTemplate: pgUrlTemplate.value.trim(),
        listenApiPattern: pgListenApi.value.trim(),
        outputFormat: pgOutputFormat.value
      }
    });
    if (seq !== paginationUpdateSeq) return;
    if (!res?.ok || !res.state) {
      renderPagination();
      showToast(getResponseError(res, '翻页设置保存失败，请重试'));
      return;
    }
    currentState = res.state;
    renderAll();
  }

  // Event Bindings
  startBtn.addEventListener('click', async () => {
    startBtn.disabled = true;
    const res = await sendMsg({ type: 'START_RECORDING' });
    startBtn.disabled = false;
    if (!res?.ok || !res.state) {
      showToast(getResponseError(res, '开始录制失败，请确认当前标签页支持录制'));
      return;
    }
    currentState = res.state;
    renderAll({ force: true });
    showToast('已开始录制');
  });

  pauseBtn.addEventListener('click', async () => {
    const res = await sendMsg({ type: 'PAUSE_RECORDING' });
    if (!res?.ok || !res.state) {
      showToast(getResponseError(res, '暂停录制失败，请重试'));
      return;
    }
    currentState = res.state;
    renderAll();
    showToast(res.warning ? `已暂停录制（${res.warning}）` : '已暂停录制');
  });

  resumeBtn.addEventListener('click', async () => {
    const res = await sendMsg({ type: 'RESUME_RECORDING' });
    if (!res?.ok || !res.state) {
      showToast(getResponseError(res, '继续录制失败，请重试'));
      return;
    }
    currentState = res.state;
    renderAll();
    showToast('已继续录制');
  });

  stopBtn.addEventListener('click', async () => {
    const res = await sendMsg({ type: 'STOP_RECORDING' });
    if (!res?.ok || !res.state) {
      showToast(getResponseError(res, '停止录制失败，请重试'));
      return;
    }
    currentState = res.state;
    renderAll();
    showToast(res.warning ? `已停止录制（${res.warning}）` : '已停止录制，可切换到导出脚本');
  });

  pickBtn.addEventListener('click', async () => {
    const res = await sendMsg({ type: 'TOGGLE_PICK_MODE', pickTarget: 'extract' });
    if (!res?.ok || !res.state) {
      showToast(getResponseError(res, '切换标记采集模式失败，请重试'));
      return;
    }
    currentState = res.state;
    renderAll();
  });

  pickNextBtn.addEventListener('click', async () => {
    const res = await sendMsg({ type: 'TOGGLE_PICK_MODE', pickTarget: 'next_button' });
    if (!res?.ok || !res.state) {
      showToast(getResponseError(res, '选择下一页按钮失败，请重试'));
      return;
    }
    currentState = res.state;
    renderAll();
  });

  pickListItemBtn.addEventListener('click', async () => {
    const res = await sendMsg({ type: 'TOGGLE_PICK_MODE', pickTarget: 'list_item' });
    if (!res?.ok || !res.state) {
      showToast(getResponseError(res, '选择列表项失败，请重试'));
      return;
    }
    currentState = res.state;
    renderAll();
  });

  addWaitBtn.addEventListener('click', async () => {
    const res = await sendMsg({
      type: 'ADD_MANUAL_STEP',
      step: { type: 'wait', durationMs: 2000, timestamp: Date.now() }
    });
    if (!res?.ok || !res.state) {
      showToast(getResponseError(res, '插入等待步骤失败，请重试'));
      return;
    }
    currentState = res.state;
    renderAll();
    showToast('已插入 2000ms 等待');
  });

  paginationToggleBtn.addEventListener('click', () => {
    settingsDrawer.classList.add('hidden');
    settingsToggleBtn.classList.remove('active');
    paginationDrawer.classList.toggle('hidden');
  });

  closePaginationBtn.addEventListener('click', () => {
    paginationDrawer.classList.add('hidden');
  });

  editPaginationBannerBtn.addEventListener('click', () => {
    paginationDrawer.classList.remove('hidden');
  });

  [pgEnabled, pgMode, pgStartPage, pgMaxPages, pgWaitMs, pgOutputFormat].forEach((el) => {
    el.addEventListener('change', pushPaginationUpdate);
  });
  [pgNextBtnSelector, pgUrlTemplate, pgItemSelector, pgListenApi].forEach((el) => {
    el.addEventListener('change', pushPaginationUpdate);
  });

  clearBtn.addEventListener('click', async () => {
    if (!currentState.steps || currentState.steps.length === 0) return;
    expandedStepId = null;
    const res = await sendMsg({ type: 'CLEAR_STEPS' });
    if (!res?.ok || !res.state) {
      showToast(getResponseError(res, '清空操作步骤失败，请重试'));
      return;
    }
    currentState = res.state;
    renderAll({ force: true });
    showToast('已清空操作步骤');
  });

  clearNetBtn.addEventListener('click', async () => {
    expandedNetId = null;
    const res = await sendMsg({ type: 'CLEAR_NETWORK' });
    if (!res?.ok || !res.state) {
      showToast(getResponseError(res, '清空抓包列表失败，请重试'));
      return;
    }
    currentState = res.state;
    renderAll({ force: true });
    showToast('已清空抓包列表');
  });

  netSearchInput.addEventListener('input', renderNetwork);
  netJsonOnly.addEventListener('change', renderNetwork);

  settingsToggleBtn.addEventListener('click', () => {
    paginationDrawer.classList.add('hidden');
    const isHidden = settingsDrawer.classList.toggle('hidden');
    settingsToggleBtn.classList.toggle('active', !isHidden);
  });

  async function pushSettingsUpdate() {
    const seq = ++settingsUpdateSeq;
    const res = await sendMsg({
      type: 'UPDATE_SETTINGS',
      settings: {
        captureNetwork: optCaptureNetwork.checked,
        ignoreStaticNetwork: optIgnoreStaticNetwork.checked,
        maskPasswords: optMaskPasswords.checked,
        mergeClickBeforeFill: optMergeClickBeforeFill.checked,
        recordScroll: optRecordScroll.checked,
        showFloatingHud: optShowFloatingHud.checked
      }
    });
    if (seq !== settingsUpdateSeq) return;
    if (!res?.ok || !res.state) {
      renderSettings();
      showToast(getResponseError(res, '录制设置保存失败，请重试'));
      return;
    }
    currentState = res.state;
    renderAll({ force: true });
    showToast('录制设置已保存');
  }

  [
    optCaptureNetwork,
    optIgnoreStaticNetwork,
    optMaskPasswords,
    optMergeClickBeforeFill,
    optRecordScroll,
    optShowFloatingHud
  ].forEach((el) => {
    el.addEventListener('change', pushSettingsUpdate);
  });

  tabSteps.addEventListener('click', () => switchTab('steps'));
  tabNetwork.addEventListener('click', () => switchTab('network'));
  tabExport.addEventListener('click', () => switchTab('export'));

  exportFormatSelect.addEventListener('change', () => {
    selectedFormat = exportFormatSelect.value;
    renderExport();
  });

  copyCodeBtn.addEventListener('click', () => {
    copyText(codePreview.textContent || '', '已复制脚本到剪贴板');
  });

  downloadCodeBtn.addEventListener('click', () => {
    const text = codePreview.textContent || '';
    const fmt = Exporters.FORMATS.find((f) => f.id === selectedFormat) || Exporters.FORMATS[0];
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const filename = `crawler_script_${stamp}.${fmt.ext}`;
    const blob = new Blob([text], { type: `${fmt.mime};charset=utf-8` });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast(`已下载 ${filename}`);
  });

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === 'PANEL_SAVE_ERROR') showToast(`抓包保存失败，${message.error}`);
    if (message && message.type === 'PANEL_STATE_UPDATE' && message.state) {
      const maskingChanged = currentState.settings.maskPasswords !== message.state.settings.maskPasswords;
      currentState = message.state;
      renderAll({ force: maskingChanged });
    }
  });

  initFormatSelect();
  sendMsg({ type: 'GET_STATE' }).then((res) => {
    if (!res?.ok || !res.state) {
      showToast(getResponseError(res, '读取录制状态失败'));
      return;
    }
    currentState = res.state;
    renderAll({ force: true });
  });
})();
