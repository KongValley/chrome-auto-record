(function (root, factory) {
  const network = typeof module === 'object' && module.exports ? require('./network-utils.js') : root.AutoRecordNetworkUtils;
  const api = factory(network);
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  root.AutoRecordStepUtils = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (network) {
  'use strict';

  const DEFAULT_SETTINGS = {
    recordScroll: false,
    maskPasswords: true,
    mergeClickBeforeFill: true,
    showFloatingHud: true,
    autoExtractAttribute: 'text',
    captureNetwork: true,
    ignoreStaticNetwork: true
  };

  const DEFAULT_PAGINATION = {
    enabled: false,
    mode: 'next_button', // 'next_button' | 'infinite_scroll' | 'url_param'
    nextButtonSelector: null,
    itemSelector: null,
    urlTemplate: '',
    startPage: 1,
    maxPages: 5,
    waitAfterPageMs: 1500,
    listenApiPattern: '',
    boundRequestId: null,
    outputFormat: 'json' // 'json' | 'csv' | 'console'
  };

  function generateStepId() {
    return 'step_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
  }

  function sameSelector(a, b) {
    if (!a || !b) return false;
    return a.type === b.type && a.value === b.value;
  }

  function sameTarget(stepA, stepB) {
    if (!stepA || !stepB) return false;
    if (stepA.frameUrl !== stepB.frameUrl) return false;
    if ((stepA.isTopFrame === false) !== (stepB.isTopFrame === false)) return false;
    if (JSON.stringify(stepA.framePath || []) !== JSON.stringify(stepB.framePath || [])) return false;
    return sameSelector(stepA.selector, stepB.selector);
  }

  function looksLikePasswordSelector(selector) {
    if (!selector || selector.type !== 'css' || !selector.value) return false;
    return /\[\s*type\s*=\s*["']?password["']?\s*(?:i\s*)?\]/i.test(selector.value);
  }

  function sanitizeStep(rawStep, settings) {
    const opts = Object.assign({}, DEFAULT_SETTINGS, settings || {});
    const step = Object.assign(
      {
        id: generateStepId(),
        timestamp: Date.now(),
        type: 'click',
        url: '',
        pageTitle: '',
        selector: null,
        selectors: [],
        element: {},
        value: '',
        label: '',
        frameUrl: '',
        isTopFrame: true
      },
      rawStep || {}
    );

    const info = { ...step.element };
    if (!Array.isArray(step.selectors)) step.selectors = [];
    const sensitive = step.isSensitive || step.masked || info.isPassword ||
      /^password$/i.test(info.inputType) || /^password$/i.test(info.type) ||
      looksLikePasswordSelector(step.selector) || step.selectors.some(looksLikePasswordSelector);
    if (sensitive) step.isSensitive = true;

    if (opts.maskPasswords) {
      step.url = network.sanitizeUrl(step.url);
      step.frameUrl = network.sanitizeUrl(step.frameUrl);
      step.pageTitle = network.sanitizeUrl(step.pageTitle);
      for (const key of ['href', 'src', 'frameUrl']) {
        if (info[key]) info[key] = network.sanitizeUrl(info[key]);
      }
      if (step.urlPattern) step.urlPattern = network.sanitizeUrl(step.urlPattern);
      if (step.extractAttr === 'href' || step.extractAttr === 'src') {
        step.sampleValue = network.sanitizeUrl(step.sampleValue);
      }
      if (sensitive) {
        delete info.value;
        delete info.text;
        if (step.sampleValue) step.sampleValue = '{{PASSWORD}}';
        if (step.type === 'fill') {
          step.masked = true;
          step.value = '{{PASSWORD}}';
        }
      }
      step.element = info;
      // A recorded link selector may contain a token even if its URL field is masked.
      const safeSelector = (selector) => !selector || network.sanitizeUrl(selector.value) === selector.value;
      step.selectors = step.selectors.filter(safeSelector);
      if (!safeSelector(step.selector)) step.selector = step.selectors?.[0] || null;
      if (sensitive || ['goto', 'new_tab', 'api_capture'].includes(step.type) || !safeSelector(rawStep?.selector)) {
        step.label = '';
      }
    }
    if (!step.label) step.label = buildStepSummary(step);

    return step;
  }

  function buildStepSummary(step) {
    const info = step.element || {};
    const targetName =
      info.ariaLabel ||
      info.placeholder ||
      info.text ||
      info.name ||
      (step.selector && step.selector.value) ||
      info.tagName ||
      '元素';

    switch (step.type) {
      case 'goto':
        return `访问页面 ${step.url || ''}`.trim();
      case 'click':
        return `点击 ${targetName}`;
      case 'dblclick':
        return `双击 ${targetName}`;
      case 'fill':
        return `输入 "${step.masked ? '******' : (step.value || '')}" 到 ${targetName}`;
      case 'select':
        return `选择 "${step.optionText || step.value || ''}" (${targetName})`;
      case 'check':
        return `${step.checked ? '勾选' : '取消勾选'} ${targetName}`;
      case 'press':
        return `按键 ${step.key || ''}${step.selector && step.selector.value ? ` (${targetName})` : ''}`;
      case 'upload':
        return `上传文件 ${(step.files || []).join(', ') || '(未选择)'}`;
      case 'scroll':
        return `滚动到 (${step.x || 0}, ${step.y || 0})`;
      case 'extract':
        return `采集 [${step.fieldName || 'field'}] (${step.extractAttr || 'text'})`;
      case 'api_capture':
        return `拦截接口 [${step.method || 'GET'}] ${step.urlPattern || step.url || ''}`.trim();
      case 'wait':
        return `等待 ${step.durationMs || 1000}ms`;
      case 'new_tab':
        return `切换到新标签页 ${step.url || ''}`.trim();
      default:
        return `${step.type} ${targetName}`;
    }
  }

  /**
   * Append a new step into an existing step list with smart coalescing:
   * - Consecutive `goto` to the exact same URL are deduplicated.
   * - Consecutive `fill` on the exact same element replaces the previous `fill` value.
   * - Consecutive `scroll` on the same page/target replaces the previous scroll position.
   * - Optional: if a `click` on an input is immediately followed by `fill` on the exact same input,
   *   remove the redundant focusing click (cleaner crawler scripts).
   * - Consecutive `click` + `dblclick` on the same element within 600ms collapses into `dblclick`.
   */
  function appendStep(steps, rawStep, settings) {
    const opts = Object.assign({}, DEFAULT_SETTINGS, settings || {});
    const next = Array.isArray(steps) ? steps.slice() : [];
    const step = sanitizeStep(rawStep, opts);
    const last = next.length > 0 ? next[next.length - 1] : null;

    if (step.type === 'goto') {
      if (!step.url || step.url.startsWith('chrome://') || step.url.startsWith('chrome-extension://')) {
        return next;
      }
      if (last && last.type === 'goto' && last.url === step.url) {
        return next;
      }
      if (last && last.type === 'new_tab' && last.url === step.url) {
        return next;
      }
    }

    if (step.type === 'fill' && last) {
      if (last.type === 'fill' && sameTarget(last, step)) {
        const sensitive = Boolean(last.isSensitive || step.isSensitive || last.masked || step.masked);
        const merged = Object.assign({}, last, {
          value: sensitive && opts.maskPasswords ? '{{PASSWORD}}' : step.value,
          masked: Boolean((sensitive && opts.maskPasswords) || step.masked),
          isSensitive: sensitive,
          timestamp: step.timestamp
        });
        merged.label = buildStepSummary(merged);
        next[next.length - 1] = sanitizeStep(merged, opts);
        return next;
      }
      if (opts.mergeClickBeforeFill && last.type === 'click' && sameTarget(last, step)) {
        next.pop();
      }
    }

    if (step.type === 'check' && last && last.type === 'click' && sameTarget(last, step)) {
      if (Math.abs((step.timestamp || 0) - (last.timestamp || 0)) < 500) {
        next.pop();
      }
    }

    if (step.type === 'select' && last && last.type === 'click' && sameTarget(last, step)) {
      next.pop();
    }

    if (step.type === 'dblclick' && last && last.type === 'click' && sameTarget(last, step)) {
      if (Math.abs((step.timestamp || 0) - (last.timestamp || 0)) < 600) {
        next.pop();
        const prev = next.length > 0 ? next[next.length - 1] : null;
        if (prev && prev.type === 'click' && sameTarget(prev, step) && Math.abs((step.timestamp || 0) - (prev.timestamp || 0)) < 600) {
          next.pop();
        }
      }
    }

    if (step.type === 'scroll' && last && last.type === 'scroll' && last.url === step.url && last.frameUrl === step.frameUrl) {
      const merged = Object.assign({}, last, {
        x: step.x,
        y: step.y,
        timestamp: step.timestamp
      });
      merged.label = buildStepSummary(merged);
      next[next.length - 1] = merged;
      return next;
    }

    next.push(step);
    return next;
  }

  return {
    DEFAULT_SETTINGS,
    DEFAULT_PAGINATION,
    generateStepId,
    sameSelector,
    sameTarget,
    sanitizeStep,
    buildStepSummary,
    appendStep
  };
});
