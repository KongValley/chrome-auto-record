(function () {
  'use strict';

  if (window.__CRAWLER_AUTO_RECORD_LOADED__) {
    return;
  }
  window.__CRAWLER_AUTO_RECORD_LOADED__ = true;

  const Selector = globalThis.AutoRecordSelector;
  if (!Selector) {
    return;
  }

  const IS_TOP_FRAME = (() => {
    try {
      return window === window.top;
    } catch (_e) {
      return false;
    }
  })();

  const HOST_ID = '__crawler-auto-record-root__';
  const BRIDGE_SOURCE = '__CRAWLER_AUTO_RECORD_BRIDGE__';
  const CONTROL_KEYS = new Set(['Enter', 'Escape', 'Tab', 'ArrowDown', 'ArrowUp']);

  let state = {
    status: 'idle', // 'idle' | 'recording' | 'paused'
    pickMode: false,
    pickTarget: 'extract', // 'extract' | 'next_button' | 'list_item'
    stepCount: 0,
    extractCount: 0,
    networkCount: 0,
    settings: {
      recordScroll: false,
      maskPasswords: true,
      mergeClickBeforeFill: true,
      showFloatingHud: true,
      autoExtractAttribute: 'text',
      captureNetwork: true,
      ignoreStaticNetwork: true
    }
  };

  function getTargetOrigin() {
    try {
      if (window.location && window.location.origin && window.location.origin !== 'null') {
        return window.location.origin;
      }
    } catch (_err) {
      // ignore
    }
    return '*';
  }

  function syncNetworkBridge() {
    const enabled =
      state.status === 'recording' &&
      (!state.settings || state.settings.captureNetwork !== false);
    try {
      window.postMessage(
        {
          source: BRIDGE_SOURCE,
          type: 'SET_NET_CAPTURE',
          enabled,
          ignoreStaticNetwork: state.settings?.ignoreStaticNetwork !== false
        },
        getTargetOrigin()
      );
    } catch (_err) {
      // ignore
    }
  }

  function isValidCapturedPayload(payload) {
    if (!payload || typeof payload !== 'object') return false;
    if (typeof payload.url !== 'string' || payload.url.length === 0 || payload.url.length > 4096) return false;
    if (payload.kind !== 'fetch' && payload.kind !== 'xhr') return false;
    if (typeof payload.method !== 'string' || payload.method.length > 16) return false;
    return true;
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.source !== BRIDGE_SOURCE) return;
    if (msg.type === 'NET_CAPTURED' && isValidCapturedPayload(msg.payload)) {
      if (state.status !== 'recording') return;
      if (state.settings && state.settings.captureNetwork === false) return;
      safeSendMessage({
        type: 'RECORD_NETWORK',
        request: {
          kind: msg.payload.kind,
          method: msg.payload.method,
          url: msg.payload.url,
          pageUrl: typeof msg.payload.pageUrl === 'string' ? msg.payload.pageUrl.slice(0, 2048) : window.location.href,
          requestHeaders: msg.payload.requestHeaders && typeof msg.payload.requestHeaders === 'object' ? msg.payload.requestHeaders : {},
          requestBody: typeof msg.payload.requestBody === 'string' ? msg.payload.requestBody.slice(0, 4100) : '',
          status: Number(msg.payload.status) || 0,
          responseContentType: typeof msg.payload.responseContentType === 'string' ? msg.payload.responseContentType.slice(0, 256) : '',
          responseBodyPreview: typeof msg.payload.responseBodyPreview === 'string' ? msg.payload.responseBodyPreview.slice(0, 2600) : '',
          responseSize: Number(msg.payload.responseSize) || 0,
          durationMs: Number(msg.payload.durationMs) || 0,
          timestamp: Number(msg.payload.timestamp) || Date.now()
        }
      });
    }
  });

  let isComposing = false;
  let pendingInput = null;
  let scrollTimer = null;
  let highlightTimer = null;
  let lastHoveredPickEl = null;

  // Shadow DOM UI references
  let uiHost = null;
  let shadowRoot = null;
  let hudEl = null;
  let hoverBoxEl = null;
  let hoverTooltipEl = null;
  let highlightBoxEl = null;
  let toastEl = null;
  let toastTimer = null;

  function isOwnUiEvent(event) {
    if (!uiHost) return false;
    if (event.target === uiHost) return true;
    if (typeof event.composedPath === 'function') {
      const path = event.composedPath();
      if (path.includes(uiHost)) return true;
    }
    let node = event.target;
    while (node) {
      if (node === uiHost || (node.getAttribute && node.getAttribute('data-auto-record-ignore') === 'true')) {
        return true;
      }
      node = node.parentNode;
    }
    return false;
  }

  function safeSendMessage(payload) {
    try {
      if (chrome && chrome.runtime && chrome.runtime.id) {
        return chrome.runtime.sendMessage(payload).catch(() => {});
      }
    } catch (_err) {
      // Extension context may be invalidated on reload
    }
    return Promise.resolve();
  }

  function ensureUiRoot() {
    if (uiHost && document.documentElement.contains(uiHost)) {
      return;
    }
    uiHost = document.createElement('div');
    uiHost.id = HOST_ID;
    uiHost.setAttribute('data-auto-record-ignore', 'true');
    uiHost.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
    shadowRoot = uiHost.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif; }
      .ar-box {
        position: fixed;
        pointer-events: none;
        display: none;
        border-radius: 4px;
        transition: all 0.06s ease-out;
      }
      .ar-hover-box {
        border: 2px solid #10b981;
        background: rgba(16, 185, 129, 0.14);
        box-shadow: 0 0 0 1px rgba(16, 185, 129, 0.4);
      }
      .ar-highlight-box {
        border: 2px solid #6366f1;
        background: rgba(99, 102, 241, 0.18);
        box-shadow: 0 0 12px rgba(99, 102, 241, 0.45);
      }
      .ar-tooltip {
        position: fixed;
        display: none;
        pointer-events: none;
        max-width: 380px;
        padding: 5px 9px;
        border-radius: 6px;
        background: rgba(15, 23, 42, 0.94);
        color: #f8fafc;
        font-size: 11px;
        line-height: 1.4;
        box-shadow: 0 6px 18px rgba(0, 0, 0, 0.35);
        border: 1px solid rgba(16, 185, 129, 0.55);
        word-break: break-all;
      }
      .ar-tooltip .ar-tag { color: #34d399; font-weight: 600; margin-right: 4px; }
      .ar-tooltip .ar-sel { color: #cbd5e1; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
      .ar-tooltip .ar-hint { color: #94a3b8; font-size: 10px; margin-top: 2px; }
      .ar-hud {
        position: fixed;
        right: 18px;
        bottom: 18px;
        display: none;
        align-items: center;
        gap: 8px;
        padding: 7px 12px;
        border-radius: 999px;
        background: rgba(15, 23, 42, 0.92);
        color: #f8fafc;
        font-size: 12px;
        box-shadow: 0 8px 28px rgba(0, 0, 0, 0.35);
        border: 1px solid rgba(148, 163, 184, 0.28);
        backdrop-filter: blur(8px);
        pointer-events: auto;
        user-select: none;
      }
      .ar-hud.visible { display: flex; }
      .ar-dot {
        width: 9px;
        height: 9px;
        border-radius: 50%;
        background: #ef4444;
        box-shadow: 0 0 8px #ef4444;
        animation: ar-pulse 1.2s infinite;
      }
      .ar-dot.paused {
        background: #f59e0b;
        box-shadow: none;
        animation: none;
      }
      @keyframes ar-pulse {
        0%, 100% { opacity: 1; transform: scale(1); }
        50% { opacity: 0.45; transform: scale(0.82); }
      }
      .ar-count {
        font-weight: 600;
        color: #e2e8f0;
        padding-right: 4px;
        border-right: 1px solid rgba(148, 163, 184, 0.28);
      }
      .ar-btn {
        border: none;
        background: rgba(255, 255, 255, 0.1);
        color: #f1f5f9;
        padding: 4px 9px;
        border-radius: 999px;
        font-size: 11px;
        cursor: pointer;
        transition: background 0.15s;
      }
      .ar-btn:hover { background: rgba(255, 255, 255, 0.2); }
      .ar-btn.active { background: #10b981; color: #052e16; font-weight: 600; }
      .ar-btn.danger { background: rgba(239, 68, 68, 0.85); color: #fff; }
      .ar-btn.danger:hover { background: #ef4444; }
      .ar-toast {
        position: fixed;
        left: 50%;
        top: 18px;
        transform: translateX(-50%);
        display: none;
        padding: 7px 14px;
        border-radius: 8px;
        background: rgba(15, 23, 42, 0.94);
        color: #34d399;
        font-size: 12px;
        font-weight: 500;
        border: 1px solid rgba(16, 185, 129, 0.45);
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.3);
        pointer-events: none;
      }
    `;

    hoverBoxEl = document.createElement('div');
    hoverBoxEl.className = 'ar-box ar-hover-box';

    highlightBoxEl = document.createElement('div');
    highlightBoxEl.className = 'ar-box ar-highlight-box';

    hoverTooltipEl = document.createElement('div');
    hoverTooltipEl.className = 'ar-tooltip';

    toastEl = document.createElement('div');
    toastEl.className = 'ar-toast';

    shadowRoot.appendChild(style);
    shadowRoot.appendChild(hoverBoxEl);
    shadowRoot.appendChild(highlightBoxEl);
    shadowRoot.appendChild(hoverTooltipEl);
    shadowRoot.appendChild(toastEl);

    if (IS_TOP_FRAME) {
      hudEl = document.createElement('div');
      hudEl.className = 'ar-hud';
      hudEl.innerHTML = `
        <span class="ar-dot" data-role="dot"></span>
        <span class="ar-count" data-role="count">REC 0</span>
        <button class="ar-btn" data-action="pick" title="点击页面任意元素标记为爬虫采集字段">标记采集</button>
        <button class="ar-btn" data-action="pause">暂停</button>
        <button class="ar-btn danger" data-action="stop">停止</button>
      `;
      hudEl.addEventListener('click', (e) => {
        e.stopPropagation();
        const btn = e.target.closest('button[data-action]');
        if (!btn) return;
        const action = btn.getAttribute('data-action');
        if (action === 'pick') {
          safeSendMessage({ type: 'TOGGLE_PICK_MODE' });
        } else if (action === 'pause') {
          safeSendMessage({ type: state.status === 'paused' ? 'RESUME_RECORDING' : 'PAUSE_RECORDING' });
        } else if (action === 'stop') {
          flushPendingInput();
          safeSendMessage({ type: 'STOP_RECORDING' });
        }
      });
      shadowRoot.appendChild(hudEl);
    }

    (document.body || document.documentElement).appendChild(uiHost);
  }

  function showToast(text) {
    ensureUiRoot();
    if (!toastEl) return;
    toastEl.textContent = text;
    toastEl.style.display = 'block';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (toastEl) toastEl.style.display = 'none';
    }, 1800);
  }

  function updateHud() {
    if (!IS_TOP_FRAME) return;
    const shouldShow =
      (state.status === 'recording' || state.status === 'paused') &&
      state.settings &&
      state.settings.showFloatingHud !== false;

    if (!shouldShow) {
      if (hudEl) hudEl.classList.remove('visible');
      return;
    }

    ensureUiRoot();
    if (!hudEl) return;
    hudEl.classList.add('visible');

    const dot = hudEl.querySelector('[data-role="dot"]');
    const count = hudEl.querySelector('[data-role="count"]');
    const pickBtn = hudEl.querySelector('[data-action="pick"]');
    const pauseBtn = hudEl.querySelector('[data-action="pause"]');

    if (dot) {
      dot.classList.toggle('paused', state.status === 'paused');
    }
    if (count) {
      const prefix = state.status === 'paused' ? '已暂停' : 'REC';
      const netPart = state.networkCount > 0 ? ` · ${state.networkCount} API` : '';
      count.textContent = `${prefix} · ${state.stepCount || 0} 步${netPart}`;
    }
    if (pickBtn) {
      pickBtn.classList.toggle('active', Boolean(state.pickMode));
      if (!state.pickMode) {
        pickBtn.textContent = '标记采集';
      } else if (state.pickTarget === 'next_button') {
        pickBtn.textContent = '点选下一页(ESC)';
      } else if (state.pickTarget === 'list_item') {
        pickBtn.textContent = '点选列表项(ESC)';
      } else {
        pickBtn.textContent = '正在标记(ESC)';
      }
    }
    if (pauseBtn) {
      pauseBtn.textContent = state.status === 'paused' ? '继续' : '暂停';
    }
  }

  function hidePickOverlay() {
    if (hoverBoxEl) hoverBoxEl.style.display = 'none';
    if (hoverTooltipEl) hoverTooltipEl.style.display = 'none';
    lastHoveredPickEl = null;
  }

  function positionBox(boxEl, rect) {
    boxEl.style.display = 'block';
    boxEl.style.left = `${Math.max(0, rect.left - 2)}px`;
    boxEl.style.top = `${Math.max(0, rect.top - 2)}px`;
    boxEl.style.width = `${Math.max(4, rect.width + 4)}px`;
    boxEl.style.height = `${Math.max(4, rect.height + 4)}px`;
  }

  function highlightElementBySelector(selectorObj, scrollIntoView) {
    clearHighlight();
    const el = Selector.queryBySelector(selectorObj, document);
    if (!el || typeof el.getBoundingClientRect !== 'function') {
      return false;
    }
    ensureUiRoot();
    if (scrollIntoView && typeof el.scrollIntoView === 'function') {
      try {
        el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
      } catch (_err) {
        try {
          el.scrollIntoView({ block: 'center', inline: 'nearest' });
        } catch (_e2) {
          // ignore
        }
      }
    }
    const rect = el.getBoundingClientRect();
    positionBox(highlightBoxEl, rect);
    clearTimeout(highlightTimer);
    highlightTimer = setTimeout(clearHighlight, 2500);
    return true;
  }

  function clearHighlight() {
    clearTimeout(highlightTimer);
    if (highlightBoxEl) {
      highlightBoxEl.style.display = 'none';
    }
  }

  function isTextInputElement(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.isContentEditable) return true;
    const tag = (el.tagName || '').toUpperCase();
    if (tag === 'TEXTAREA') return true;
    if (tag === 'INPUT') {
      const type = (el.type || 'text').toLowerCase();
      return !['checkbox', 'radio', 'file', 'button', 'submit', 'reset', 'image', 'hidden'].includes(type);
    }
    return false;
  }

  function getTextInputValue(el) {
    if (!el) return '';
    if (el.isContentEditable) {
      return el.innerText || el.textContent || '';
    }
    return el.value != null ? String(el.value) : '';
  }

  function buildBaseStep(type, el, extra) {
    const selectorData = el ? Selector.buildSelectorCandidates(el, document) : { primary: null, candidates: [] };
    const elementInfo = el ? Selector.extractElementInfo(el, window) : {};
    return Object.assign(
      {
        type,
        url: window.location.href,
        pageTitle: document.title || '',
        selector: selectorData.primary,
        selectors: selectorData.candidates,
        element: elementInfo,
        isTopFrame: IS_TOP_FRAME,
        frameUrl: window.location.href,
        timestamp: Date.now()
      },
      extra || {}
    );
  }

  function emitStep(step) {
    safeSendMessage({
      type: 'RECORD_STEP',
      step
    });
  }

  function flushPendingInput() {
    if (!pendingInput) return;
    clearTimeout(pendingInput.timer);
    const data = pendingInput;
    pendingInput = null;

    if (state.status !== 'recording') return;
    const value = data.el && document.contains(data.el) ? getTextInputValue(data.el) : data.value;
    const step = {
      type: 'fill',
      url: data.url,
      pageTitle: data.pageTitle,
      selector: data.selectorData.primary,
      selectors: data.selectorData.candidates,
      element: data.elementInfo,
      value,
      isTopFrame: IS_TOP_FRAME,
      frameUrl: data.url,
      timestamp: Date.now()
    };
    emitStep(step);
  }

  function handlePickHover(event) {
    if (!state.pickMode || isOwnUiEvent(event)) return;
    const target = event.target;
    if (!target || target.nodeType !== 1 || target === lastHoveredPickEl) return;
    lastHoveredPickEl = target;

    ensureUiRoot();
    const rect = target.getBoundingClientRect();
    positionBox(hoverBoxEl, rect);

    let primarySelValue = '';
    let hintText = '点击标记为采集字段';
    if (state.pickTarget === 'list_item') {
      const listMatch = Selector.buildListSelector(target, document);
      primarySelValue = listMatch.selector.value;
      hintText = `点击设为列表项容器（当前页匹配 ${listMatch.matchCount} 项）`;
    } else {
      const selData = Selector.buildSelectorCandidates(target, document);
      primarySelValue = selData.primary.value;
      if (state.pickTarget === 'next_button') {
        hintText = '点击设为「下一页」翻页按钮';
      }
    }
    const info = Selector.extractElementInfo(target, window);
    const previewText = info.text ? ` · "${info.text.slice(0, 32)}"` : '';
    hoverTooltipEl.innerHTML = `
      <div><span class="ar-tag">&lt;${info.tagName}&gt;</span><span class="ar-sel">${escapeHtml(primarySelValue)}</span></div>
      <div class="ar-hint">${escapeHtml(hintText)}${escapeHtml(previewText)}</div>
    `;
    hoverTooltipEl.style.display = 'block';

    const tipRect = hoverTooltipEl.getBoundingClientRect();
    let left = Math.max(8, Math.min(rect.left, window.innerWidth - tipRect.width - 8));
    let top = rect.top - tipRect.height - 8;
    if (top < 8) {
      top = Math.min(window.innerHeight - tipRect.height - 8, rect.bottom + 8);
    }
    hoverTooltipEl.style.left = `${left}px`;
    hoverTooltipEl.style.top = `${top}px`;
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function detectDefaultExtractAttr(el) {
    const tag = (el.tagName || '').toLowerCase();
    const configured = (state.settings && state.settings.autoExtractAttribute) || 'text';
    if (tag === 'img') return 'src';
    if (tag === 'a' && !Selector.getElementText(el)) return 'href';
    return configured;
  }

  function getExtractSampleValue(el, attr) {
    if (!el) return '';
    if (attr === 'text') return Selector.cleanText(el.innerText || el.textContent || '', 160);
    if (attr === 'html') return Selector.cleanText(el.innerHTML || '', 160);
    return Selector.cleanText((el.getAttribute && el.getAttribute(attr)) || '', 160);
  }

  function handlePickClick(event) {
    if (!state.pickMode || isOwnUiEvent(event)) return false;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();

    let target = event.target;
    if (!target || target.nodeType !== 1) return true;
    const tag = (target.tagName || '').toUpperCase();
    if (['PATH', 'SVG', 'USE', 'G'].includes(tag) && target.parentElement) {
      target = Selector.resolveInteractiveTarget(target);
    }

    if (state.pickTarget === 'next_button') {
      const interactive = Selector.resolveInteractiveTarget(target);
      const selData = Selector.buildSelectorCandidates(interactive, document);
      safeSendMessage({
        type: 'PICK_TARGET_SELECTED',
        pickTarget: 'next_button',
        selector: selData.primary,
        candidates: selData.candidates,
        element: Selector.extractElementInfo(interactive, window)
      });
      showToast(`已设置「下一页」按钮: ${selData.primary.value}`);
      return true;
    }

    if (state.pickTarget === 'list_item') {
      const listRes = Selector.buildListSelector(target, document);
      safeSendMessage({
        type: 'PICK_TARGET_SELECTED',
        pickTarget: 'list_item',
        selector: listRes.selector,
        matchCount: listRes.matchCount,
        element: Selector.extractElementInfo(target, window)
      });
      showToast(`已设置列表项容器: ${listRes.selector.value} (匹配 ${listRes.matchCount} 项)`);
      return true;
    }

    const attr = detectDefaultExtractAttr(target);
    const info = Selector.extractElementInfo(target, window);
    const fieldName = Selector.suggestExtractFieldName(info, state.extractCount || 0);
    const sampleValue = getExtractSampleValue(target, attr);

    const step = buildBaseStep('extract', target, {
      fieldName,
      extractAttr: attr,
      extractMultiple: false,
      sampleValue
    });
    emitStep(step);
    showToast(`已标记采集字段: ${fieldName} (${attr})`);
    return true;
  }

  // Event Listeners (Capture Phase)
  document.addEventListener(
    'mousemove',
    (event) => {
      if (state.pickMode) {
        handlePickHover(event);
      }
    },
    true
  );

  document.addEventListener(
    'click',
    (event) => {
      if (isOwnUiEvent(event)) return;
      if (state.pickMode) {
        handlePickClick(event);
        return;
      }
      if (state.status !== 'recording') return;
      if (!event.isTrusted || event.button !== 0) return;

      const rawTarget = event.target;
      if (!rawTarget || rawTarget.nodeType !== 1) return;
      if ((rawTarget.tagName || '').toUpperCase() === 'OPTION') return;

      const target = Selector.resolveInteractiveTarget(rawTarget);
      if (pendingInput && pendingInput.el !== target) {
        flushPendingInput();
      }

      emitStep(buildBaseStep('click', target));
    },
    true
  );

  document.addEventListener(
    'dblclick',
    (event) => {
      if (isOwnUiEvent(event) || state.pickMode || state.status !== 'recording') return;
      if (!event.isTrusted) return;
      const rawTarget = event.target;
      if (!rawTarget || rawTarget.nodeType !== 1) return;
      const target = Selector.resolveInteractiveTarget(rawTarget);
      emitStep(buildBaseStep('dblclick', target));
    },
    true
  );

  document.addEventListener(
    'compositionstart',
    () => {
      isComposing = true;
    },
    true
  );

  document.addEventListener(
    'compositionend',
    (event) => {
      isComposing = false;
      if (state.status !== 'recording' || isOwnUiEvent(event)) return;
      const target = event.target;
      if (isTextInputElement(target)) {
        scheduleInputCapture(target);
      }
    },
    true
  );

  function scheduleInputCapture(el) {
    if (pendingInput && pendingInput.el !== el) {
      flushPendingInput();
    }
    const selectorData =
      pendingInput && pendingInput.el === el
        ? pendingInput.selectorData
        : Selector.buildSelectorCandidates(el, document);
    const elementInfo =
      pendingInput && pendingInput.el === el
        ? pendingInput.elementInfo
        : Selector.extractElementInfo(el, window);

    if (pendingInput) {
      clearTimeout(pendingInput.timer);
    }

    pendingInput = {
      el,
      selectorData,
      elementInfo,
      url: window.location.href,
      pageTitle: document.title || '',
      value: getTextInputValue(el),
      timer: setTimeout(() => {
        if (!isComposing) {
          flushPendingInput();
        }
      }, 450)
    };
  }

  document.addEventListener(
    'input',
    (event) => {
      if (isOwnUiEvent(event) || state.pickMode || state.status !== 'recording') return;
      if (!event.isTrusted) return;
      const target = event.target;
      if (!isTextInputElement(target)) return;
      if (isComposing) return;
      scheduleInputCapture(target);
    },
    true
  );

  document.addEventListener(
    'change',
    (event) => {
      if (isOwnUiEvent(event) || state.pickMode || state.status !== 'recording') return;
      if (!event.isTrusted) return;
      const target = event.target;
      if (!target || target.nodeType !== 1) return;

      const tag = (target.tagName || '').toUpperCase();
      if (tag === 'SELECT') {
        flushPendingInput();
        const selectedOption = target.options && target.selectedIndex >= 0 ? target.options[target.selectedIndex] : null;
        emitStep(
          buildBaseStep('select', target, {
            value: target.value,
            optionText: selectedOption ? Selector.cleanText(selectedOption.text) : ''
          })
        );
        return;
      }

      if (tag === 'INPUT') {
        const type = (target.type || 'text').toLowerCase();
        if (type === 'checkbox' || type === 'radio') {
          flushPendingInput();
          emitStep(
            buildBaseStep('check', target, {
              checked: Boolean(target.checked),
              value: target.value
            })
          );
          return;
        }
        if (type === 'file') {
          flushPendingInput();
          const files = target.files ? Array.from(target.files).map((f) => f.name) : [];
          emitStep(buildBaseStep('upload', target, { files }));
          return;
        }
      }

      if (isTextInputElement(target)) {
        if (!pendingInput || pendingInput.el !== target) {
          scheduleInputCapture(target);
        }
        flushPendingInput();
      }
    },
    true
  );

  document.addEventListener(
    'blur',
    (event) => {
      if (pendingInput && pendingInput.el === event.target) {
        flushPendingInput();
      }
    },
    true
  );

  document.addEventListener(
    'keydown',
    (event) => {
      if (isOwnUiEvent(event)) return;
      if (event.key === 'Escape' && state.pickMode) {
        event.preventDefault();
        event.stopPropagation();
        safeSendMessage({ type: 'SET_PICK_MODE', enabled: false });
        return;
      }
      if (state.pickMode || state.status !== 'recording') return;
      if (!event.isTrusted || event.isComposing || isComposing) return;
      if (!CONTROL_KEYS.has(event.key)) return;

      flushPendingInput();
      const target = event.target && event.target.nodeType === 1 ? event.target : null;
      emitStep(
        buildBaseStep('press', target, {
          key: event.key
        })
      );
    },
    true
  );

  window.addEventListener(
    'scroll',
    () => {
      if (state.status !== 'recording' || !state.settings || !state.settings.recordScroll) return;
      if (!IS_TOP_FRAME) return;
      clearTimeout(scrollTimer);
      scrollTimer = setTimeout(() => {
        emitStep({
          type: 'scroll',
          url: window.location.href,
          pageTitle: document.title || '',
          x: Math.round(window.scrollX || 0),
          y: Math.round(window.scrollY || 0),
          isTopFrame: true,
          frameUrl: window.location.href,
          timestamp: Date.now()
        });
      }, 450);
    },
    { passive: true }
  );

  window.addEventListener('beforeunload', () => {
    flushPendingInput();
  });

  window.addEventListener('pagehide', () => {
    flushPendingInput();
  });

  if (chrome && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (!message || !message.type) return;

      switch (message.type) {
        case 'STATE_UPDATE':
          state = Object.assign({}, state, message.state || {});
          if (!state.pickMode) {
            hidePickOverlay();
          }
          syncNetworkBridge();
          updateHud();
          sendResponse({ ok: true });
          break;
        case 'HIGHLIGHT_SELECTOR': {
          const matched = highlightElementBySelector(message.selector, Boolean(message.scrollIntoView));
          sendResponse({ ok: true, matched });
          break;
        }
        case 'CLEAR_HIGHLIGHT':
          clearHighlight();
          sendResponse({ ok: true });
          break;
        case 'FLUSH_PENDING':
          flushPendingInput();
          sendResponse({ ok: true });
          break;
        default:
          break;
      }
    });
  }

  // Initial sync with background service worker
  safeSendMessage({ type: 'GET_STATE' }).then((res) => {
    if (res && res.state) {
      state = Object.assign({}, state, res.state);
      syncNetworkBridge();
      updateHud();
    } else {
      syncNetworkBridge();
    }
  });
})();
