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
  const CONNECT_EVENT = '__crawler_auto_record_connect__';
  const CONTROL_KEYS = new Set(['Enter', 'Escape', 'Tab', 'ArrowDown', 'ArrowUp']);

  let state = {
    status: 'idle', // 'idle' | 'recording' | 'paused'
    pickMode: false,
    pickTarget: 'extract', // 'extract' | 'next_button' | 'list_item'
    stepCount: 0,
    extractCount: 0,
    extractFieldNames: [],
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

  const channel = new MessageChannel();
  window.dispatchEvent(new MessageEvent(CONNECT_EVENT, { ports: [channel.port2] }));
  let bridgeRevision = 0;
  let previousRecordingId;
  let previousEnabled;

  function syncNetworkBridge() {
    const enabled = state.status === 'recording' && state.settings.captureNetwork !== false;
    if (previousRecordingId !== state.recordingId || previousEnabled !== enabled) bridgeRevision++;
    previousRecordingId = state.recordingId;
    previousEnabled = enabled;
    channel.port1.postMessage({
      enabled,
      revision: bridgeRevision,
      ignoreStaticNetwork: state.settings.ignoreStaticNetwork !== false
    });
  }

  channel.port1.onmessage = ({ data: request }) => {
    if (request && request.probe != null) {
      if (chrome && chrome.runtime && chrome.runtime.id) {
        channel.port1.postMessage({ probeAck: request.probe });
      } else {
        channel.port1.postMessage({ disconnect: true });
        channel.port1.close();
      }
      return;
    }
    if (state.status !== 'recording' || state.settings.captureNetwork === false) return;
    if (request?.revision !== bridgeRevision || !['fetch', 'xhr'].includes(request.kind)) return;
    if (typeof request.url !== 'string' || request.url.length > 8192 || !/^https?:\/\//i.test(request.url)) return;
    if (typeof request.method !== 'string' || request.method.length > 32) return;
    const headers = request.requestHeaders;
    if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return;
    const entries = Object.entries(headers);
    if (entries.length > 80 || entries.some(([key, value]) =>
      key.length > 256 || typeof value !== 'string' || value.length > 4096)) return;
    const bounded = (value, limit) => typeof value === 'string' ? value.slice(0, limit) : '';
    safeSendMessage({
      type: 'RECORD_NETWORK',
      recordingId: state.recordingId,
      request: {
        kind: request.kind,
        method: request.method,
        url: request.url,
        pageUrl: bounded(request.pageUrl, 8192),
        requestHeaders: headers,
        requestBody: bounded(request.requestBody, 4001),
        bodyKind: bounded(request.bodyKind, 20),
        bodyTruncated: !!request.bodyTruncated || request.requestBody?.length > 4000,
        status: Number(request.status) || 0,
        responseContentType: bounded(request.responseContentType, 256),
        responseBodyPreview: bounded(request.responseBodyPreview, 2501),
        responseTruncated: !!request.responseTruncated || request.responseBodyPreview?.length > 2500,
        responseSize: Number(request.responseSize) || 0,
        durationMs: Number(request.durationMs) || 0,
        timestamp: Number(request.timestamp) || Date.now()
      }
    });
  };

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
        if (!e.isTrusted) return;
        e.stopPropagation();
        const btn = e.target.closest('button[data-action]');
        if (!btn) return;
        const action = btn.getAttribute('data-action');
        if (action === 'pick') {
          safeSendMessage({ type: 'TOGGLE_PICK_MODE' });
        } else if (action === 'pause') {
          safeSendMessage({ type: state.status === 'paused' ? 'RESUME_RECORDING' : 'PAUSE_RECORDING' });
        } else if (action === 'stop') {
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
    if (!document.documentElement) {
      document.addEventListener('DOMContentLoaded', updateHud, { once: true });
      return;
    }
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

  function isFileInputElement(el) {
    if (!el || el.nodeType !== 1) return false;
    return (el.tagName || '').toUpperCase() === 'INPUT' && String(el.type || '').toLowerCase() === 'file';
  }

  function getTextInputValue(el) {
    if (!el) return '';
    if (el.isContentEditable) {
      return el.innerText || el.textContent || '';
    }
    return el.value != null ? String(el.value) : '';
  }

  function getFramePath() {
    if (IS_TOP_FRAME) return [];
    const path = [];
    let current = window;
    try {
      while (current !== current.top) {
        const frame = current.frameElement;
        if (!frame) return null;
        path.unshift(Selector.buildUniqueCssPath(frame, frame.ownerDocument));
        current = current.parent;
      }
      return path;
    } catch (_err) {
      return null;
    }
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
        framePath: getFramePath(),
        frameUrl: window.location.href,
        timestamp: Date.now()
      },
      extra || {}
    );
  }

  function emitStep(step) {
    return safeSendMessage({
      type: 'RECORD_STEP',
      recordingId: state.recordingId,
      step
    });
  }

  function flushPendingInput() {
    if (!pendingInput) return Promise.resolve({ ok: true });
    clearTimeout(pendingInput.timer);
    const data = pendingInput;
    pendingInput = null;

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
      framePath: getFramePath(),
      frameUrl: data.url,
      timestamp: Date.now()
    };
    return emitStep(step);
  }

  function resolvePickTarget(target) {
    if (state.pickTarget === 'list_item') return Selector.resolveListItem(target);
    if (state.pickTarget === 'next_button' || /^(path|svg|use|g)$/i.test(target?.tagName)) {
      return Selector.resolveInteractiveTarget(target);
    }
    return target;
  }

  function handlePickHover(event) {
    if (!state.pickMode || isOwnUiEvent(event)) return;
    const target = resolvePickTarget(event.target);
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

  function makeUniqueExtractFieldName(baseName) {
    const base = String(baseName || '').trim() || 'field';
    const usedNames = new Set(
      Array.isArray(state.extractFieldNames)
        ? state.extractFieldNames.map((name) => String(name || '').trim()).filter(Boolean)
        : []
    );
    if (!usedNames.has(base)) return base;
    let suffix = 2;
    while (usedNames.has(`${base}_${suffix}`)) suffix += 1;
    return `${base}_${suffix}`;
  }

  function handlePickClick(event) {
    if (!state.pickMode || isOwnUiEvent(event)) return false;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();

    const target = resolvePickTarget(event.target);
    if (!target || target.nodeType !== 1) return true;

    if (state.pickTarget === 'next_button') {
      const interactive = Selector.resolveInteractiveTarget(target);
      const selData = Selector.buildSelectorCandidates(interactive, document);
      safeSendMessage({
        type: 'PICK_TARGET_SELECTED',
        pickTarget: 'next_button',
        selector: { ...selData.primary, framePath: getFramePath(), frameUrl: IS_TOP_FRAME ? undefined : location.href },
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
        selector: { ...listRes.selector, framePath: getFramePath(), frameUrl: IS_TOP_FRAME ? undefined : location.href },
        matchCount: listRes.matchCount,
        element: Selector.extractElementInfo(target, window)
      });
      showToast(`已设置列表项容器: ${listRes.selector.value} (匹配 ${listRes.matchCount} 项)`);
      return true;
    }

    const attr = detectDefaultExtractAttr(target);
    const info = Selector.extractElementInfo(target, window);
    const fieldName = makeUniqueExtractFieldName(
      Selector.suggestExtractFieldName(info, state.extractCount || 0)
    );
    const sampleValue = getExtractSampleValue(target, attr);

    const step = buildBaseStep('extract', target, {
      fieldName,
      extractAttr: attr,
      extractMultiple: false,
      sampleValue
    });
    if (!Array.isArray(state.extractFieldNames)) state.extractFieldNames = [];
    state.extractFieldNames.push(fieldName);
    state.extractCount = (state.extractCount || 0) + 1;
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
      if (!event.isTrusted || isOwnUiEvent(event)) return;
      if (state.pickMode) {
        handlePickClick(event);
        return;
      }
      if (state.status !== 'recording') return;
      if (event.button !== 0) return;

      const rawTarget = event.target;
      if (!rawTarget || rawTarget.nodeType !== 1) return;
      if ((rawTarget.tagName || '').toUpperCase() === 'OPTION') return;

      const target = Selector.resolveInteractiveTarget(rawTarget);
      if (pendingInput && pendingInput.el !== target) {
        flushPendingInput();
      }
      if (isFileInputElement(rawTarget) || isFileInputElement(target)) return;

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
      if (isFileInputElement(rawTarget) || isFileInputElement(target)) return;
      emitStep(buildBaseStep('dblclick', target));
    },
    true
  );

  document.addEventListener(
    'compositionstart',
    (event) => {
      if (!event.isTrusted) return;
      isComposing = true;
    },
    true
  );

  document.addEventListener(
    'compositionend',
    (event) => {
      if (!event.isTrusted) return;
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
        if (isFileInputElement(target)) {
          flushPendingInput();
          const files = target.files ? Array.from(target.files).map((f) => f.name) : [];
          emitStep(buildBaseStep('upload', target, { files }));
          return;
        }
      }

      // A delayed change on blur can belong to an earlier recording.
      if (pendingInput?.el === target) {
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
      if (!event.isTrusted || isOwnUiEvent(event)) return;
      if (event.key === 'Escape' && state.pickMode) {
        event.preventDefault();
        event.stopPropagation();
        state.pickMode = false;
        state.pickTarget = 'extract';
        hidePickOverlay();
        updateHud();
        safeSendMessage({ type: 'SET_PICK_MODE', enabled: false });
        return;
      }
      if (state.pickMode || state.status !== 'recording') return;
      if (event.isComposing || isComposing) return;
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
          if (message.state?.recordingId !== state.recordingId || message.state?.status !== 'recording') {
            clearTimeout(scrollTimer);
            clearTimeout(pendingInput?.timer);
            pendingInput = null;
            isComposing = false;
          }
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
          flushPendingInput().then(
            (result) => sendResponse(result || { ok: false, error: '输入步骤保存失败' }),
            (error) => sendResponse({ ok: false, error: String(error) })
          );
          return true;
        default:
          break;
      }
    });
  }

  // Initial sync with background service worker
  safeSendMessage({ type: 'GET_STATE' }).then((res) => {
    if (bridgeRevision > 0) return;
    if (res && res.state) {
      state = Object.assign({}, state, res.state);
      syncNetworkBridge();
      updateHud();
    } else {
      syncNetworkBridge();
    }
  });
})();
