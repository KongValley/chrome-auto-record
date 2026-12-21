(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  root.AutoRecordSelector = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const TEST_ATTRS = ['data-testid', 'data-test', 'data-cy', 'data-qa', 'data-automation-id'];
  const INTERACTIVE_TAGS = new Set(['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY', 'OPTION']);
  const INTERACTIVE_ROLES = new Set([
    'button',
    'link',
    'tab',
    'menuitem',
    'checkbox',
    'radio',
    'switch',
    'option',
    'combobox',
    'textbox',
    'searchbox'
  ]);
  const VOLATILE_CLASS_PATTERNS = [
    /^active$/i,
    /^focus(ed)?$/i,
    /^hover(ed)?$/i,
    /^selected$/i,
    /^open$/i,
    /^show$/i,
    /^visible$/i,
    /^hidden$/i,
    /^disabled$/i,
    /^is-/,
    /^has-/,
    /^js-/,
    /^ng-/,
    /^css-[a-z0-9]{5,}$/i,
    /^sc-[a-zA-Z0-9]{5,}$/,
    /^jsx-\d+$/,
    /__[a-zA-Z0-9_-]{5,}$/,
    /^[a-z]{1,3}-[a-f0-9]{6,}$/i,
    /\[.*\]/,
    /:/
  ];

  const DYNAMIC_ID_PATTERNS = [
    /^[0-9]+$/,
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    /^[0-9a-f]{12,}$/i,
    /^:r[0-9a-z]+:$/i,
    /^radix-/i,
    /^react-select-\d+/i,
    /^el-id-\d+/i,
    /^mui-\d+/i,
    /^ember\d+$/i,
    /^rc_select_\d+/i,
    /^headlessui-/i,
    /^__next/,
    /\d{5,}/
  ];

  function escapeCssIdent(value) {
    const str = String(value);
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      return CSS.escape(str);
    }
    return str.replace(/([^\w-])/g, '\\$1').replace(/^(\d)/, '\\3$1 ');
  }

  function escapeCssAttrValue(value) {
    return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '\\D ').replace(/\n/g, '\\A ');
  }

  function escapeXPathString(str) {
    const value = String(str);
    if (!value.includes('"')) {
      return `"${value}"`;
    }
    if (!value.includes("'")) {
      return `'${value}'`;
    }
    const parts = value.split('"').map((part) => `"${part}"`);
    return `concat(${parts.join(', \'"\', ')})`;
  }

  function isDynamicId(id) {
    if (!id || typeof id !== 'string') return true;
    const trimmed = id.trim();
    if (!trimmed || trimmed.length > 64) return true;
    return DYNAMIC_ID_PATTERNS.some((re) => re.test(trimmed));
  }

  function isVolatileClass(cls) {
    if (!cls || typeof cls !== 'string') return true;
    const trimmed = cls.trim();
    if (!trimmed || trimmed.length > 48) return true;
    return VOLATILE_CLASS_PATTERNS.some((re) => re.test(trimmed));
  }

  function getStableClasses(el) {
    if (!el || !el.classList) return [];
    const result = [];
    for (let i = 0; i < el.classList.length; i += 1) {
      const cls = el.classList[i];
      if (!isVolatileClass(cls)) {
        result.push(cls);
      }
    }
    return result;
  }

  function cleanText(raw, maxLen = 120) {
    if (!raw) return '';
    const normalized = String(raw).replace(/\s+/g, ' ').trim();
    if (normalized.length <= maxLen) return normalized;
    return normalized.slice(0, maxLen) + '…';
  }

  function getElementText(el) {
    if (!el) return '';
    const tag = (el.tagName || '').toUpperCase();
    if (tag === 'INPUT') {
      const type = (el.type || 'text').toLowerCase();
      if (['button', 'submit', 'reset'].includes(type)) {
        return cleanText(el.value || el.getAttribute('aria-label') || '');
      }
      return cleanText(el.getAttribute('aria-label') || el.placeholder || '');
    }
    return cleanText(el.innerText || el.textContent || '');
  }

  function isUniqueCss(selector, doc) {
    if (!selector || !doc || typeof doc.querySelectorAll !== 'function') return false;
    try {
      return doc.querySelectorAll(selector).length === 1;
    } catch (_err) {
      return false;
    }
  }

  function isUniqueXPath(xpath, doc) {
    if (!xpath || !doc || typeof doc.evaluate !== 'function') return false;
    try {
      const result = doc.evaluate(
        xpath,
        doc,
        null,
        typeof XPathResult !== 'undefined' ? XPathResult.ORDERED_NODE_SNAPSHOT_TYPE : 7,
        null
      );
      return result.snapshotLength === 1;
    } catch (_err) {
      return false;
    }
  }

  function resolveInteractiveTarget(el) {
    if (!el || el.nodeType !== 1) return el;
    let current = el;
    let depth = 0;
    while (current && current.nodeType === 1 && depth < 6) {
      const tag = (current.tagName || '').toUpperCase();
      if (tag === 'BODY' || tag === 'HTML') break;
      const role = (current.getAttribute && current.getAttribute('role') || '').toLowerCase();
      if (INTERACTIVE_TAGS.has(tag) || INTERACTIVE_ROLES.has(role) || current.isContentEditable) {
        return current;
      }
      if (tag === 'LABEL' && current.control) {
        return current.control;
      }
      current = current.parentElement;
      depth += 1;
    }
    return el;
  }

  function getNthOfTypeIndex(el) {
    if (!el || !el.parentElement) return 1;
    const tag = (el.tagName || '').toLowerCase();
    let index = 1;
    let sibling = el.previousElementSibling;
    while (sibling) {
      if ((sibling.tagName || '').toLowerCase() === tag) {
        index += 1;
      }
      sibling = sibling.previousElementSibling;
    }
    return index;
  }

  function hasSameTagSiblings(el) {
    if (!el || !el.parentElement) return false;
    const tag = (el.tagName || '').toLowerCase();
    const children = el.parentElement.children || [];
    let count = 0;
    for (let i = 0; i < children.length; i += 1) {
      if ((children[i].tagName || '').toLowerCase() === tag) {
        count += 1;
        if (count > 1) return true;
      }
    }
    return false;
  }

  function buildCssSegment(el) {
    const tag = (el.tagName || '').toLowerCase();
    if (!tag || tag === 'html' || tag === 'body') return tag;

    const id = el.getAttribute ? el.getAttribute('id') : el.id;
    if (id && !isDynamicId(id)) {
      return `#${escapeCssIdent(id)}`;
    }

    for (let i = 0; i < TEST_ATTRS.length; i += 1) {
      const attr = TEST_ATTRS[i];
      const val = el.getAttribute && el.getAttribute(attr);
      if (val) {
        return `[${attr}="${escapeCssAttrValue(val)}"]`;
      }
    }

    const name = el.getAttribute && el.getAttribute('name');
    if (name && ['input', 'select', 'textarea', 'button', 'form'].includes(tag)) {
      return `${tag}[name="${escapeCssAttrValue(name)}"]`;
    }

    const stableClasses = getStableClasses(el).slice(0, 2);
    let segment = tag;
    if (stableClasses.length > 0) {
      segment += '.' + stableClasses.map(escapeCssIdent).join('.');
    }
    if (hasSameTagSiblings(el)) {
      const nth = getNthOfTypeIndex(el);
      segment += `:nth-of-type(${nth})`;
    }
    return segment;
  }

  function buildUniqueCssPath(el, doc) {
    const segments = [];
    let current = el;
    let depth = 0;

    while (current && current.nodeType === 1 && depth < 12) {
      const tag = (current.tagName || '').toLowerCase();
      if (tag === 'html') break;
      const seg = buildCssSegment(current);
      segments.unshift(seg);

      const candidate = segments.join(' > ');
      if (seg.startsWith('#') || seg.startsWith('[data-')) {
        if (isUniqueCss(candidate, doc)) {
          return candidate;
        }
      }
      if (isUniqueCss(candidate, doc)) {
        return candidate;
      }
      if (tag === 'body') break;
      current = current.parentElement;
      depth += 1;
    }

    return segments.join(' > ');
  }

  function buildStructuralXPath(el) {
    const parts = [];
    let current = el;
    while (current && current.nodeType === 1) {
      const tag = (current.tagName || '').toLowerCase();
      if (tag === 'html') {
        parts.unshift('html');
        break;
      }
      const id = current.getAttribute ? current.getAttribute('id') : current.id;
      if (id && !isDynamicId(id)) {
        parts.unshift(`*[@id=${escapeXPathString(id)}]`);
        return '//' + parts.join('/');
      }
      const idx = getNthOfTypeIndex(current);
      const needsIdx = hasSameTagSiblings(current);
      parts.unshift(needsIdx ? `${tag}[${idx}]` : tag);
      current = current.parentElement;
    }
    return '/' + parts.join('/');
  }

  function buildSelectorCandidates(el, doc) {
    if (!el || el.nodeType !== 1) {
      return { primary: { type: 'css', strategy: 'fallback', value: '', unique: false, score: 0 }, candidates: [] };
    }

    const ownerDoc = doc || el.ownerDocument;
    const tag = (el.tagName || '').toLowerCase();
    const candidates = [];
    const seen = new Set();

    function addCandidate(type, strategy, value, baseScore) {
      if (!value) return;
      const key = `${type}:${value}`;
      if (seen.has(key)) return;
      seen.add(key);

      const unique = type === 'css' ? isUniqueCss(value, ownerDoc) : isUniqueXPath(value, ownerDoc);
      const score = unique ? baseScore : Math.max(10, baseScore - 45);
      candidates.push({ type, strategy, value, unique, score });
    }

    // 1. Test attributes (highest stability)
    for (let i = 0; i < TEST_ATTRS.length; i += 1) {
      const attr = TEST_ATTRS[i];
      const val = el.getAttribute && el.getAttribute(attr);
      if (val) {
        addCandidate('css', attr, `[${attr}="${escapeCssAttrValue(val)}"]`, 100);
      }
    }

    // 2. Stable ID
    const id = el.getAttribute ? el.getAttribute('id') : el.id;
    if (id && !isDynamicId(id)) {
      addCandidate('css', 'id', `#${escapeCssIdent(id)}`, 96);
    }

    // 3. Name attribute (very common in forms & crawler login/search flows)
    const name = el.getAttribute && el.getAttribute('name');
    if (name) {
      const sel = `${tag}[name="${escapeCssAttrValue(name)}"]`;
      addCandidate('css', 'name', sel, 92);
      const inputType = tag === 'input' && el.getAttribute('type');
      if (inputType && !isUniqueCss(sel, ownerDoc)) {
        addCandidate('css', 'name+type', `input[type="${escapeCssAttrValue(inputType)}"][name="${escapeCssAttrValue(name)}"]`, 90);
      }
    }

    // 4. Placeholder / aria-label / title
    const placeholder = el.getAttribute && el.getAttribute('placeholder');
    if (placeholder && placeholder.length <= 60) {
      addCandidate('css', 'placeholder', `${tag}[placeholder="${escapeCssAttrValue(placeholder)}"]`, 86);
    }

    const ariaLabel = el.getAttribute && el.getAttribute('aria-label');
    if (ariaLabel && ariaLabel.length <= 60) {
      addCandidate('css', 'aria-label', `${tag}[aria-label="${escapeCssAttrValue(ariaLabel)}"]`, 85);
    }

    // 5. Link href (short stable paths)
    if (tag === 'a') {
      const href = el.getAttribute && el.getAttribute('href');
      if (href && href !== '#' && !href.startsWith('javascript:') && href.length <= 80) {
        addCandidate('css', 'href', `a[href="${escapeCssAttrValue(href)}"]`, 80);
      }
    }

    // 6. Stable class combination
    const stableClasses = getStableClasses(el);
    if (stableClasses.length > 0) {
      const classSel = `${tag}.${stableClasses.slice(0, 3).map(escapeCssIdent).join('.')}`;
      if (isUniqueCss(classSel, ownerDoc)) {
        addCandidate('css', 'class', classSel, 78);
      }
    }

    // 7. Smart CSS path
    const cssPath = buildUniqueCssPath(el, ownerDoc);
    if (cssPath) {
      addCandidate('css', 'css-path', cssPath, 72);
    }

    // 8. Text-based XPath for buttons/links/tabs/labels
    const text = getElementText(el);
    if (text && text.length >= 1 && text.length <= 40 && !text.endsWith('…')) {
      if (['a', 'button', 'span', 'li', 'label', 'h1', 'h2', 'h3', 'h4', 'th', 'td'].includes(tag)) {
        const textXPath = `//${tag}[normalize-space()=${escapeXPathString(text)}]`;
        addCandidate('xpath', 'xpath-text', textXPath, 76);
      }
    }

    // 9. Attribute-based XPath
    if (name) {
      addCandidate('xpath', 'xpath-name', `//${tag}[@name=${escapeXPathString(name)}]`, 74);
    } else if (placeholder && placeholder.length <= 60) {
      addCandidate('xpath', 'xpath-placeholder', `//${tag}[@placeholder=${escapeXPathString(placeholder)}]`, 73);
    }

    // 10. Structural XPath fallback
    const structuralXPath = buildStructuralXPath(el);
    if (structuralXPath) {
      addCandidate('xpath', 'xpath-path', structuralXPath, 55);
    }

    candidates.sort((a, b) => b.score - a.score);

    // Prefer highest-scoring unique CSS selector if within close range of top candidate,
    // otherwise pick the top overall candidate.
    const topUniqueCss = candidates.find((c) => c.type === 'css' && c.unique);
    const primary = topUniqueCss || candidates[0] || {
      type: 'css',
      strategy: 'tag',
      value: tag,
      unique: false,
      score: 1
    };

    return {
      primary,
      candidates: candidates.slice(0, 6)
    };
  }

  function extractElementInfo(el, win) {
    if (!el || el.nodeType !== 1) return {};
    const tag = (el.tagName || '').toLowerCase();
    const inputType = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
    const currentWin = win || (el.ownerDocument && el.ownerDocument.defaultView) || (typeof window !== 'undefined' ? window : null);
    let isTopFrame = true;
    let frameUrl = '';
    let frameName = '';
    try {
      if (currentWin) {
        isTopFrame = currentWin === currentWin.top;
        frameUrl = currentWin.location ? currentWin.location.href : '';
        frameName = currentWin.name || '';
      }
    } catch (_err) {
      isTopFrame = false;
    }

    return {
      tagName: tag,
      inputType,
      id: (el.getAttribute && el.getAttribute('id')) || '',
      name: (el.getAttribute && el.getAttribute('name')) || '',
      placeholder: (el.getAttribute && el.getAttribute('placeholder')) || '',
      ariaLabel: (el.getAttribute && el.getAttribute('aria-label')) || '',
      role: (el.getAttribute && el.getAttribute('role')) || '',
      href: tag === 'a' ? (el.getAttribute('href') || '') : '',
      src: el.getAttribute ? (el.getAttribute('src') || '') : '',
      text: getElementText(el),
      classes: getStableClasses(el).slice(0, 4),
      isContentEditable: Boolean(el.isContentEditable),
      isPassword: tag === 'input' && inputType === 'password',
      isTopFrame,
      frameUrl,
      frameName
    };
  }

  function queryBySelector(selectorObj, doc) {
    const ownerDoc = doc || (typeof document !== 'undefined' ? document : null);
    if (!ownerDoc || !selectorObj || !selectorObj.value) return null;
    try {
      if (selectorObj.type === 'xpath') {
        const res = ownerDoc.evaluate(
          selectorObj.value,
          ownerDoc,
          null,
          typeof XPathResult !== 'undefined' ? XPathResult.FIRST_ORDERED_NODE_TYPE : 9,
          null
        );
        return res.singleNodeValue || null;
      }
      return ownerDoc.querySelector(selectorObj.value);
    } catch (_err) {
      return null;
    }
  }

  function suggestExtractFieldName(elementInfo, existingCount) {
    const info = elementInfo || {};
    const candidates = [info.name, info.id, info.ariaLabel, info.placeholder];
    for (let i = 0; i < candidates.length; i += 1) {
      const raw = (candidates[i] || '').trim();
      if (raw && !isDynamicId(raw)) {
        const cleaned = raw.replace(/[^a-zA-Z0-9_\u4e00-\u9fa5]+/g, '_').replace(/^_+|_+$/g, '');
        if (cleaned) return cleaned.slice(0, 24);
      }
    }
    const tag = info.tagName || 'item';
    if (tag === 'a') return `link_${existingCount + 1}`;
    if (tag === 'img') return `image_${existingCount + 1}`;
    if (/^h[1-6]$/.test(tag)) return `title_${existingCount + 1}`;
    return `field_${existingCount + 1}`;
  }

  function resolveListItem(el) {
    for (let item = el; item?.parentElement; item = item.parentElement) {
      if (/^(BODY|HTML)$/i.test(item.tagName)) break;
      const classes = getStableClasses(item);
      const siblings = Array.from(item.parentElement.children);
      const repeated = siblings.some((other) =>
        other !== item && other.tagName === item.tagName &&
        (classes.length === 0 || getStableClasses(other).some((name) => classes.includes(name)))
      );
      if (repeated && (classes.length || /^(LI|TR|ARTICLE)$/i.test(item.tagName))) return item;
    }
    return el;
  }

  function buildListSelector(el, doc) {
    const ownerDoc = doc || (el && el.ownerDocument);
    if (!el || el.nodeType !== 1) {
      return { selector: { type: 'css', strategy: 'list', value: '', unique: false, score: 0 }, matchCount: 0 };
    }
    const tag = (el.tagName || '').toLowerCase();
    const stableClasses = getStableClasses(el).slice(0, 2);
    const candidates = [];

    if (stableClasses.length > 0) {
      candidates.push(`${tag}.${stableClasses.map(escapeCssIdent).join('.')}`);
      candidates.push(`.${stableClasses.map(escapeCssIdent).join('.')}`);
    }

    if (el.parentElement && el.parentElement.nodeType === 1) {
      const parentSeg = buildCssSegment(el.parentElement);
      if (parentSeg && parentSeg !== 'html') {
        const childPart = stableClasses.length > 0 ? `${tag}.${stableClasses.map(escapeCssIdent).join('.')}` : tag;
        candidates.push(`${parentSeg} > ${childPart}`);
      }
    }

    let best = null;
    for (let i = 0; i < candidates.length; i += 1) {
      const sel = candidates[i];
      let count = 0;
      try {
        count = ownerDoc && typeof ownerDoc.querySelectorAll === 'function' ? ownerDoc.querySelectorAll(sel).length : 0;
      } catch (_err) {
        count = 0;
      }
      if (count > 1) {
        best = { value: sel, count };
        break;
      }
      if (!best && count === 1) {
        best = { value: sel, count };
      }
    }

    const chosen = best || { value: buildUniqueCssPath(el, ownerDoc), count: 1 };
    return {
      selector: {
        type: 'css',
        strategy: 'list',
        value: chosen.value,
        unique: chosen.count === 1,
        score: chosen.count > 1 ? 95 : 60
      },
      matchCount: chosen.count
    };
  }

  return {
    escapeCssIdent,
    escapeCssAttrValue,
    escapeXPathString,
    isDynamicId,
    isVolatileClass,
    getStableClasses,
    cleanText,
    getElementText,
    resolveInteractiveTarget,
    buildUniqueCssPath,
    buildStructuralXPath,
    buildSelectorCandidates,
    resolveListItem,
    buildListSelector,
    extractElementInfo,
    queryBySelector,
    suggestExtractFieldName
  };
});
