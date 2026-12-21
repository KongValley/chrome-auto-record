(function (root, factory) {
  const networkUtils = typeof module === 'object' && module.exports
    ? require('./network-utils.js')
    : root.AutoRecordNetworkUtils;
  const api = factory(networkUtils);
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  root.AutoRecordExporters = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (networkUtils) {
  'use strict';

  const FORMATS = [
    { id: 'playwright-python', label: 'Playwright (Python)', ext: 'py', mime: 'text/x-python' },
    { id: 'drissionpage-python', label: 'DrissionPage (Python)', ext: 'py', mime: 'text/x-python' },
    { id: 'selenium-python', label: 'Selenium (Python)', ext: 'py', mime: 'text/x-python' },
    { id: 'playwright-js', label: 'Playwright (Node.js)', ext: 'js', mime: 'text/javascript' },
    { id: 'python-requests', label: 'Python requests (API 抓包直连)', ext: 'py', mime: 'text/x-python' },
    { id: 'json', label: '结构化 JSON (含抓包与翻页配置)', ext: 'json', mime: 'application/json' },
    { id: 'ai-prompt', label: 'AI 爬虫提示词 (Markdown)', ext: 'md', mime: 'text/markdown' }
  ];

  function pyStr(val) {
    return JSON.stringify(String(val == null ? '' : val));
  }

  const { toPythonLiteral } = networkUtils;

  function stripNthPseudo(seg) {
    return String(seg || '').replace(/:nth-(?:of-type|child)\([^)]*\)/g, '').trim();
  }

  function cssSegmentMatchesItem(seg, itemLeaf) {
    const cleanSeg = stripNthPseudo(seg);
    const cleanItem = stripNthPseudo(itemLeaf);
    if (!cleanSeg || !cleanItem) return false;
    if (cleanSeg === cleanItem) return true;
    // e.g. itemLeaf = ".product-card" and seg = "div.product-card"
    if (cleanItem.startsWith('.') && cleanSeg.endsWith(cleanItem)) return true;
    // e.g. itemLeaf = "div.product-card" and seg = "div.product-card.featured"
    if (cleanSeg.startsWith(cleanItem + '.')) return true;
    // Compare tag + class sets
    const parseParts = (s) => {
      const parts = s.split('.');
      return { tag: parts[0] || '', classes: parts.slice(1).filter(Boolean) };
    };
    const pSeg = parseParts(cleanSeg);
    const pItem = parseParts(cleanItem);
    if (pItem.classes.length > 0) {
      const tagOk = !pItem.tag || !pSeg.tag || pItem.tag === pSeg.tag;
      const classesOk = pItem.classes.every((c) => pSeg.classes.includes(c));
      if (tagOk && classesOk) return true;
    }
    return false;
  }

  function relativizeSelectorForItem(sel, itemSel) {
    if (!sel || !sel.value) return { type: 'css', value: '' };
    const value = String(sel.value).trim();

    if (sel.type === 'xpath') {
      if (value.startsWith('./') || value.startsWith('.//')) {
        return { type: 'xpath', value };
      }
      if (value.startsWith('//')) {
        return { type: 'xpath', value: '.' + value };
      }
      if (value.startsWith('/')) {
        return { type: 'xpath', value: '.' + value };
      }
      return { type: 'xpath', value: './/' + value };
    }

    // CSS relativization: strip ancestor prefix up to and including itemSelector
    if (itemSel && itemSel.type !== 'xpath' && itemSel.value) {
      const itemParts = String(itemSel.value)
        .split(/\s*>\s*/)
        .map((s) => s.trim())
        .filter(Boolean);
      const itemLeaf = itemParts[itemParts.length - 1] || '';

      const childParts = value
        .split(/\s*>\s*/)
        .map((s) => s.trim())
        .filter(Boolean);

      if (childParts.length > 1 && itemLeaf) {
        let matchIdx = -1;
        for (let i = childParts.length - 2; i >= 0; i -= 1) {
          if (cssSegmentMatchesItem(childParts[i], itemLeaf)) {
            matchIdx = i;
            break;
          }
        }
        if (matchIdx >= 0) {
          return {
            type: 'css',
            value: childParts.slice(matchIdx + 1).join(' > ')
          };
        }
      }

      // Handle space-separated ancestor prefix e.g. ".product-card h3.title"
      const escapedItem = itemLeaf.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (escapedItem) {
        const prefixRe = new RegExp(`^(?:.*\\s+)?${escapedItem}(?::nth-(?:of-type|child)\\([^)]*\\))?\\s+(.+)$`);
        const m = value.match(prefixRe);
        if (m && m[1]) {
          return { type: 'css', value: m[1].trim() };
        }
      }
    }

    return { type: 'css', value };
  }

  function isCardSpecificSelector(sel) {
    if (!sel || !sel.value) return false;
    const v = String(sel.value).trim();
    if (sel.type === 'xpath') {
      return /normalize-space\(\s*\)\s*=|@href\s*=|@id\s*=/.test(v);
    }
    return /^#[^ >]+$/.test(v) || /\[href=/.test(v);
  }

  function pickBestCardChildSelector(step, itemSel) {
    const primary = getPrimarySelector(step);
    let chosen = primary;
    if (isCardSpecificSelector(primary) && Array.isArray(step && step.selectors)) {
      const structural = step.selectors.find(
        (c) => c && c.type === 'css' && (c.strategy === 'css-path' || c.strategy === 'class') && !isCardSpecificSelector(c)
      );
      if (structural) {
        chosen = structural;
      }
    }
    const rel = relativizeSelectorForItem(chosen, itemSel);
    const warning = isCardSpecificSelector(rel)
      ? '注意: 该子定位器可能仅匹配第 1 张卡片，建议调整为卡片内相对 class/标签选择器'
      : '';
    return { selector: rel, warning };
  }

  function parsePaginatedApiUrl(rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      const baseUrl = `${parsed.origin}${parsed.pathname}`;
      const allParams = Object.fromEntries(parsed.searchParams);
      const pageKey = networkUtils.findPageKey(allParams);
      const params = Object.create(null);
      for (const [key, value] of parsed.searchParams.entries()) {
        if (key === pageKey) continue;
        if (!Object.prototype.hasOwnProperty.call(params, key)) {
          params[key] = value;
        } else if (Array.isArray(params[key])) {
          params[key].push(value);
        } else {
          params[key] = [params[key], value];
        }
      }
      return { baseUrl, params, pageKey };
    } catch (_err) {
      return { baseUrl: String(rawUrl || ''), params: {}, pageKey: null };
    }
  }

  function jsStr(val) {
    return JSON.stringify(String(val == null ? '' : val));
  }

  function commentSafe(val) {
    return String(val == null ? '' : val)
      .replace(/[\r\n\u2028\u2029]+/g, ' ')
      .replace(/\*\//g, '* /')
      .trim();
  }

  function finiteInt(value, fallback, minimum, maximum = Number.MAX_SAFE_INTEGER) {
    if (value == null || String(value).trim() === '') return fallback;
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
  }

  function browserNeedsEnv(steps, pagination) {
    return steps.some((step) => step.value === '{{PASSWORD}}' ||
      (['goto', 'new_tab'].includes(step.type) && networkUtils.hasMaskedValue(step.url))) ||
      (pagination?.mode === 'url_param' && networkUtils.hasMaskedValue(pagination.urlTemplate));
  }

  function browserUrl(value, name, js = false) {
    if (!networkUtils.hasMaskedValue(value)) return jsStr(value);
    return js ? `requiredEnv(${jsStr(name)})` : `os.environ[${pyStr(name)}]`;
  }

  function pythonSecretExpression(value) {
    return value === '{{PASSWORD}}' ? 'os.environ["SITE_PASSWORD"]' : null;
  }

  function jsSecretExpression(value) {
    return value === '{{PASSWORD}}' ? 'requiredEnv("SITE_PASSWORD")' : null;
  }

  function pythonPathExpression(baseName, path) {
    return path.reduce((expr, key) => `${expr}[${JSON.stringify(key)}]`, baseName);
  }

  function getPrimarySelector(step) {
    if (step && step.selector && step.selector.value) {
      return step.selector;
    }
    if (step && Array.isArray(step.selectors) && step.selectors.length > 0) {
      return step.selectors[0];
    }
    return { type: 'css', value: '' };
  }

  function playwrightSelectorStr(sel) {
    if (!sel || !sel.value) return '';
    if (sel.type === 'xpath') {
      return `xpath=${sel.value}`;
    }
    return sel.value;
  }

  function drissionSelectorStr(sel) {
    if (!sel || !sel.value) return '';
    if (sel.type === 'xpath') {
      return `xpath:${sel.value}`;
    }
    return `css:${sel.value}`;
  }

  function getPaginationConfig(meta) {
    const p = meta && meta.pagination ? meta.pagination : null;
    if (!p || !p.enabled) return null;
    return {
      enabled: true,
      mode: ['next_button', 'infinite_scroll', 'url_param'].includes(p.mode) ? p.mode : 'next_button',
      nextButtonSelector: p.nextButtonSelector && p.nextButtonSelector.value ? p.nextButtonSelector : null,
      itemSelector: p.itemSelector && p.itemSelector.value ? p.itemSelector : null,
      urlTemplate: p.urlTemplate || '',
      startPage: finiteInt(p.startPage, 1, 0, 2147483647),
      maxPages: finiteInt(p.maxPages, 5, 1, 100000),
      waitAfterPageMs: finiteInt(p.waitAfterPageMs, 1500, 100, 3600000),
      listenApiPattern: String(p.listenApiPattern || '').trim(),
      boundRequestId: p.boundRequestId || null,
      outputFormat: p.outputFormat || 'json'
    };
  }

  function linkPopupSteps(steps) {
    const linked = steps.slice();
    let previous = -1;
    steps.forEach((step, index) => {
      if (['api_capture', 'extract', 'wait'].includes(step.type)) return;
      if (step.type === 'new_tab' && ['click', 'dblclick', 'press'].includes(steps[previous]?.type)) {
        linked[previous] = { ...steps[previous], opensPopup: true };
        linked[index] = { ...step, fromPopup: true };
      }
      previous = index;
    });
    return linked;
  }

  function splitStepsForPagination(steps, pagination) {
    steps = linkPopupSteps(steps);
    if (!pagination) {
      return { setupSteps: steps, extractSteps: [] };
    }
    const extractSteps = [];
    const setupSteps = [];
    const nextSelVal = pagination.nextButtonSelector ? pagination.nextButtonSelector.value : '';

    steps.forEach((step, index) => {
      if (step.type === 'extract') {
        extractSteps.push(step);
        return;
      }
      // Avoid duplicating a trailing click on the exact same "Next Page" button outside the loop
      const isTrailingNextClick =
        pagination.mode === 'next_button' &&
        nextSelVal &&
        step.type === 'click' &&
        step.selector &&
        step.selector.value === nextSelVal &&
        index >= steps.length - 2;
      if (isTrailingNextClick) {
        return;
      }
      setupSteps.push(step);
    });

    // The loop can replace navigation only when no setup action needs the initial page.
    if (pagination.mode === 'url_param' && pagination.urlTemplate && setupSteps.length === 1 && setupSteps[0].type === 'goto') {
      setupSteps.pop();
    }

    return { setupSteps, extractSteps };
  }

  function appendPythonSaveSnippet(lines, indent, varName, outputFormat) {
    if (outputFormat === 'csv') {
      lines.push(`${indent}if ${varName}:`);
      lines.push(`${indent}    keys = list(${varName}[0].keys()) if isinstance(${varName}[0], dict) else ["value"]`);
      lines.push(`${indent}    with open("crawled_data.csv", "w", encoding="utf-8-sig", newline="") as f:`);
      lines.push(`${indent}        writer = csv.DictWriter(f, fieldnames=keys)`);
      lines.push(`${indent}        writer.writeheader()`);
      lines.push(`${indent}        for row in ${varName}:`);
      lines.push(`${indent}            writer.writerow(row if isinstance(row, dict) else {"value": row})`);
      lines.push(`${indent}    print(f"已保存 {len(${varName})} 条数据到 crawled_data.csv")`);
    } else if (outputFormat === 'json') {
      lines.push(`${indent}with open("crawled_data.json", "w", encoding="utf-8") as f:`);
      lines.push(`${indent}    json.dump(${varName}, f, ensure_ascii=False, indent=2)`);
      lines.push(`${indent}print(f"已保存 {len(${varName})} 条数据到 crawled_data.json")`);
    } else {
      lines.push(`${indent}print(f"共采集 {len(${varName})} 条数据:", ${varName}[:3])`);
    }
  }

  function frameScope(lines, target, name, indent, language) {
    const path = target?.framePath || [];
    if (!target || target.isTopFrame === true || (!path.length && !target.frameUrl)) return 'page';
    const js = language === 'js';
    const drission = language === 'drission';
    if (path.length) {
      const method = js ? 'frameLocator' : drission ? 'get_frame' : 'frame_locator';
      const chain = path.map((css) => `.${method}(${jsStr(drission ? 'css:' + css : css)})`).join('');
      lines.push(`${indent}${js ? 'const ' : ''}${name} = page${chain}${js ? ';' : ''}`);
    } else if (js) {
      lines.push(`${indent}const ${name}Matches = page.frames().filter(f => f !== page.mainFrame() && f.url() === ${jsStr(target.frameUrl)});`);
      lines.push(`${indent}if (${name}Matches.length !== 1) throw new Error('无法唯一定位录制时所在的 iframe');`);
      lines.push(`${indent}const ${name} = ${name}Matches[0];`);
    } else {
      const frames = drission ? 'page.get_frames()' : 'page.frames';
      const child = drission ? '' : 'f != page.main_frame and ';
      lines.push(`${indent}matches = [f for f in ${frames} if ${child}f.url == ${pyStr(target.frameUrl)}]`);
      lines.push(`${indent}if len(matches) != 1: raise RuntimeError("无法唯一定位录制时所在的 iframe")`);
      lines.push(`${indent}${name} = matches[0]`);
    }
    return name;
  }

  // Runs in the replayed document. Virtualized lists can replace rows without growing the page.
  function scrollList(item) {
    let container = item?.parentElement;
    while (container && container !== document.body) {
      if (container.scrollHeight > container.clientHeight && /(auto|scroll)/.test(getComputedStyle(container).overflowY)) break;
      container = container.parentElement;
    }
    if (!container || container === document.body) container = document.scrollingElement;
    const before = container.scrollTop;
    container.scrollTop += item ? Math.max(1, Math.floor(container.clientHeight * 0.85)) : container.scrollHeight;
    const moved = container.scrollTop !== before;
    // Wait for scroll handlers before the configured network delay starts.
    return new Promise((resolve) => {
      const timeout = setTimeout(() => resolve(moved), 1000);
      requestAnimationFrame(() => {
        clearTimeout(timeout);
        resolve(moved);
      });
    });
  }

  function emitPythonScroll(lines, ind, extractSteps, pagination, framework, byArgs) {
    const outer = ind.slice(4);
    const hasCards = !!pagination.itemSelector;
    lines.push(`${outer}seen = set()`);
    lines.push(`${outer}stalled = 0`);
    lines.push(`${outer}for round_num in range(MAX_PAGES + 1):`);
    lines.push(`${ind}batch = []`);
    lines.push(`${ind}start = len(all_results)`);
    const pageExpr = `${pagination.startPage} + round_num`;
    if (framework === 'selenium') {
      emitSeleniumExtractBlock(lines, ind, extractSteps, pagination, pageExpr, byArgs);
    } else if (framework === 'drission') {
      emitDrissionExtractBlock(lines, ind, extractSteps, pagination, pageExpr);
    } else {
      emitPlaywrightExtractBlock(lines, ind, extractSteps, pagination, pageExpr);
    }
    lines.push(`${ind}batch_keys = set()`);
    lines.push(`${ind}for row in batch:`);
    lines.push(`${ind}    key = json.dumps({k: v for k, v in row.items() if k != "page"}, sort_keys=True)`);
    lines.push(`${ind}    if key not in seen: all_results.append(row)`);
    lines.push(`${ind}    batch_keys.add(key)`);
    lines.push(`${ind}seen.update(batch_keys)`);
    lines.push(`${ind}if round_num == MAX_PAGES or (stalled >= 2 and len(all_results) == start): break`);

    const fn = `(${scrollList.toString()})`;
    if (framework === 'selenium') {
      const item = pagination.itemSelector;
      if (item?.frameUrl || item?.framePath?.length) emitSeleniumFrame(lines, item, ind);
      const argument = hasCards ? 'cards[0] if cards else None' : 'None';
      lines.push(`${ind}moved = driver.execute_async_script(${pyStr(fn + '(arguments[0]).then(arguments[1])')}, ${argument})`);
      if (item?.frameUrl || item?.framePath?.length) lines.push(`${ind}driver.switch_to.default_content()`);
    } else if (framework === 'drission') {
      const fallback = `page.run_js(${pyStr('return ' + fn + '(null)')})`;
      const scroll = hasCards ? `cards[0].run_js(${pyStr('return ' + fn + '(this)')}) if cards else ${fallback}` : fallback;
      lines.push(`${ind}moved = ${scroll}`);
    } else {
      const scroll = hasCards ? 'cards[0].evaluate(scroll_js) if cards else page.evaluate(scroll_js)' : 'page.evaluate(scroll_js)';
      lines.push(`${ind}scroll_js = ${pyStr(fn)}`);
      lines.push(`${ind}moved = ${scroll}`);
    }
    lines.push(`${ind}stalled = 0 if moved else stalled + 1`);
    lines.push(`${ind}${framework === 'playwright' ? 'page.wait_for_timeout(WAIT_AFTER_PAGE_MS)' : 'time.sleep(WAIT_SECONDS)'}`);
    if (framework === 'selenium' && pagination.listenApiPattern) lines.push(`${ind}collect_api()`);
    if (framework === 'drission' && pagination.listenApiPattern) {
      lines.push(`${ind}pkt = page.listen.wait(timeout=3, raise_err=False)`);
      lines.push(`${ind}if pkt: api_responses.append({"url": pkt.url, "data": pkt.response.body})`);
    }
  }

  function emitPlaywrightPythonStep(lines, step, n, indent) {
    const sel = getPrimarySelector(step);
    const pwSel = playwrightSelectorStr(sel);
    lines.push('', `${indent}# Step ${n}: ${commentSafe(step.label || step.type)}`);
    const locatorOwner = frameScope(lines, step, `frame_${n}`, indent, 'python');
    if (step.opensPopup) {
      lines.push(`${indent}with page.expect_popup(timeout=15000) as popup:`);
      indent += '    ';
    }

    switch (step.type) {
      case 'goto':
        lines.push(`${indent}page.goto(${browserUrl(step.url, 'SITE_URL_' + n)}, wait_until="domcontentloaded")`);
        break;
      case 'new_tab':
        if (step.fromPopup) {
          lines.push(`${indent}page = popup.value`);
          lines.push(`${indent}page.wait_for_load_state("domcontentloaded")`);
        } else if (step.url) {
          lines.push(`${indent}page = context.new_page()`);
          lines.push(`${indent}page.goto(${browserUrl(step.url, 'SITE_URL_' + n)}, wait_until="domcontentloaded")`);
        } else {
          lines.push(`${indent}page = context.pages[-1]`);
          lines.push(`${indent}page.wait_for_load_state("domcontentloaded")`);
        }
        break;
      case 'click':
        lines.push(`${indent}${locatorOwner}.locator(${pyStr(pwSel)}).first.click()`);
        break;
      case 'dblclick':
        lines.push(`${indent}${locatorOwner}.locator(${pyStr(pwSel)}).first.dblclick()`);
        break;
      case 'fill':
        lines.push(`${indent}${locatorOwner}.locator(${pyStr(pwSel)}).first.fill(${pythonSecretExpression(step.value) || pyStr(step.value || '')})`);
        break;
      case 'select':
        if (step.value) {
          lines.push(`${indent}${locatorOwner}.locator(${pyStr(pwSel)}).first.select_option(${pyStr(step.value)})`);
        } else {
          lines.push(`${indent}${locatorOwner}.locator(${pyStr(pwSel)}).first.select_option(label=${pyStr(step.optionText || '')})`);
        }
        break;
      case 'check':
        lines.push(
          step.checked
            ? `${indent}${locatorOwner}.locator(${pyStr(pwSel)}).first.check()`
            : `${indent}${locatorOwner}.locator(${pyStr(pwSel)}).first.uncheck()`
        );
        break;
      case 'press':
        if (pwSel) {
          lines.push(`${indent}${locatorOwner}.locator(${pyStr(pwSel)}).first.press(${pyStr(step.key || 'Enter')})`);
        } else {
          lines.push(`${indent}page.keyboard.press(${pyStr(step.key || 'Enter')})`);
        }
        break;
      case 'upload':
        lines.push(`${indent}# 原始文件名: ${commentSafe((step.files || []).join(', '))} (请替换为本地绝对路径)`);
        lines.push(`${indent}${locatorOwner}.locator(${pyStr(pwSel)}).first.set_input_files(${pyStr((step.files && step.files[0]) || '/path/to/file')})`);
        break;
      case 'scroll':
        lines.push(`${indent}page.evaluate("window.scrollTo(${Number(step.x) || 0}, ${Number(step.y) || 0})")`);
        break;
      case 'wait':
        lines.push(`${indent}page.wait_for_timeout(${Number(step.durationMs) || 1000})`);
        break;
      case 'extract': {
        const field = step.fieldName || `field_${n}`;
        const attr = step.extractAttr || 'text';
        const multi = Boolean(step.extractMultiple);
        if (multi) {
          if (attr === 'text') {
            lines.push(`${indent}extracted_data[${pyStr(field)}] = [el.strip() for el in ${locatorOwner}.locator(${pyStr(pwSel)}).all_inner_texts()]`);
          } else if (attr === 'html') {
            lines.push(`${indent}extracted_data[${pyStr(field)}] = [el.inner_html() for el in ${locatorOwner}.locator(${pyStr(pwSel)}).all()]`);
          } else {
            lines.push(`${indent}extracted_data[${pyStr(field)}] = [el.get_attribute(${pyStr(attr)}) for el in ${locatorOwner}.locator(${pyStr(pwSel)}).all()]`);
          }
        } else {
          if (attr === 'text') {
            lines.push(`${indent}extracted_data[${pyStr(field)}] = ${locatorOwner}.locator(${pyStr(pwSel)}).first.inner_text().strip()`);
          } else if (attr === 'html') {
            lines.push(`${indent}extracted_data[${pyStr(field)}] = ${locatorOwner}.locator(${pyStr(pwSel)}).first.inner_html()`);
          } else {
            lines.push(`${indent}extracted_data[${pyStr(field)}] = ${locatorOwner}.locator(${pyStr(pwSel)}).first.get_attribute(${pyStr(attr)})`);
          }
        }
        break;
      }
      default:
        lines.push(`${indent}# 未处理的步骤类型: ${commentSafe(step.type)}`);
    }
  }

  // A capture inserted in the panel belongs to the preceding action, even across waits or reads.
  function setupGroups(steps) {
    const groups = [];
    let current = { actions: [], captures: [] };
    steps.forEach((step, index) => {
      const entry = { step, n: index + 1 };
      if (step.type === 'api_capture') {
        current.captures.push(entry);
        return;
      }
      if (current.actions.length && !['wait', 'extract'].includes(step.type)) {
        groups.push(current);
        current = { actions: [], captures: [] };
      }
      current.actions.push(entry);
    });
    groups.push(current);
    return groups;
  }

  function emitPlaywrightPythonSetup(lines, steps) {
    const indent = '        ';
    for (const { actions, captures } of setupGroups(steps)) {
      if (!actions.length && captures.length) {
        lines.push('        raise RuntimeError("缺少触发接口的操作步骤")');
        continue;
      }
      const switchesTab = actions.some((entry) => entry.step.type === 'new_tab');
      const listeners = captures.map(({ step, n }) => {
        const pattern = pyStr(step.urlPattern || step.url || '');
        if (switchesTab) {
          return `context.expect_event("response", predicate=lambda r: ${pattern} in r.url and 200 <= r.status < 300, timeout=15000) as pending_${n}`;
        }
        return `page.expect_response(lambda r: ${pattern} in r.url and 200 <= r.status < 300, timeout=15000) as pending_${n}`;
      });
      if (listeners.length) {
        lines.push('', `${indent}with ${listeners.join(', ')}:`);
      }
      const actionIndent = listeners.length ? indent + '    ' : indent;
      for (const { step, n } of actions) {
        emitPlaywrightPythonStep(lines, step, n, actionIndent);
      }
      for (const { n } of captures) {
        lines.push(`${indent}save_response(pending_${n}.value)`);
      }
    }
  }

  function exportPlaywrightPython(steps, meta) {
    const pagination = getPaginationConfig(meta);
    const hasExtract = steps.some((s) => s.type === 'extract');
    const hasApiStep = steps.some((s) => s.type === 'api_capture');
    const needsEnv = browserNeedsEnv(steps, pagination);
    const needsJson = Boolean(pagination && (pagination.outputFormat === 'json' || pagination.mode === 'infinite_scroll' || pagination.listenApiPattern || hasApiStep));
    const needsCsv = Boolean(pagination && pagination.outputFormat === 'csv');

    const lines = [];
    if (needsEnv) lines.push('import os');
    if (needsJson) lines.push('import json');
    if (needsCsv) lines.push('import csv');
    lines.push('from playwright.sync_api import sync_playwright', '', '');

    if (pagination) {
      lines.push(`MAX_PAGES = ${pagination.maxPages}`);
      lines.push(`WAIT_AFTER_PAGE_MS = ${pagination.waitAfterPageMs}`);
      if (pagination.mode === 'url_param' && pagination.urlTemplate) {
        lines.push(`URL_TEMPLATE = ${browserUrl(pagination.urlTemplate, 'SITE_URL_TEMPLATE')}`);
      }
      lines.push('', '');
    }

    lines.push('def run():');
    if (!pagination && hasExtract) {
      lines.push('    extracted_data = {}');
    }
    if (pagination) {
      lines.push('    all_results = []');
    }
    if (hasApiStep || (pagination && pagination.listenApiPattern)) {
      lines.push('    api_responses = []');
    }

    lines.push(
      '    with sync_playwright() as p:',
      '        browser = p.chromium.launch(headless=False)',
      '        context = browser.new_context()',
      '        page = context.new_page()'
    );

    if (hasApiStep || pagination?.listenApiPattern) {
      lines.push(
        '',
        '        saved_responses = set()',
        '        def save_response(resp):',
        '            if resp in saved_responses: return',
        '            saved_responses.add(resp)',
        '            try:',
        '                data = resp.json()',
        '            except ValueError:',
        '                data = resp.text()',
        '            api_responses.append({"url": resp.url, "data": data})'
      );
    }
    if (pagination?.listenApiPattern) {
      lines.push('        def on_response(resp):');
      lines.push(`            if ${pyStr(pagination.listenApiPattern)} in resp.url and resp.ok:`);
      lines.push('                save_response(resp)');
      lines.push('        context.on("response", on_response)');
    }

    const { setupSteps, extractSteps } = splitStepsForPagination(steps, pagination);
    emitPlaywrightPythonSetup(lines, setupSteps);

    if (pagination) {
      const ind = '            ';
      lines.push('');
      lines.push(`        # ========== 列表翻页循环模板 (${pagination.mode}) ==========`);
      if (pagination.mode === 'infinite_scroll') {
        emitPythonScroll(lines, ind, extractSteps, pagination, 'playwright');
      } else {
        const endPage = pagination.startPage + pagination.maxPages;
        lines.push(`        for page_num in range(${pagination.startPage}, ${endPage}):`);
        lines.push(`${ind}print(f"正在采集第 {page_num} 页...")`);
        if (pagination.mode === 'url_param' && pagination.urlTemplate) {
          lines.push(`${ind}target_url = URL_TEMPLATE.replace("{page}", str(page_num))`);
          lines.push(`${ind}page.goto(target_url, wait_until="domcontentloaded")`);
          lines.push(`${ind}page.wait_for_timeout(WAIT_AFTER_PAGE_MS)`);
        }

        emitPlaywrightExtractBlock(lines, ind, extractSteps, pagination, 'page_num');

        if (pagination.mode === 'next_button') {
          const nextSel = playwrightSelectorStr(pagination.nextButtonSelector) || '.next-page';
          lines.push('');
          lines.push(`${ind}if page_num >= ${endPage - 1}:`);
          lines.push(`${ind}    break`);
          const nextOwner = frameScope(lines, pagination.nextButtonSelector, 'next_frame', ind, 'python');
          lines.push(`${ind}next_btn = ${nextOwner}.locator(${pyStr(nextSel)}).first`);
          lines.push(`${ind}if next_btn.count() == 0 or not next_btn.is_visible() or not next_btn.is_enabled():`);
          lines.push(`${ind}    print("未找到可用的「下一页」按钮，结束翻页")`);
          lines.push(`${ind}    break`);
          if (pagination.listenApiPattern) {
            lines.push(`${ind}with page.expect_response(lambda r: ${pyStr(pagination.listenApiPattern)} in r.url, timeout=15000):`);
            lines.push(`${ind}    next_btn.click()`);
          } else {
            lines.push(`${ind}next_btn.click()`);
          }
          lines.push(`${ind}page.wait_for_timeout(WAIT_AFTER_PAGE_MS)`);
        }
      }

      lines.push('');
      appendPythonSaveSnippet(lines, '        ', 'all_results', pagination.outputFormat);
      if (pagination.listenApiPattern || hasApiStep) {
        lines.push('        if api_responses:');
        lines.push('            with open("crawled_api_responses.json", "w", encoding="utf-8") as f:');
        lines.push('                json.dump(api_responses, f, ensure_ascii=False, indent=2)');
        lines.push('        print(f"共拦截到 {len(api_responses)} 条目标 API 响应，已保存到 crawled_api_responses.json")');
      }
    } else {
      lines.push('');
      if (hasExtract) {
        lines.push('        print("采集结果:", extracted_data)');
      }
      if (hasApiStep) {
        lines.push('        print(f"共拦截 {len(api_responses)} 条 API 响应")');
      }
    }

    lines.push(
      '        browser.close()',
      '',
      '',
      'if __name__ == "__main__":',
      '    run()'
    );
    return lines.join('\n') + '\n';
  }

  function emitPlaywrightExtractBlock(lines, ind, extractSteps, pagination, pageExpr) {
    const results = pagination.mode === 'infinite_scroll' ? 'batch' : 'all_results';
    const itemSel = pagination.itemSelector ? playwrightSelectorStr(pagination.itemSelector) : '';
    if (itemSel) {
      const itemOwner = frameScope(lines, pagination.itemSelector, 'item_frame', ind, 'python');
      lines.push(`${ind}cards = ${itemOwner}.locator(${pyStr(itemSel)}).all()`);
      lines.push(`${ind}for card in cards:`);
      lines.push(`${ind}    row = {"page": ${pageExpr}}`);
      if (extractSteps.length === 0) {
        lines.push(`${ind}    row["text"] = card.inner_text().strip()`);
      } else {
        extractSteps.forEach((es, idx) => {
          const field = es.fieldName || `field_${idx + 1}`;
          const attr = es.extractAttr || 'text';
          const picked = pickBestCardChildSelector(es, pagination.itemSelector);
          const pwSel = playwrightSelectorStr(picked.selector);
          if (picked.warning) {
            lines.push(`${ind}    # ${picked.warning}`);
          }
          lines.push(`${ind}    sub = card.locator(${pyStr(pwSel)}).first`);
          if (attr === 'text') {
            lines.push(`${ind}    row[${pyStr(field)}] = sub.inner_text().strip() if sub.count() > 0 else ""`);
          } else if (attr === 'html') {
            lines.push(`${ind}    row[${pyStr(field)}] = sub.inner_html() if sub.count() > 0 else ""`);
          } else {
            lines.push(`${ind}    row[${pyStr(field)}] = sub.get_attribute(${pyStr(attr)}) if sub.count() > 0 else ""`);
          }
        });
      }
      lines.push(`${ind}    ${results}.append(row)`);
      return;
    }

    if (extractSteps.length === 0) {
      lines.push(`${ind}# TODO: 在此处添加字段提取逻辑，例如 ${results}.append({"page": ${pageExpr}, ...})`);
      lines.push(`${ind}${results}.append({"page": ${pageExpr}, "url": page.url})`);
      return;
    }

    lines.push(`${ind}page_record = {"page": ${pageExpr}}`);
    extractSteps.forEach((es, idx) => {
      const pageOwner = frameScope(lines, es, `field_frame_${idx + 1}`, ind, 'python');
      const field = es.fieldName || `field_${idx + 1}`;
      const attr = es.extractAttr || 'text';
      const pwSel = playwrightSelectorStr(getPrimarySelector(es));
      const multi = Boolean(es.extractMultiple);
      if (multi) {
        if (attr === 'text') {
          lines.push(`${ind}page_record[${pyStr(field)}] = [t.strip() for t in ${pageOwner}.locator(${pyStr(pwSel)}).all_inner_texts()]`);
        } else if (attr === 'html') {
          lines.push(`${ind}page_record[${pyStr(field)}] = [e.inner_html() for e in ${pageOwner}.locator(${pyStr(pwSel)}).all()]`);
        } else {
          lines.push(`${ind}page_record[${pyStr(field)}] = [e.get_attribute(${pyStr(attr)}) for e in ${pageOwner}.locator(${pyStr(pwSel)}).all()]`);
        }
      } else {
        lines.push(`${ind}loc_${idx + 1} = ${pageOwner}.locator(${pyStr(pwSel)}).first`);
        if (attr === 'text') {
          lines.push(`${ind}page_record[${pyStr(field)}] = loc_${idx + 1}.inner_text().strip() if loc_${idx + 1}.count() > 0 else ""`);
        } else if (attr === 'html') {
          lines.push(`${ind}page_record[${pyStr(field)}] = loc_${idx + 1}.inner_html() if loc_${idx + 1}.count() > 0 else ""`);
        } else {
          lines.push(`${ind}page_record[${pyStr(field)}] = loc_${idx + 1}.get_attribute(${pyStr(attr)}) if loc_${idx + 1}.count() > 0 else ""`);
        }
      }
    });
    lines.push(`${ind}${results}.append(page_record)`);
  }

  function emitDrissionStep(lines, step, n, ind, options = {}) {
    const sel = getPrimarySelector(step);
    const dpSel = drissionSelectorStr(sel);
    lines.push('', `${ind}# Step ${n}: ${commentSafe(step.label || step.type)}`);
    const pageOwner = frameScope(lines, step, `frame_${n}`, ind, 'drission');

    switch (step.type) {
      case 'goto':
        lines.push(`${ind}page.get(${browserUrl(step.url, 'SITE_URL_' + n)})`);
        break;
      case 'new_tab':
        if (step.fromPopup) {
          lines.push(`${ind}popup_id = page.browser.wait.new_tab(timeout=15, curr_tab=page.tab_id, raise_err=True)`);
          lines.push(`${ind}page = page.browser.get_tab(popup_id)`);
          if (options.capturePending) {
            lines.push(`${ind}page.listen.start(pending, method=True)`);
          } else if (options.paginationPattern) {
            lines.push(`${ind}page.listen.start(${pyStr(options.paginationPattern)})`);
          }
        } else if (step.url) {
          if (options.capturePending) {
            lines.push(`${ind}page = page.browser.new_tab()`);
            lines.push(`${ind}page.listen.start(pending, method=True)`);
            lines.push(`${ind}page.get(${browserUrl(step.url, 'SITE_URL_' + n)})`);
          } else if (options.paginationPattern) {
            lines.push(`${ind}page = page.browser.new_tab()`);
            lines.push(`${ind}page.listen.start(${pyStr(options.paginationPattern)})`);
            lines.push(`${ind}page.get(${browserUrl(step.url, 'SITE_URL_' + n)})`);
          } else {
            lines.push(`${ind}page = page.browser.new_tab(${browserUrl(step.url, 'SITE_URL_' + n)})`);
          }
        } else {
          lines.push(`${ind}page = page.latest_tab`);
          if (options.capturePending) {
            lines.push(`${ind}page.listen.start(pending, method=True)`);
          } else if (options.paginationPattern) {
            lines.push(`${ind}page.listen.start(${pyStr(options.paginationPattern)})`);
          }
        }
        break;
      case 'click':
        lines.push(`${ind}${pageOwner}.ele(${pyStr(dpSel)}).click()`);
        break;
      case 'dblclick':
        lines.push(`${ind}${pageOwner}.actions.move_to(${pageOwner}.ele(${pyStr(dpSel)})).click().click()`);
        break;
      case 'fill':
        lines.push(`${ind}${pageOwner}.ele(${pyStr(dpSel)}).input(${pythonSecretExpression(step.value) || pyStr(step.value || '')}, clear=True)`);
        break;
      case 'select':
        if (step.value) {
          lines.push(`${ind}${pageOwner}.ele(${pyStr(dpSel)}).select.by_value(${pyStr(step.value)})`);
        } else {
          lines.push(`${ind}${pageOwner}.ele(${pyStr(dpSel)}).select.by_text(${pyStr(step.optionText || '')})`);
        }
        break;
      case 'check':
        lines.push(`${ind}ele = ${pageOwner}.ele(${pyStr(dpSel)})`);
        lines.push(step.checked ? `${ind}if not ele.states.is_checked:\n${ind}    ele.click()` : `${ind}if ele.states.is_checked:\n${ind}    ele.click()`);
        break;
      case 'press': {
        const keyMap = { Enter: '\n', Tab: '\t', Escape: 'ESCAPE' };
        const mapped = keyMap[step.key] || step.key || '\n';
        if (dpSel && (step.key === 'Enter' || step.key === 'Tab')) {
          lines.push(`${ind}${pageOwner}.ele(${pyStr(dpSel)}).input(${pyStr(mapped)})`);
        } else {
          lines.push(`${ind}${pageOwner}.actions.key_down(${pyStr(step.key || 'ENTER')}).key_up(${pyStr(step.key || 'ENTER')})`);
        }
        break;
      }
      case 'upload':
        lines.push(`${ind}${pageOwner}.ele(${pyStr(dpSel)}).input(${pyStr((step.files && step.files[0]) || '/path/to/file')})`);
        break;
      case 'scroll':
        lines.push(`${ind}page.run_js("window.scrollTo(${Number(step.x) || 0}, ${Number(step.y) || 0})")`);
        break;
      case 'wait':
        lines.push(`${ind}time.sleep(${((Number(step.durationMs) || 1000) / 1000).toFixed(2)})`);
        break;
      case 'extract': {
        const field = step.fieldName || `field_${n}`;
        const attr = step.extractAttr || 'text';
        const multi = Boolean(step.extractMultiple);
        if (multi) {
          if (attr === 'text') {
            lines.push(`${ind}extracted_data[${pyStr(field)}] = [e.text.strip() for e in ${pageOwner}.eles(${pyStr(dpSel)})]`);
          } else if (attr === 'html') {
            lines.push(`${ind}extracted_data[${pyStr(field)}] = [e.inner_html for e in ${pageOwner}.eles(${pyStr(dpSel)})]`);
          } else {
            lines.push(`${ind}extracted_data[${pyStr(field)}] = [e.attr(${pyStr(attr)}) for e in ${pageOwner}.eles(${pyStr(dpSel)})]`);
          }
        } else {
          if (attr === 'text') {
            lines.push(`${ind}extracted_data[${pyStr(field)}] = ${pageOwner}.ele(${pyStr(dpSel)}).text.strip()`);
          } else if (attr === 'html') {
            lines.push(`${ind}extracted_data[${pyStr(field)}] = ${pageOwner}.ele(${pyStr(dpSel)}).inner_html`);
          } else {
            lines.push(`${ind}extracted_data[${pyStr(field)}] = ${pageOwner}.ele(${pyStr(dpSel)}).attr(${pyStr(attr)})`);
          }
        }
        break;
      }
      default:
        lines.push(`${ind}# 未处理的步骤类型: ${commentSafe(step.type)}`);
    }
  }

  function emitDrissionSetup(lines, steps, paginationPattern) {
    for (const { actions, captures } of setupGroups(steps)) {
      if (!actions.length && captures.length) {
        lines.push('    raise RuntimeError("缺少触发接口的操作步骤")');
        continue;
      }
      const switchesTab = actions.some((entry) => entry.step.type === 'new_tab');
      if (captures.length) {
        const patterns = captures.map(({ step }) => step.urlPattern || step.url || '');
        lines.push(`    pending = ${toPythonLiteral(patterns, 1)}`);
        if (!switchesTab) {
          lines.push('    page.listen.start(pending, method=True)');
        }
      }
      for (const { step, n } of actions) {
        emitDrissionStep(lines, step, n, '    ', {
          capturePending: captures.length > 0,
          paginationPattern
        });
      }
      if (captures.length) {
        lines.push('    deadline = time.monotonic() + 15');
        lines.push('    while pending:');
        lines.push('        remaining = deadline - time.monotonic()');
        lines.push('        packet = page.listen.wait(timeout=remaining, raise_err=False) if remaining > 0 else None');
        lines.push('        if not packet: raise TimeoutError(f"未收到接口响应 {pending}")');
        lines.push('        matched = next((p for p in pending if p in packet.url), None)');
        lines.push('        if matched is not None:');
        lines.push('            api_responses.append({"url": packet.url, "data": packet.response.body})');
        lines.push('            pending.remove(matched)');
        if (paginationPattern) lines.push(`    page.listen.start(${pyStr(paginationPattern)})`);
        else lines.push('    page.listen.stop()');
      }
    }
  }

  function exportDrissionPagePython(steps, meta) {
    const pagination = getPaginationConfig(meta);
    const hasExtract = steps.some((s) => s.type === 'extract');
    const hasApiStep = steps.some((s) => s.type === 'api_capture');
    const needsEnv = browserNeedsEnv(steps, pagination);
    const hasWait = steps.some((s) => s.type === 'wait') || Boolean(pagination) || hasApiStep;

    const lines = [];
    if (needsEnv) lines.push('import os');
    if (pagination && (pagination.outputFormat === 'json' || pagination.mode === 'infinite_scroll' || pagination.listenApiPattern || hasApiStep)) lines.push('import json');
    if (pagination && pagination.outputFormat === 'csv') lines.push('import csv');
    if (hasWait) lines.push('import time');
    lines.push('from DrissionPage import ChromiumPage', '', '');

    if (pagination) {
      lines.push(`MAX_PAGES = ${pagination.maxPages}`);
      lines.push(`WAIT_SECONDS = ${(pagination.waitAfterPageMs / 1000).toFixed(2)}`);
      if (pagination.mode === 'url_param' && pagination.urlTemplate) {
        lines.push(`URL_TEMPLATE = ${browserUrl(pagination.urlTemplate, 'SITE_URL_TEMPLATE')}`);
      }
      lines.push('', '');
    }

    lines.push('def run():', '    page = ChromiumPage()', '    browser = page.browser');
    if (!pagination && hasExtract) lines.push('    extracted_data = {}');
    if (pagination) lines.push('    all_results = []');
    if (hasApiStep || (pagination && pagination.listenApiPattern)) lines.push('    api_responses = []');

    if (pagination && pagination.listenApiPattern) {
      lines.push(`    page.listen.start(${pyStr(pagination.listenApiPattern)})`);
    }

    const { setupSteps, extractSteps } = splitStepsForPagination(steps, pagination);
    emitDrissionSetup(lines, setupSteps, pagination?.listenApiPattern);

    if (pagination) {
      const ind = '        ';
      lines.push('');
      lines.push(`    # ========== 列表翻页循环模板 (${pagination.mode}) ==========`);
      if (pagination.mode === 'infinite_scroll') {
        emitPythonScroll(lines, ind, extractSteps, pagination, 'drission');
      } else {
        const endPage = pagination.startPage + pagination.maxPages;
        lines.push(`    for page_num in range(${pagination.startPage}, ${endPage}):`);
        lines.push(`${ind}print(f"正在采集第 {page_num} 页...")`);
        if (pagination.mode === 'url_param' && pagination.urlTemplate) {
          lines.push(`${ind}page.get(URL_TEMPLATE.replace("{page}", str(page_num)))`);
          lines.push(`${ind}time.sleep(WAIT_SECONDS)`);
          if (pagination.listenApiPattern) {
            lines.push(`${ind}pkt = page.listen.wait(timeout=5)`);
            lines.push(`${ind}if pkt:`);
            lines.push(`${ind}    api_responses.append({"page": page_num, "url": pkt.url, "data": pkt.response.body})`);
          }
        } else if (pagination.listenApiPattern) {
          lines.push(`${ind}pkt = page.listen.wait(timeout=1 if page_num == ${pagination.startPage} else 5)`);
          lines.push(`${ind}if pkt:`);
          lines.push(`${ind}    api_responses.append({"page": page_num, "url": pkt.url, "data": pkt.response.body})`);
        }

        emitDrissionExtractBlock(lines, ind, extractSteps, pagination, 'page_num');

        if (pagination.mode === 'next_button') {
          const nextSel = drissionSelectorStr(pagination.nextButtonSelector) || 'css:.next-page';
          lines.push('');
          lines.push(`${ind}if page_num >= ${endPage - 1}:`);
          lines.push(`${ind}    break`);
          const nextOwner = frameScope(lines, pagination.nextButtonSelector, 'next_frame', ind, 'drission');
          lines.push(`${ind}next_btn = ${nextOwner}.ele(${pyStr(nextSel)}, timeout=3)`);
          lines.push(`${ind}if not next_btn or not next_btn.states.is_displayed:`);
          lines.push(`${ind}    print("未找到「下一页」按钮，结束翻页")`);
          lines.push(`${ind}    break`);
          lines.push(`${ind}next_btn.click()`);
          lines.push(`${ind}time.sleep(WAIT_SECONDS)`);
        }
      }

      lines.push('');
      appendPythonSaveSnippet(lines, '    ', 'all_results', pagination.outputFormat);
      if (pagination.listenApiPattern || hasApiStep) {
        lines.push('    if api_responses:');
        lines.push('        with open("crawled_api_responses.json", "w", encoding="utf-8") as f:');
        lines.push('            json.dump(api_responses, f, ensure_ascii=False, indent=2)');
        lines.push('    print(f"共监听到 {len(api_responses)} 条目标 API 响应，已保存到 crawled_api_responses.json")');
      }
    } else {
      lines.push('');
      if (hasExtract) lines.push('    print("采集结果:", extracted_data)');
      if (hasApiStep) lines.push('    print(f"共监听 {len(api_responses)} 条 API 响应")');
    }

    lines.push('    browser.quit()', '', '', 'if __name__ == "__main__":', '    run()');
    return lines.join('\n') + '\n';
  }

  function emitDrissionExtractBlock(lines, ind, extractSteps, pagination, pageExpr) {
    const results = pagination.mode === 'infinite_scroll' ? 'batch' : 'all_results';
    const itemSel = pagination.itemSelector ? drissionSelectorStr(pagination.itemSelector) : '';
    if (itemSel) {
      const itemOwner = frameScope(lines, pagination.itemSelector, 'item_frame', ind, 'drission');
      lines.push(`${ind}cards = ${itemOwner}.eles(${pyStr(itemSel)})`);
      lines.push(`${ind}for card in cards:`);
      lines.push(`${ind}    row = {"page": ${pageExpr}}`);
      if (extractSteps.length === 0) {
        lines.push(`${ind}    row["text"] = card.text.strip()`);
      } else {
        extractSteps.forEach((es, idx) => {
          const field = es.fieldName || `field_${idx + 1}`;
          const attr = es.extractAttr || 'text';
          const picked = pickBestCardChildSelector(es, pagination.itemSelector);
          const dpSel = drissionSelectorStr(picked.selector);
          if (picked.warning) {
            lines.push(`${ind}    # ${picked.warning}`);
          }
          lines.push(`${ind}    sub = card.ele(${pyStr(dpSel)}, timeout=0.5)`);
          if (attr === 'text') {
            lines.push(`${ind}    row[${pyStr(field)}] = sub.text.strip() if sub else ""`);
          } else if (attr === 'html') {
            lines.push(`${ind}    row[${pyStr(field)}] = sub.inner_html if sub else ""`);
          } else {
            lines.push(`${ind}    row[${pyStr(field)}] = sub.attr(${pyStr(attr)}) if sub else ""`);
          }
        });
      }
      lines.push(`${ind}    ${results}.append(row)`);
      return;
    }

    if (extractSteps.length === 0) {
      lines.push(`${ind}${results}.append({"page": ${pageExpr}, "url": page.url})`);
      return;
    }

    lines.push(`${ind}page_record = {"page": ${pageExpr}}`);
    extractSteps.forEach((es, idx) => {
      const pageOwner = frameScope(lines, es, `field_frame_${idx + 1}`, ind, 'drission');
      const field = es.fieldName || `field_${idx + 1}`;
      const attr = es.extractAttr || 'text';
      const dpSel = drissionSelectorStr(getPrimarySelector(es));
      const multi = Boolean(es.extractMultiple);
      if (multi) {
        if (attr === 'text') {
          lines.push(`${ind}page_record[${pyStr(field)}] = [e.text.strip() for e in ${pageOwner}.eles(${pyStr(dpSel)})]`);
        } else if (attr === 'html') {
          lines.push(`${ind}page_record[${pyStr(field)}] = [e.inner_html for e in ${pageOwner}.eles(${pyStr(dpSel)})]`);
        } else {
          lines.push(`${ind}page_record[${pyStr(field)}] = [e.attr(${pyStr(attr)}) for e in ${pageOwner}.eles(${pyStr(dpSel)})]`);
        }
      } else {
        lines.push(`${ind}ele_${idx + 1} = ${pageOwner}.ele(${pyStr(dpSel)}, timeout=2)`);
        if (attr === 'text') {
          lines.push(`${ind}page_record[${pyStr(field)}] = ele_${idx + 1}.text.strip() if ele_${idx + 1} else ""`);
        } else if (attr === 'html') {
          lines.push(`${ind}page_record[${pyStr(field)}] = ele_${idx + 1}.inner_html if ele_${idx + 1} else ""`);
        } else {
          lines.push(`${ind}page_record[${pyStr(field)}] = ele_${idx + 1}.attr(${pyStr(attr)}) if ele_${idx + 1} else ""`);
        }
      }
    });
    lines.push(`${ind}${results}.append(page_record)`);
  }

  function exportPlaywrightJs(steps, meta) {
    const pagination = getPaginationConfig(meta);
    const hasExtract = steps.some((s) => s.type === 'extract');
    const hasApiStep = steps.some((s) => s.type === 'api_capture');
    const needsEnv = browserNeedsEnv(steps, pagination);

    const lines = ["const { chromium } = require('playwright');"];
    if (needsEnv) {
      lines.push('function requiredEnv(name) {');
      lines.push('  if (!process.env[name]) throw new Error("请设置环境变量 " + name);');
      lines.push('  return process.env[name];');
      lines.push('}');
    }
    if (pagination && (pagination.outputFormat !== 'console' || pagination.listenApiPattern || hasApiStep)) {
      lines.push("const fs = require('fs');");
    }
    lines.push(
      '',
      '(async () => {',
      '  const browser = await chromium.launch({ headless: false });',
      '  const context = await browser.newContext();',
      '  let page = await context.newPage();'
    );
    if (!pagination && hasExtract) lines.push('  const extractedData = {};');
    if (pagination) lines.push('  const allResults = [];');
    if (hasApiStep || pagination?.listenApiPattern) {
      lines.push(
        '  const apiResponses = [];',
        '  const savedResponses = new WeakSet();',
        '  async function saveResponse(resp) {',
        '    if (savedResponses.has(resp)) return;',
        '    savedResponses.add(resp);',
        '    const text = await resp.text();',
        '    let data = text;',
        '    try { data = JSON.parse(text); } catch { /* Non-JSON response */ }',
        '    apiResponses.push({ url: resp.url(), data });',
        '  }'
      );
    }
    if (pagination?.listenApiPattern) {
      lines.push('  const apiResponseTasks = [];');
      lines.push('  context.on("response", (resp) => {');
      lines.push(`    if (resp.url().includes(${jsStr(pagination.listenApiPattern)}) && resp.ok()) {`);
      lines.push('      apiResponseTasks.push(saveResponse(resp).catch(error => console.error("读取接口响应失败", error)));');
      lines.push('    }');
      lines.push('  });');
    }

    const { setupSteps, extractSteps } = splitStepsForPagination(steps, pagination);
    if (setupSteps.some((step) => step.opensPopup)) lines.push('  let pendingPopup;');
    emitPlaywrightJsSetup(lines, setupSteps);

    if (pagination) {
      const endPage = pagination.startPage + pagination.maxPages;
      lines.push('');
      lines.push(`  // ========== 列表翻页循环模板 (${pagination.mode}) ==========`);
      lines.push(`  const MAX_PAGES = ${pagination.maxPages};`);
      lines.push(`  const WAIT_AFTER_PAGE_MS = ${pagination.waitAfterPageMs};`);

      if (pagination.mode === 'infinite_scroll') {
        lines.push(`  const scrollList = ${scrollList.toString()};`);
        lines.push('  const seen = new Set();');
        lines.push('  let stalled = 0;');
        lines.push('  for (let round = 0; round <= MAX_PAGES; round++) {');
        lines.push('    const batch = [];');
        lines.push('    const start = allResults.length;');
        emitPlaywrightJsExtractBlock(lines, '    ', extractSteps, pagination, `${pagination.startPage} + round`);
        lines.push('    const batchKeys = new Set();');
        lines.push('    for (const row of batch) {');
        lines.push("      const key = JSON.stringify({ ...row, page: undefined });");
        lines.push('      if (!seen.has(key)) allResults.push(row);');
        lines.push('      batchKeys.add(key);');
        lines.push('    }');
        lines.push('    for (const key of batchKeys) seen.add(key);');
        lines.push('    if (round === MAX_PAGES || (stalled >= 2 && allResults.length === start)) break;');
        lines.push(pagination.itemSelector
          ? '    const moved = cards.length ? await cards[0].evaluate(scrollList) : await page.evaluate(scrollList);'
          : '    const moved = await page.evaluate(scrollList);');
        lines.push('    stalled = moved ? 0 : stalled + 1;');
        lines.push('    await page.waitForTimeout(WAIT_AFTER_PAGE_MS);');
        lines.push('  }');
      } else {
        lines.push(`  for (let pageNum = ${pagination.startPage}; pageNum < ${endPage}; pageNum++) {`);
        lines.push('    console.log(`正在采集第 ${pageNum} 页...`);');
        if (pagination.mode === 'url_param' && pagination.urlTemplate) {
          lines.push(`    const url = ${browserUrl(pagination.urlTemplate, 'SITE_URL_TEMPLATE', true)}.replace('{page}', String(pageNum));`);
          lines.push("    await page.goto(url, { waitUntil: 'domcontentloaded' });");
          lines.push('    await page.waitForTimeout(WAIT_AFTER_PAGE_MS);');
        }
        emitPlaywrightJsExtractBlock(lines, '    ', extractSteps, pagination, 'pageNum');
        if (pagination.mode === 'next_button') {
          const nextSel = playwrightSelectorStr(pagination.nextButtonSelector) || '.next-page';
          lines.push(`    if (pageNum >= ${endPage - 1}) break;`);
          const nextOwner = frameScope(lines, pagination.nextButtonSelector, 'next_frame', '    ', 'js');
          lines.push(`    const nextBtn = ${nextOwner}.locator(${jsStr(nextSel)}).first();`);
          lines.push('    if ((await nextBtn.count()) === 0 || !(await nextBtn.isVisible()) || !(await nextBtn.isEnabled())) break;');
          if (pagination.listenApiPattern) {
            lines.push('    await Promise.all([');
            lines.push(`      page.waitForResponse((r) => r.url().includes(${jsStr(pagination.listenApiPattern)}), { timeout: 15000 }),`);
            lines.push('      nextBtn.click()');
            lines.push('    ]);');
          } else {
            lines.push('    await nextBtn.click();');
          }
          lines.push('    await page.waitForTimeout(WAIT_AFTER_PAGE_MS);');
        }
        lines.push('  }');
      }

      lines.push('');
      if (pagination.listenApiPattern) lines.push('  await Promise.all(apiResponseTasks);');
      if (pagination.outputFormat === 'csv') {
        lines.push('  if (allResults.length > 0) {');
        lines.push('    const headers = Object.keys(allResults[0]);');
        lines.push('    const esc = (v) => `"${String(v == null ? \'\' : (typeof v === \'object\' ? JSON.stringify(v) : v)).replace(/"/g, \'""\')}"`;');
        lines.push("    const csvLines = [headers.map(esc).join(','), ...allResults.map((row) => headers.map((h) => esc(row[h])).join(','))];");
        lines.push("    fs.writeFileSync('crawled_data.csv', '\\ufeff' + csvLines.join('\\n'), 'utf8');");
        lines.push("    console.log('已保存 crawled_data.csv，条数:', allResults.length);");
        lines.push('  }');
      } else if (pagination.outputFormat === 'json') {
        lines.push("  fs.writeFileSync('crawled_data.json', JSON.stringify(allResults, null, 2), 'utf8');");
        lines.push("  console.log('已保存 crawled_data.json，条数:', allResults.length);");
      } else {
        lines.push("  console.log('采集总数:', allResults.length, allResults.slice(0, 3));");
      }
      if (pagination.listenApiPattern || hasApiStep) {
        lines.push('  if (apiResponses.length > 0) {');
        lines.push("    fs.writeFileSync('crawled_api_responses.json', JSON.stringify(apiResponses, null, 2), 'utf8');");
        lines.push("    console.log('已保存 crawled_api_responses.json，条数:', apiResponses.length);");
        lines.push('  }');
      }
    } else {
      lines.push('');
      if (hasExtract) lines.push("  console.log('采集结果:', extractedData);");
      if (hasApiStep) lines.push("  console.log('拦截接口数:', apiResponses.length);");
    }

    lines.push('  await browser.close();', '})();');
    return lines.join('\n') + '\n';
  }

  function emitPlaywrightJsExtractBlock(lines, ind, extractSteps, pagination, pageExpr) {
    const results = pagination.mode === 'infinite_scroll' ? 'batch' : 'allResults';
    const itemSel = pagination.itemSelector ? playwrightSelectorStr(pagination.itemSelector) : '';
    if (itemSel) {
      const itemOwner = frameScope(lines, pagination.itemSelector, 'item_frame', ind, 'js');
      lines.push(`${ind}const cards = await ${itemOwner}.locator(${jsStr(itemSel)}).all();`);
      lines.push(`${ind}for (const card of cards) {`);
      lines.push(`${ind}  const row = { page: ${pageExpr} };`);
      if (extractSteps.length === 0) {
        lines.push(`${ind}  row.text = (await card.innerText()).trim();`);
      } else {
        extractSteps.forEach((es, idx) => {
          const field = es.fieldName || `field_${idx + 1}`;
          const attr = es.extractAttr || 'text';
          const picked = pickBestCardChildSelector(es, pagination.itemSelector);
          const pwSel = playwrightSelectorStr(picked.selector);
          if (picked.warning) {
            lines.push(`${ind}  // ${picked.warning}`);
          }
          lines.push(`${ind}  const sub${idx + 1} = card.locator(${jsStr(pwSel)}).first();`);
          if (attr === 'text') {
            lines.push(`${ind}  row[${jsStr(field)}] = (await sub${idx + 1}.count()) > 0 ? (await sub${idx + 1}.innerText()).trim() : '';`);
          } else if (attr === 'html') {
            lines.push(`${ind}  row[${jsStr(field)}] = (await sub${idx + 1}.count()) > 0 ? await sub${idx + 1}.innerHTML() : '';`);
          } else {
            lines.push(`${ind}  row[${jsStr(field)}] = (await sub${idx + 1}.count()) > 0 ? await sub${idx + 1}.getAttribute(${jsStr(attr)}) : '';`);
          }
        });
      }
      lines.push(`${ind}  ${results}.push(row);`);
      lines.push(`${ind}}`);
      return;
    }

    if (extractSteps.length === 0) {
      lines.push(`${ind}${results}.push({ page: ${pageExpr}, url: page.url() });`);
      return;
    }

    lines.push(`${ind}const pageRecord = { page: ${pageExpr} };`);
    extractSteps.forEach((es, idx) => {
      const pageOwner = frameScope(lines, es, `field_frame_${idx + 1}`, ind, 'js');
      const field = es.fieldName || `field_${idx + 1}`;
      const attr = es.extractAttr || 'text';
      const pwSel = playwrightSelectorStr(getPrimarySelector(es));
      const multi = Boolean(es.extractMultiple);
      if (multi) {
        if (attr === 'text') {
          lines.push(`${ind}pageRecord[${jsStr(field)}] = (await ${pageOwner}.locator(${jsStr(pwSel)}).allInnerTexts()).map((t) => t.trim());`);
        } else {
          lines.push(`${ind}pageRecord[${jsStr(field)}] = await ${pageOwner}.locator(${jsStr(pwSel)}).evaluateAll((els, a) => els.map((e) => a === 'html' ? e.innerHTML : e.getAttribute(a)), ${jsStr(attr)});`);
        }
      } else {
        if (attr === 'text') {
          lines.push(`${ind}pageRecord[${jsStr(field)}] = (await ${pageOwner}.locator(${jsStr(pwSel)}).first().innerText()).trim();`);
        } else if (attr === 'html') {
          lines.push(`${ind}pageRecord[${jsStr(field)}] = await ${pageOwner}.locator(${jsStr(pwSel)}).first().innerHTML();`);
        } else {
          lines.push(`${ind}pageRecord[${jsStr(field)}] = await ${pageOwner}.locator(${jsStr(pwSel)}).first().getAttribute(${jsStr(attr)});`);
        }
      }
    });
    lines.push(`${ind}${results}.push(pageRecord);`);
  }

  function emitPlaywrightJsSetup(lines, steps) {
    const emitStep = (step, n) => {
      const sel = getPrimarySelector(step);
      const pwSel = playwrightSelectorStr(sel);
      lines.push('', `  // Step ${n}: ${commentSafe(step.label || step.type)}`);
      const scope = frameScope(lines, step, `frame_${n}`, '  ', 'js');
      if (step.opensPopup) lines.push("  pendingPopup = page.waitForEvent('popup', { timeout: 15000 });");
      const locator = `${scope}.locator(${jsStr(pwSel)})`;
      switch (step.type) {
        case 'goto':
          lines.push(`  await page.goto(${browserUrl(step.url, 'SITE_URL_' + n, true)}, { waitUntil: 'domcontentloaded' });`);
          break;
        case 'new_tab':
          if (step.fromPopup) {
            lines.push('  page = await pendingPopup;');
            lines.push("  await page.waitForLoadState('domcontentloaded');");
          } else {
            lines.push('  page = await context.newPage();');
            if (step.url) lines.push(`  await page.goto(${browserUrl(step.url, 'SITE_URL_' + n, true)}, { waitUntil: 'domcontentloaded' });`);
          }
          break;
        case 'click':
          lines.push(`  await ${locator}.first().click();`);
          break;
        case 'dblclick':
          lines.push(`  await ${locator}.first().dblclick();`);
          break;
        case 'fill':
          lines.push(`  await ${locator}.first().fill(${jsSecretExpression(step.value) || jsStr(step.value || '')});`);
          break;
        case 'select':
          lines.push(step.value
            ? `  await ${locator}.first().selectOption(${jsStr(step.value)});`
            : `  await ${locator}.first().selectOption({ label: ${jsStr(step.optionText || '')} });`);
          break;
        case 'check':
          lines.push(step.checked ? `  await ${locator}.first().check();` : `  await ${locator}.first().uncheck();`);
          break;
        case 'press':
          lines.push(pwSel ? `  await ${locator}.first().press(${jsStr(step.key || 'Enter')});` : `  await page.keyboard.press(${jsStr(step.key || 'Enter')});`);
          break;
        case 'upload':
          lines.push(`  await ${locator}.first().setInputFiles(${jsStr((step.files && step.files[0]) || '/path/to/file')});`);
          break;
        case 'scroll':
          lines.push(`  await page.evaluate(() => window.scrollTo(${Number(step.x) || 0}, ${Number(step.y) || 0}));`);
          break;
        case 'wait':
          lines.push(`  await page.waitForTimeout(${Number(step.durationMs) || 1000});`);
          break;
        case 'extract': {
          const field = step.fieldName || `field_${n}`;
          const attr = step.extractAttr || 'text';
          const multi = Boolean(step.extractMultiple);
          if (multi && attr === 'text') {
            lines.push(`  extractedData[${jsStr(field)}] = (await ${locator}.allInnerTexts()).map((text) => text.trim());`);
          } else if (multi && attr === 'html') {
            lines.push(`  extractedData[${jsStr(field)}] = await ${locator}.evaluateAll((elements) => elements.map((element) => element.innerHTML));`);
          } else if (multi) {
            lines.push(`  extractedData[${jsStr(field)}] = await ${locator}.evaluateAll((elements, attribute) => elements.map((element) => element.getAttribute(attribute)), ${jsStr(attr)});`);
          } else if (attr === 'text') {
            lines.push(`  extractedData[${jsStr(field)}] = (await ${locator}.first().innerText()).trim();`);
          } else if (attr === 'html') {
            lines.push(`  extractedData[${jsStr(field)}] = await ${locator}.first().innerHTML();`);
          } else {
            lines.push(`  extractedData[${jsStr(field)}] = await ${locator}.first().getAttribute(${jsStr(attr)});`);
          }
          break;
        }
        default:
          lines.push(`  // 未处理的步骤类型: ${commentSafe(step.type)}`);
      }
    };

    for (const { actions, captures } of setupGroups(steps)) {
      if (!actions.length && captures.length) {
        lines.push("  throw new Error('缺少触发接口的操作步骤');");
        continue;
      }
      const switchesTab = actions.some((entry) => entry.step.type === 'new_tab');
      captures.forEach(({ step: capture, n }) => {
        const pattern = capture.urlPattern || capture.url || '';
        if (switchesTab) {
          lines.push(`  const pendingResp${n} = context.waitForEvent('response', { predicate: (r) => r.url().includes(${jsStr(pattern)}) && r.ok(), timeout: 15000 });`);
        } else {
          lines.push(`  const pendingResp${n} = page.waitForResponse((r) => r.url().includes(${jsStr(pattern)}) && r.ok(), { timeout: 15000 });`);
        }
      });
      for (const { step, n } of actions) emitStep(step, n);
      captures.forEach(({ n }) => {
        lines.push(`  await saveResponse(await pendingResp${n});`);
      });
    }
  }

  function emitSeleniumFrame(lines, target, ind) {
    if (target?.framePath?.length) {
      for (const css of target.framePath) {
        lines.push(`${ind}wait.until(EC.frame_to_be_available_and_switch_to_it((By.CSS_SELECTOR, ${pyStr(css)})))`);
      }
    } else if (target?.frameUrl) {
      lines.push(`${ind}matches = [f for f in driver.find_elements(By.CSS_SELECTOR, "iframe,frame") if f.get_attribute("src") == ${pyStr(target.frameUrl)}]`);
      lines.push(`${ind}if len(matches) != 1: raise RuntimeError("无法唯一定位录制时所在的 iframe")`);
      lines.push(`${ind}driver.switch_to.frame(matches[0])`);
    }
  }

  function emitSeleniumCapture(lines, paginationPattern) {
    lines.push(
      '        driver.execute_cdp_cmd("Network.enable", {})',
      '        api_responses = []',
      '        responses = {}',
      `        page_pattern = ${pyStr(paginationPattern)}`,
      '',
      '        def collect_api(pending=None):',
      '            for entry in driver.get_log("performance"):',
      '                event = json.loads(entry["message"])["message"]',
      '                params = event.get("params", {})',
      '                request_id = params.get("requestId")',
      '                if event["method"] == "Network.responseReceived":',
      '                    response = params["response"]',
      '                    url = response["url"]',
      '                    if params.get("type") not in ("Fetch", "XHR") or not 200 <= response["status"] < 300:',
      '                        continue',
      '                    if (page_pattern and page_pattern in url) or any(p in url for p in pending or ()):',
      '                        responses[request_id] = url',
      '                elif event["method"] == "Network.loadingFailed":',
      '                    responses.pop(request_id, None)',
      '                elif event["method"] == "Network.loadingFinished" and request_id in responses:',
      '                    url = responses.pop(request_id)',
      '                    try:',
      '                        result = driver.execute_cdp_cmd("Network.getResponseBody", {"requestId": request_id})',
      '                        data = result.get("body", "")',
      '                        if result.get("base64Encoded"):',
      '                            data = base64.b64decode(data).decode("utf-8", errors="replace")',
      '                        try:',
      '                            data = json.loads(data)',
      '                        except ValueError:',
      '                            pass',
      '                    except Exception:',
      '                        data = None',
      '                    api_responses.append({"url": url, "data": data})',
      '                    if pending:',
      '                        pending.difference_update([p for p in pending if p in url])',
      '            return not pending'
    );
  }

  function exportSeleniumPython(steps, meta) {
    const pagination = getPaginationConfig(meta);
    const captureApi = steps.some((step) => step.type === 'api_capture') || Boolean(pagination?.listenApiPattern);
    const hasExtract = steps.some((s) => s.type === 'extract');
    const hasSelect = steps.some((s) => s.type === 'select');
    const hasDblClick = steps.some((s) => s.type === 'dblclick');
    const hasPress = steps.some((s) => s.type === 'press');
    const hasWait = steps.some((s) => s.type === 'wait') || Boolean(pagination);
    const needsEnv = browserNeedsEnv(steps, pagination);

    const lines = [];
    if (needsEnv) lines.push('import os');
    if (captureApi) lines.push('import base64');
    if (captureApi || pagination?.outputFormat === 'json' || pagination?.mode === 'infinite_scroll') lines.push('import json');
    if (pagination && pagination.outputFormat === 'csv') lines.push('import csv');
    if (hasWait) lines.push('import time');
    lines.push(
      'from selenium import webdriver',
      'from selenium.webdriver.common.by import By',
      'from selenium.webdriver.support.ui import WebDriverWait',
      'from selenium.webdriver.support import expected_conditions as EC'
    );
    if (pagination) lines.push('from selenium.common.exceptions import NoSuchElementException');
    if (hasSelect) lines.push('from selenium.webdriver.support.ui import Select');
    if (hasDblClick) lines.push('from selenium.webdriver.common.action_chains import ActionChains');
    if (hasPress) lines.push('from selenium.webdriver.common.keys import Keys');

    lines.push('', '');
    if (pagination) {
      lines.push(`MAX_PAGES = ${pagination.maxPages}`);
      lines.push(`WAIT_SECONDS = ${(pagination.waitAfterPageMs / 1000).toFixed(2)}`);
      if (pagination.mode === 'url_param' && pagination.urlTemplate) {
        lines.push(`URL_TEMPLATE = ${browserUrl(pagination.urlTemplate, 'SITE_URL_TEMPLATE')}`);
      }
      lines.push('', '');
    }

    lines.push('def run():');
    if (captureApi) {
      lines.push('    options = webdriver.ChromeOptions()');
      lines.push('    options.set_capability("goog:loggingPrefs", {"performance": "ALL"})');
      lines.push('    driver = webdriver.Chrome(options=options)');
    } else {
      lines.push('    driver = webdriver.Chrome()');
    }
    lines.push('    wait = WebDriverWait(driver, 15)');
    if (!pagination && hasExtract) lines.push('    extracted_data = {}');
    if (pagination) lines.push('    all_results = []');
    lines.push('    try:');
    if (captureApi) emitSeleniumCapture(lines, pagination?.listenApiPattern || '');
    if (!steps.length && !pagination) lines.push('        pass');

    function byTuple(sel) {
      const by = sel && sel.type === 'xpath' ? 'By.XPATH' : 'By.CSS_SELECTOR';
      return `(${by}, ${pyStr((sel && sel.value) || '')})`;
    }

    function byArgs(sel) {
      const by = sel && sel.type === 'xpath' ? 'By.XPATH' : 'By.CSS_SELECTOR';
      return `${by}, ${pyStr((sel && sel.value) || '')}`;
    }

    const seleniumKeyMap = {
      Enter: 'Keys.ENTER',
      Tab: 'Keys.TAB',
      Escape: 'Keys.ESCAPE',
      ArrowDown: 'Keys.ARROW_DOWN',
      ArrowUp: 'Keys.ARROW_UP',
      ArrowLeft: 'Keys.ARROW_LEFT',
      ArrowRight: 'Keys.ARROW_RIGHT',
      Backspace: 'Keys.BACKSPACE'
    };

    const { setupSteps, extractSteps } = splitStepsForPagination(steps, pagination);
    function emitStep(step, n) {
      const sel = getPrimarySelector(step);
      lines.push('');
      lines.push(`        # Step ${n}: ${commentSafe(step.label || step.type)}`);
      if (step.isTopFrame === false) emitSeleniumFrame(lines, step, '        ');
      if (step.opensPopup) lines.push('        previous_handles = set(driver.window_handles)');

      switch (step.type) {
        case 'goto':
          lines.push(`        driver.get(${browserUrl(step.url, 'SITE_URL_' + n)})`);
          break;
        case 'new_tab':
          if (step.fromPopup) {
            lines.push('        new_handles = wait.until(lambda d: set(d.window_handles) - previous_handles)');
            lines.push('        if len(new_handles) != 1: raise RuntimeError("无法唯一定位新标签页")');
            lines.push('        driver.switch_to.window(new_handles.pop())');
            if (captureApi) lines.push('        driver.execute_cdp_cmd("Network.enable", {})');
            break;
          }
          lines.push("        driver.switch_to.new_window('tab')");
          if (captureApi) lines.push('        driver.execute_cdp_cmd("Network.enable", {})');
          if (step.url) lines.push(`        driver.get(${browserUrl(step.url, 'SITE_URL_' + n)})`);
          break;
        case 'click':
          lines.push(`        wait.until(EC.element_to_be_clickable(${byTuple(sel)})).click()`);
          break;
        case 'dblclick':
          lines.push(`        el = wait.until(EC.visibility_of_element_located(${byTuple(sel)}))`);
          lines.push('        ActionChains(driver).double_click(el).perform()');
          break;
        case 'fill':
          lines.push(`        el = wait.until(EC.visibility_of_element_located(${byTuple(sel)}))`);
          lines.push('        el.clear()');
          lines.push(`        el.send_keys(${pythonSecretExpression(step.value) || pyStr(step.value || '')})`);
          break;
        case 'select':
          if (step.value) {
            lines.push(`        Select(wait.until(EC.presence_of_element_located(${byTuple(sel)}))).select_by_value(${pyStr(step.value)})`);
          } else {
            lines.push(`        Select(wait.until(EC.presence_of_element_located(${byTuple(sel)}))).select_by_visible_text(${pyStr(step.optionText || '')})`);
          }
          break;
        case 'check':
          lines.push(`        el = wait.until(EC.element_to_be_clickable(${byTuple(sel)}))`);
          lines.push(step.checked ? '        if not el.is_selected():\n            el.click()' : '        if el.is_selected():\n            el.click()');
          break;
        case 'press': {
          const keyExpr = seleniumKeyMap[step.key] || pyStr(step.key || '');
          if (sel && sel.value) {
            lines.push(`        wait.until(EC.presence_of_element_located(${byTuple(sel)})).send_keys(${keyExpr})`);
          } else {
            lines.push(`        driver.switch_to.active_element.send_keys(${keyExpr})`);
          }
          break;
        }
        case 'upload':
          lines.push(`        wait.until(EC.presence_of_element_located(${byTuple(sel)})).send_keys(${pyStr((step.files && step.files[0]) || '/path/to/file')})`);
          break;
        case 'scroll':
          lines.push(`        driver.execute_script("window.scrollTo(${Number(step.x) || 0}, ${Number(step.y) || 0});")`);
          break;
        case 'wait':
          lines.push(`        time.sleep(${((Number(step.durationMs) || 1000) / 1000).toFixed(2)})`);
          break;
        case 'extract': {
          const field = step.fieldName || `field_${n}`;
          const attr = step.extractAttr || 'text';
          const multi = Boolean(step.extractMultiple);
          if (multi) {
            lines.push(`        els = driver.find_elements(${byArgs(sel)})`);
            if (attr === 'text') {
              lines.push(`        extracted_data[${pyStr(field)}] = [e.text.strip() for e in els]`);
            } else if (attr === 'html') {
              lines.push(`        extracted_data[${pyStr(field)}] = [e.get_attribute("innerHTML") for e in els]`);
            } else {
              lines.push(`        extracted_data[${pyStr(field)}] = [e.get_attribute(${pyStr(attr)}) for e in els]`);
            }
          } else {
            lines.push(`        el = wait.until(EC.presence_of_element_located(${byTuple(sel)}))`);
            if (attr === 'text') {
              lines.push(`        extracted_data[${pyStr(field)}] = el.text.strip()`);
            } else if (attr === 'html') {
              lines.push(`        extracted_data[${pyStr(field)}] = el.get_attribute("innerHTML")`);
            } else {
              lines.push(`        extracted_data[${pyStr(field)}] = el.get_attribute(${pyStr(attr)})`);
            }
          }
          break;
        }
        default:
          lines.push(`        # 未处理的步骤类型: ${commentSafe(step.type)}`);
      }
      if (step.isTopFrame === false) lines.push('        driver.switch_to.default_content()');
    }

    for (const { actions, captures } of setupGroups(setupSteps)) {
      if (!actions.length && captures.length) {
        lines.push('        raise RuntimeError("缺少触发接口的操作步骤")');
        continue;
      }
      if (captures.length) lines.push('        collect_api()');
      for (const { step, n } of actions) emitStep(step, n);
      if (captures.length) {
        const patterns = captures.map(({ step }) => step.urlPattern || step.url || '');
        lines.push(`        pending = set(${toPythonLiteral(patterns, 2)})`);
        lines.push('        wait.until(lambda _: collect_api(pending), "未收到目标接口响应")');
      }
    }

    if (pagination) {
      const ind = '            ';
      const endPage = pagination.startPage + pagination.maxPages;
      lines.push('');
      lines.push(`        # ========== 列表翻页循环模板 (${pagination.mode}) ==========`);
      if (pagination.mode === 'infinite_scroll') {
        emitPythonScroll(lines, ind, extractSteps, pagination, 'selenium', byArgs);
      } else {
        lines.push(`        for page_num in range(${pagination.startPage}, ${endPage}):`);
        lines.push(`${ind}print(f"正在采集第 {page_num} 页...")`);
        if (pagination.mode === 'url_param' && pagination.urlTemplate) {
          lines.push(`${ind}driver.get(URL_TEMPLATE.replace("{page}", str(page_num)))`);
          lines.push(`${ind}time.sleep(WAIT_SECONDS)`);
        }
        if (pagination.listenApiPattern) lines.push(`${ind}collect_api()`);
        emitSeleniumExtractBlock(lines, ind, extractSteps, pagination, 'page_num', byArgs);
        if (pagination.mode === 'next_button') {
          const nextSel = pagination.nextButtonSelector || { type: 'css', value: '.next-page' };
          lines.push(`${ind}if page_num >= ${endPage - 1}:`);
          lines.push(`${ind}    break`);
          lines.push(`${ind}try:`);
          emitSeleniumFrame(lines, nextSel, ind + '    ');
          lines.push(`${ind}    next_btn = driver.find_element(${byArgs(nextSel)})`);
          lines.push(`${ind}    if not next_btn.is_displayed() or not next_btn.is_enabled():`);
          lines.push(`${ind}        break`);
          lines.push(`${ind}    next_btn.click()`);
          lines.push(`${ind}    time.sleep(WAIT_SECONDS)`);
          lines.push(`${ind}except NoSuchElementException:`);
          lines.push(`${ind}    break`);
          if (nextSel.frameUrl || nextSel.framePath?.length) {
            lines.push(`${ind}finally:`);
            lines.push(`${ind}    driver.switch_to.default_content()`);
          }
        }
      }
      lines.push('');
      appendPythonSaveSnippet(lines, '        ', 'all_results', pagination.outputFormat);
    } else {
      lines.push('');
      if (hasExtract) lines.push('        print("采集结果:", extracted_data)');
    }

    if (captureApi) {
      lines.push('        collect_api()');
      if (pagination) {
        lines.push('        with open("crawled_api_responses.json", "w", encoding="utf-8") as f:');
        lines.push('            json.dump(api_responses, f, ensure_ascii=False, indent=2)');
      }
      lines.push('        print(f"共拦截 {len(api_responses)} 条 API 响应")');
    }
    lines.push('    finally:', '        driver.quit()', '', '', 'if __name__ == "__main__":', '    run()');
    return lines.join('\n') + '\n';
  }

  function emitSeleniumExtractBlock(lines, ind, extractSteps, pagination, pageExpr, byArgs) {
    const results = pagination.mode === 'infinite_scroll' ? 'batch' : 'all_results';
    if (pagination.itemSelector) {
      emitSeleniumFrame(lines, pagination.itemSelector, ind);
      lines.push(`${ind}cards = driver.find_elements(${byArgs(pagination.itemSelector)})`);
      lines.push(`${ind}for card in cards:`);
      lines.push(`${ind}    row = {"page": ${pageExpr}}`);
      if (extractSteps.length === 0) {
        lines.push(`${ind}    row["text"] = card.text.strip()`);
      } else {
        extractSteps.forEach((es, idx) => {
          const field = es.fieldName || `field_${idx + 1}`;
          const attr = es.extractAttr || 'text';
          const picked = pickBestCardChildSelector(es, pagination.itemSelector);
          if (picked.warning) {
            lines.push(`${ind}    # ${picked.warning}`);
          }
          lines.push(`${ind}    found = card.find_elements(${byArgs(picked.selector)})`);
          if (attr === 'text') {
            lines.push(`${ind}    row[${pyStr(field)}] = found[0].text.strip() if found else ""`);
          } else if (attr === 'html') {
            lines.push(`${ind}    row[${pyStr(field)}] = found[0].get_attribute("innerHTML") if found else ""`);
          } else {
            lines.push(`${ind}    row[${pyStr(field)}] = found[0].get_attribute(${pyStr(attr)}) if found else ""`);
          }
        });
      }
      lines.push(`${ind}    ${results}.append(row)`);
      if (pagination.itemSelector.frameUrl || pagination.itemSelector.framePath?.length) {
        lines.push(`${ind}driver.switch_to.default_content()`);
      }
      return;
    }

    if (extractSteps.length === 0) {
      lines.push(`${ind}${results}.append({"page": ${pageExpr}, "url": driver.current_url})`);
      return;
    }

    lines.push(`${ind}page_record = {"page": ${pageExpr}}`);
    extractSteps.forEach((es, idx) => {
      if (es.isTopFrame === false) emitSeleniumFrame(lines, es, ind);
      const field = es.fieldName || `field_${idx + 1}`;
      const attr = es.extractAttr || 'text';
      const multi = Boolean(es.extractMultiple);
      lines.push(`${ind}els_${idx + 1} = driver.find_elements(${byArgs(getPrimarySelector(es))})`);
      if (multi) {
        if (attr === 'text') {
          lines.push(`${ind}page_record[${pyStr(field)}] = [e.text.strip() for e in els_${idx + 1}]`);
        } else if (attr === 'html') {
          lines.push(`${ind}page_record[${pyStr(field)}] = [e.get_attribute("innerHTML") for e in els_${idx + 1}]`);
        } else {
          lines.push(`${ind}page_record[${pyStr(field)}] = [e.get_attribute(${pyStr(attr)}) for e in els_${idx + 1}]`);
        }
      } else {
        if (attr === 'text') {
          lines.push(`${ind}page_record[${pyStr(field)}] = els_${idx + 1}[0].text.strip() if els_${idx + 1} else ""`);
        } else if (attr === 'html') {
          lines.push(`${ind}page_record[${pyStr(field)}] = els_${idx + 1}[0].get_attribute("innerHTML") if els_${idx + 1} else ""`);
        } else {
          lines.push(`${ind}page_record[${pyStr(field)}] = els_${idx + 1}[0].get_attribute(${pyStr(attr)}) if els_${idx + 1} else ""`);
        }
      }
      if (es.isTopFrame === false) lines.push(`${ind}driver.switch_to.default_content()`);
    });
    lines.push(`${ind}${results}.append(page_record)`);
  }

  function exportPythonRequests(steps, meta) {
    const reqs = Array.isArray(meta && meta.networkRequests) ? meta.networkRequests : [];
    const pagination = getPaginationConfig(meta);
    const jsonReqs = reqs.filter((r) => r.isJson);
    const selectedReqs = jsonReqs.length > 0 ? jsonReqs : reqs;

    const lines = [
      ...(pagination ? ['import json', 'import time'] : []),
      'import requests',
      '',
      '',
      'def run():',
      '    session = requests.Session()',
      '    session.headers.update({',
      '        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"',
      '    })'
    ];

    let targetReq = selectedReqs[0];
    if (pagination && (pagination.boundRequestId || pagination.listenApiPattern)) {
      const pattern = pagination.listenApiPattern;
      targetReq = pagination.boundRequestId
        ? reqs.find((req) => req.id === pagination.boundRequestId)
        : reqs.find((req) => req.url.split('?')[0].endsWith(pattern)) || reqs.find((req) => req.url.includes(pattern));
      if (!targetReq) {
        return '# 未找到绑定的翻页接口，请在网络抓包中重新绑定后再导出。\n';
      }
    }

    if (!selectedReqs.length) {
      return '# 请先开启抓包并触发需要导出的 XHR/Fetch 接口。\n';
    }
    const requestsToExport = pagination ? [targetReq] : selectedReqs.slice(0, 12);
    const invalidIndex = requestsToExport.findIndex((request) => !networkUtils.isReplayableRequest(request));
    if (invalidIndex >= 0) {
      return `raise RuntimeError("第 ${invalidIndex + 1} 个接口不可直接重放，请检查请求方法、截断、文件或二进制数据")\n`;
    }
    if (pagination) {
      const rawMethod = networkUtils.normalizeMethod(targetReq.method);
      const method = rawMethod.toLowerCase();
      const standardMethods = new Set(['get', 'post', 'put', 'delete', 'patch', 'head', 'options']);
      const callExpr = standardMethods.has(method)
        ? `session.${method}(base_url`
        : `session.request(${pyStr(rawMethod)}, base_url`;
      const parsedUrl = parsePaginatedApiUrl(targetReq.url);
      const reqHeaders = targetReq.requestHeaders || {};
      const bodyStr = targetReq.requestBody || '';
      const hasBody = Boolean(bodyStr) && !['get', 'head'].includes(method);
      let parsedJsonBody = null;
      if (hasBody) {
        try {
          parsedJsonBody = JSON.parse(bodyStr);
        } catch (_err) {
          parsedJsonBody = null;
        }
      }

      const isForm = hasBody && networkUtils.isUrlEncoded(targetReq);
      const formPairs = isForm ? Array.from(new URLSearchParams(bodyStr)) : [];
      const fields = isForm ? Object.fromEntries(formPairs) : parsedJsonBody;
      const pagePath = networkUtils.findPagePath(fields);
      // An existing query key takes precedence over differently named business fields.
      const updateBody = pagePath && (!parsedUrl.pageKey || pagePath.at(-1) === parsedUrl.pageKey);
      const queryKey = parsedUrl.pageKey || (!pagePath && networkUtils.defaultPageKey(parsedUrl.params));

      lines.push('    all_results = []');
      lines.push(`    # 基于抓包接口生成翻页循环模板: [${rawMethod}] ${commentSafe(targetReq.pathname || targetReq.url)}`);
      lines.push(`    base_url = ${pyStr(parsedUrl.baseUrl)}`);
      lines.push(`    headers = ${toPythonLiteral(reqHeaders, 1, 'HEADER')}`);
      lines.push(`    base_params = ${toPythonLiteral(parsedUrl.params, 1, 'QUERY')}`);
      if (isForm) {
        const pairs = formPairs.map(([key, value]) => `(${pyStr(key)}, ${toPythonLiteral(value, 0, 'BODY_' + key)})`);
        lines.push(`    base_pairs = [${pairs.join(', ')}]`);
      } else if (hasBody && parsedJsonBody !== null) {
        lines.push(`    base_payload = ${toPythonLiteral(parsedJsonBody, 1, 'BODY')}`);
      } else if (hasBody) {
        lines.push(`    raw_body = ${toPythonLiteral(bodyStr, 1, 'BODY')}`);
      }

      lines.push(`    for page_num in range(${pagination.startPage}, ${pagination.startPage + pagination.maxPages}):`);
      lines.push('        params = dict(base_params)');
      if (queryKey) lines.push(`        params[${pyStr(queryKey)}] = page_num`);
      let bodyArg = '';
      if (isForm) {
        lines.push(updateBody
          ? `        body_pairs = [(key, str(page_num) if key == ${pyStr(pagePath[0])} else value) for key, value in base_pairs]`
          : '        body_pairs = base_pairs');
        bodyArg = ', data=urlencode(body_pairs).encode("utf-8")';
      } else if (hasBody && parsedJsonBody !== null) {
        if (updateBody) {
          const value = pagePath.reduce((obj, key) => obj[key], parsedJsonBody);
          const pageValue = typeof value === 'string' ? 'str(page_num)' : 'page_num';
          lines.push(`        ${pythonPathExpression('base_payload', pagePath)} = ${pageValue}`);
        }
        bodyArg = ', json=base_payload';
      } else if (hasBody) {
        bodyArg = ', data=raw_body.encode("utf-8")';
      }
      lines.push(`        resp = ${callExpr}, headers=headers, params=params${bodyArg}, timeout=15)`);
      lines.push('        resp.raise_for_status()');
      lines.push('        data = resp.json() if "json" in resp.headers.get("content-type", "") else resp.text');
      lines.push('        all_results.append({"page": page_num, "data": data})');
      lines.push(`        time.sleep(${(pagination.waitAfterPageMs / 1000).toFixed(2)})`);
      lines.push('');
      if (isForm) {
        lines.unshift('from urllib.parse import urlencode');
      }
      if (pagination.outputFormat === 'csv') {
        lines.push('    if all_results:');
        lines.push('        import csv');
        lines.push('        with open("crawled_api_data.csv", "w", encoding="utf-8-sig", newline="") as f:');
        lines.push('            writer = csv.DictWriter(f, fieldnames=["page", "data"])');
        lines.push('            writer.writeheader()');
        lines.push('            writer.writerows(all_results)');
        lines.push('    print(f"已保存 {len(all_results)} 页接口响应到 crawled_api_data.csv")');
      } else if (pagination.outputFormat === 'console') {
        lines.push('    print(f"接口响应页数: {len(all_results)}", all_results[:3])');
      } else {
        lines.push('    with open("crawled_api_data.json", "w", encoding="utf-8") as f:');
        lines.push('        json.dump(all_results, f, ensure_ascii=False, indent=2)');
        lines.push('    print(f"已保存 {len(all_results)} 页接口响应到 crawled_api_data.json")');
      }
    } else {
      requestsToExport.forEach((req, idx) => {
        const n = idx + 1;
        const rawMethod = networkUtils.normalizeMethod(req.method);
        const method = rawMethod.toLowerCase();
        const standardMethods = new Set(['get', 'post', 'put', 'delete', 'patch', 'head', 'options']);
        const callExpr = standardMethods.has(method)
          ? `session.${method}(url_${n}`
          : `session.request(${pyStr(rawMethod)}, url_${n}`;
        lines.push('');
        lines.push(`    # API ${n}: [${rawMethod}] ${commentSafe(req.pathname || req.url)} (${commentSafe(req.jsonSummary || req.status)})`);
        lines.push(`    url_${n} = ${toPythonLiteral(req.url, 0, 'URL_' + n)}`);
        lines.push(`    headers_${n} = ${toPythonLiteral(req.requestHeaders || {}, 1, 'HEADER')}`);
        if (req.requestBody && !['get', 'head'].includes(method)) {
          let parsedBody = null;
          try {
            parsedBody = JSON.parse(req.requestBody);
          } catch (_err) {
            parsedBody = null;
          }
          if (parsedBody !== null) {
            lines.push(`    payload_${n} = ${toPythonLiteral(parsedBody, 1, 'BODY_' + n)}`);
            lines.push(`    resp_${n} = ${callExpr}, headers=headers_${n}, json=payload_${n}, timeout=15)`);
          } else {
            lines.push(`    body_${n} = ${toPythonLiteral(req.requestBody, 0, 'BODY_' + n)}`);
            lines.push(`    resp_${n} = ${callExpr}, headers=headers_${n}, data=body_${n}.encode("utf-8"), timeout=15)`);
          }
        } else {
          lines.push(`    resp_${n} = ${callExpr}, headers=headers_${n}, timeout=15)`);
        }
        lines.push(`    resp_${n}.raise_for_status()`);
        if (req.isJson) {
          lines.push(`    print("API ${n} JSON:", str(resp_${n}.json())[:300])`);
        } else {
          lines.push(`    print("API ${n} TEXT:", resp_${n}.text[:300])`);
        }
      });
    }

    if (lines.some((line) => line.includes('os.environ['))) lines.unshift('import os');
    lines.push('', '', 'if __name__ == "__main__":', '    run()');
    return lines.join('\n') + '\n';
  }

  function exportJson(steps, meta) {
    const reqs = Array.isArray(meta && meta.networkRequests) ? meta.networkRequests : [];
    const payload = {
      schemaVersion: '1.1',
      generatedBy: 'Crawler Auto Record',
      exportedAt: new Date().toISOString(),
      startUrl: (meta && meta.startUrl) || (steps[0] && steps[0].url) || '',
      stepCount: steps.length,
      networkCount: reqs.length,
      pagination: (meta && meta.pagination) || { enabled: false },
      steps: steps.map((step, index) => ({
        index: index + 1,
        type: step.type,
        label: step.label || '',
        url: step.url || '',
        urlPattern: step.urlPattern !== undefined ? step.urlPattern : undefined,
        method: step.method !== undefined ? step.method : undefined,
        pageTitle: step.pageTitle || '',
        selector: step.selector || null,
        fallbackSelectors: Array.isArray(step.selectors) ? step.selectors : [],
        element: step.element || {},
        value: step.value !== undefined ? step.value : undefined,
        checked: step.checked !== undefined ? step.checked : undefined,
        optionText: step.optionText !== undefined ? step.optionText : undefined,
        key: step.key !== undefined ? step.key : undefined,
        files: step.files !== undefined ? step.files : undefined,
        x: step.x !== undefined ? step.x : undefined,
        y: step.y !== undefined ? step.y : undefined,
        durationMs: step.durationMs !== undefined ? step.durationMs : undefined,
        fieldName: step.fieldName !== undefined ? step.fieldName : undefined,
        extractAttr: step.extractAttr !== undefined ? step.extractAttr : undefined,
        extractMultiple: step.extractMultiple !== undefined ? step.extractMultiple : undefined,
        sampleValue: step.sampleValue !== undefined ? step.sampleValue : undefined,
        isTopFrame: step.isTopFrame !== false,
        frameUrl: step.frameUrl || '',
        framePath: step.framePath,
        isSensitive: Boolean(step.isSensitive),
        timestamp: step.timestamp || 0
      })),
      networkRequests: reqs.map((req, index) => ({
        index: index + 1,
        id: req.id,
        kind: req.kind,
        method: req.method,
        url: req.url,
        status: req.status,
        isJson: req.isJson,
        jsonSummary: req.jsonSummary,
        requestHeaders: req.requestHeaders,
        requestBody: req.requestBody,
        bodyKind: req.bodyKind,
        bodyTruncated: Boolean(req.bodyTruncated),
        responseContentType: req.responseContentType,
        responseBodyPreview: req.responseBodyPreview,
        responseTruncated: Boolean(req.responseTruncated),
        durationMs: req.durationMs,
        timestamp: req.timestamp
      }))
    };
    return JSON.stringify(payload, null, 2);
  }

  function exportAiPrompt(steps, meta) {
    const startUrl = (meta && meta.startUrl) || (steps[0] && steps[0].url) || '';
    const pagination = getPaginationConfig(meta);
    const reqs = Array.isArray(meta && meta.networkRequests) ? meta.networkRequests : [];
    const lines = [
      '# 网页操作与接口抓包录制记录（用于编写爬虫脚本）',
      '',
      '请根据以下浏览器录制步骤、翻页循环配置与 XHR/Fetch 接口抓包记录，编写一个健壮、带异常重试与显式等待的爬虫脚本。如果抓包记录中已包含可直接请求的 JSON 接口，请优先评估是否可以直接用 HTTP 请求（`requests`/`httpx`）替代浏览器渲染。',
      '',
      `- **起始 URL**: ${startUrl || '(未记录)'}`,
      `- **操作步骤数**: ${steps.length}`,
      `- **抓包接口数**: ${reqs.length}`,
      ''
    ];

    if (pagination) {
      lines.push('## 列表翻页循环配置', '');
      lines.push(`- **翻页模式**: \`${pagination.mode}\``);
      lines.push(`- **最大翻页数**: ${pagination.maxPages}（起始页: ${pagination.startPage}）`);
      lines.push(`- **翻页后等待**: ${pagination.waitAfterPageMs}ms`);
      if (pagination.nextButtonSelector) {
        lines.push(`- **下一页按钮定位器**: \`${pagination.nextButtonSelector.type}:${pagination.nextButtonSelector.value}\``);
      }
      if (pagination.itemSelector) {
        lines.push(`- **列表项容器定位器**: \`${pagination.itemSelector.type}:${pagination.itemSelector.value}\``);
      }
      if (pagination.urlTemplate) {
        lines.push(`- **URL 页码模板**: \`${pagination.urlTemplate}\``);
      }
      if (pagination.listenApiPattern) {
        lines.push(`- **监听目标接口**: \`${pagination.listenApiPattern}\``);
      }
      lines.push(`- **输出格式**: \`${pagination.outputFormat}\``);
      lines.push('');
    }

    lines.push('## 操作步骤明细', '');
    steps.forEach((step, idx) => {
      const n = idx + 1;
      const sel = getPrimarySelector(step);
      lines.push(`### ${n}. [${step.type}] ${step.label || ''}`);
      if (step.url) lines.push(`- **页面/接口 URL**: \`${step.url}\``);
      if (step.isTopFrame === false && step.frameUrl) {
        lines.push(`- **所在 iframe**: \`${step.frameUrl}\``);
      }
      if (sel && sel.value) {
        lines.push(`- **主定位器 (${sel.type.toUpperCase()})**: \`${sel.value}\``);
      }
      if (Array.isArray(step.selectors) && step.selectors.length > 1) {
        const alts = step.selectors
          .slice(1, 4)
          .map((c) => `\`${c.type}:${c.value}\``)
          .join(' | ');
        if (alts) lines.push(`- **备选定位器**: ${alts}`);
      }
      if (step.type === 'fill') {
        lines.push(`- **输入内容**: \`${step.value || ''}\`${step.isSensitive ? ' (敏感字段)' : ''}`);
      }
      if (step.type === 'select') {
        lines.push(`- **选择值**: value=\`${step.value || ''}\`, label=\`${step.optionText || ''}\``);
      }
      if (step.type === 'check') {
        lines.push(`- **目标状态**: ${step.checked ? '勾选' : '取消勾选'}`);
      }
      if (step.type === 'press') {
        lines.push(`- **按键**: \`${step.key || ''}\``);
      }
      if (step.type === 'api_capture') {
        lines.push(`- **拦截接口匹配**: \`${step.method || 'GET'} ${step.urlPattern || step.url || ''}\``);
      }
      if (step.type === 'extract') {
        lines.push(`- **采集字段**: \`${step.fieldName || `field_${n}`}\` | 属性: \`${step.extractAttr || 'text'}\` | 多元素列表: ${step.extractMultiple ? '是' : '否'}`);
        if (step.sampleValue) {
          lines.push(`- **示例值**: \`${commentSafe(step.sampleValue)}\``);
        }
      }
      if (step.element && step.element.text) {
        lines.push(`- **元素文本**: ${commentSafe(step.element.text)}`);
      }
      lines.push('');
    });

    if (reqs.length > 0) {
      lines.push('## 抓取到的 XHR / Fetch 接口明细', '');
      reqs.slice(0, 15).forEach((req, idx) => {
        lines.push(`### API ${idx + 1}. [${req.method}] ${req.pathname || req.url}`);
        lines.push(`- **完整 URL**: \`${req.url}\``);
        lines.push(`- **状态 / 类型**: \`${req.status}\` | ${req.jsonSummary || req.responseContentType || 'unknown'} | ${req.durationMs}ms`);
        if (req.requestBody) {
          lines.push(`- **请求体**: \`${commentSafe(req.requestBody).slice(0, 300)}\``);
        }
        if (req.responseBodyPreview) {
          lines.push(`- **响应预览**: \`${commentSafe(req.responseBodyPreview).slice(0, 320)}\``);
        }
        lines.push('');
      });
    }

    return lines.join('\n');
  }

  function exportSteps(steps, formatId, meta) {
    const list = Array.isArray(steps) ? steps : [];
    switch (formatId) {
      case 'playwright-python':
        return exportPlaywrightPython(list, meta);
      case 'playwright-js':
        return exportPlaywrightJs(list, meta);
      case 'drissionpage-python':
        return exportDrissionPagePython(list, meta);
      case 'selenium-python':
        return exportSeleniumPython(list, meta);
      case 'python-requests':
        return exportPythonRequests(list, meta);
      case 'ai-prompt':
        return exportAiPrompt(list, meta);
      case 'json':
      default:
        return exportJson(list, meta);
    }
  }

  return {
    FORMATS,
    relativizeSelectorForItem,
    exportSteps,
    exportJson,
    exportPlaywrightPython,
    exportPlaywrightJs,
    exportDrissionPagePython,
    exportSeleniumPython,
    exportPythonRequests,
    exportAiPrompt
  };
});
