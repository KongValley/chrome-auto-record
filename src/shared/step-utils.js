(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  root.AutoRecordStepUtils = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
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
    return sameSelector(stepA.selector, stepB.selector);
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

    if (step.element && step.element.isPassword) {
      step.isSensitive = true;
      if (opts.maskPasswords && step.type === 'fill') {
        step.masked = true;
        step.value = '{{PASSWORD}}';
      }
    }

    if (!step.label) {
      step.label = buildStepSummary(step);
    }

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
        const merged = Object.assign({}, last, {
          value: step.value,
          masked: step.masked,
          isSensitive: step.isSensitive,
          timestamp: step.timestamp
        });
        merged.label = buildStepSummary(merged);
        next[next.length - 1] = merged;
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
      if (Math.abs((step.timestamp || 0) - (last.timestamp || 0)) < 1500) {
        next.pop();
      }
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

    if (step.type === 'scroll' && last && last.type === 'scroll' && last.url === step.url && sameTarget(last, step)) {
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
