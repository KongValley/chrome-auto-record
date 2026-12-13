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

  function toPythonLiteral(value, indentLevel = 0) {
    const pad = '    '.repeat(indentLevel);
    const nextPad = '    '.repeat(indentLevel + 1);
    if (value === null || value === undefined) return 'None';
    if (typeof value === 'boolean') return value ? 'True' : 'False';
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'None';
    if (typeof value === 'string') return JSON.stringify(value);
    if (Array.isArray(value)) {
      if (value.length === 0) return '[]';
      const items = value.map((v) => `${nextPad}${toPythonLiteral(v, indentLevel + 1)}`);
      return `[\n${items.join(',\n')}\n${pad}]`;
    }
    if (typeof value === 'object') {
      const keys = Object.keys(value);
      if (keys.length === 0) return '{}';
      const pairs = keys.map((k) => `${nextPad}${JSON.stringify(k)}: ${toPythonLiteral(value[k], indentLevel + 1)}`);
      return `{\n${pairs.join(',\n')}\n${pad}}`;
    }
    return JSON.stringify(String(value));
  }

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
      const params = Object.fromEntries(parsed.searchParams);
      const pageKey = networkUtils.findPageKey(params);
      if (pageKey) delete params[pageKey];
      return { baseUrl, params, pageKey };
    } catch (_err) {
      return { baseUrl: String(rawUrl || ''), params: {}, pageKey: null };
    }
  }

  function jsStr(val) {
    return JSON.stringify(String(val == null ? '' : val));
  }

  function commentSafe(val) {
    return String(val == null ? '' : val).replace(/[\r\n]+/g, ' ').trim();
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
      mode: p.mode || 'next_button',
      nextButtonSelector: p.nextButtonSelector && p.nextButtonSelector.value ? p.nextButtonSelector : null,
      itemSelector: p.itemSelector && p.itemSelector.value ? p.itemSelector : null,
      urlTemplate: p.urlTemplate || '',
      startPage: Math.max(1, Number(p.startPage) || 1),
      maxPages: Math.max(1, Number(p.maxPages) || 5),
      waitAfterPageMs: Math.max(100, Number(p.waitAfterPageMs) || 1500),
      listenApiPattern: String(p.listenApiPattern || '').trim(),
      boundRequestId: p.boundRequestId || null,
      outputFormat: p.outputFormat || 'json'
    };
  }

  function splitStepsForPagination(steps, pagination) {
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

  function emitPlaywrightPythonStep(lines, step, n, indent) {
    const sel = getPrimarySelector(step);
    const pwSel = playwrightSelectorStr(sel);
    lines.push('');
    lines.push(`${indent}# Step ${n}: ${commentSafe(step.label || step.type)}`);
    if (step.isTopFrame === false && step.frameUrl) {
      lines.push(`${indent}# 注意: 该操作发生在 iframe 中 (${commentSafe(step.frameUrl)})，如需定位请使用 page.frame_locator(...)`);
    }

    switch (step.type) {
      case 'goto':
        lines.push(`${indent}page.goto(${pyStr(step.url)}, wait_until="domcontentloaded")`);
        break;
      case 'new_tab':
        lines.push(`${indent}page = context.pages[-1]`);
        lines.push(`${indent}page.wait_for_load_state("domcontentloaded")`);
        if (step.url) {
          lines.push(`${indent}# 目标 URL: ${commentSafe(step.url)}`);
        }
        break;
      case 'click':
        lines.push(`${indent}page.locator(${pyStr(pwSel)}).first.click()`);
        break;
      case 'dblclick':
        lines.push(`${indent}page.locator(${pyStr(pwSel)}).first.dblclick()`);
        break;
      case 'fill':
        if (step.isSensitive) {
          lines.push(`${indent}# 敏感字段：建议从环境变量读取，例如 os.environ["SITE_PASSWORD"]`);
        }
        lines.push(`${indent}page.locator(${pyStr(pwSel)}).first.fill(${pyStr(step.value || '')})`);
        break;
      case 'select':
        lines.push(`${indent}page.locator(${pyStr(pwSel)}).first.select_option(${pyStr(step.value || '')})`);
        break;
      case 'check':
        lines.push(
          step.checked
            ? `${indent}page.locator(${pyStr(pwSel)}).first.check()`
            : `${indent}page.locator(${pyStr(pwSel)}).first.uncheck()`
        );
        break;
      case 'press':
        if (pwSel) {
          lines.push(`${indent}page.locator(${pyStr(pwSel)}).first.press(${pyStr(step.key || 'Enter')})`);
        } else {
          lines.push(`${indent}page.keyboard.press(${pyStr(step.key || 'Enter')})`);
        }
        break;
      case 'upload':
        lines.push(`${indent}# 原始文件名: ${commentSafe((step.files || []).join(', '))} (请替换为本地绝对路径)`);
        lines.push(`${indent}page.locator(${pyStr(pwSel)}).first.set_input_files(${pyStr((step.files && step.files[0]) || '/path/to/file')})`);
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
            lines.push(`${indent}extracted_data[${pyStr(field)}] = [el.strip() for el in page.locator(${pyStr(pwSel)}).all_inner_texts()]`);
          } else if (attr === 'html') {
            lines.push(`${indent}extracted_data[${pyStr(field)}] = [el.inner_html() for el in page.locator(${pyStr(pwSel)}).all()]`);
          } else {
            lines.push(`${indent}extracted_data[${pyStr(field)}] = [el.get_attribute(${pyStr(attr)}) for el in page.locator(${pyStr(pwSel)}).all()]`);
          }
        } else {
          if (attr === 'text') {
            lines.push(`${indent}extracted_data[${pyStr(field)}] = page.locator(${pyStr(pwSel)}).first.inner_text().strip()`);
          } else if (attr === 'html') {
            lines.push(`${indent}extracted_data[${pyStr(field)}] = page.locator(${pyStr(pwSel)}).first.inner_html()`);
          } else {
            lines.push(`${indent}extracted_data[${pyStr(field)}] = page.locator(${pyStr(pwSel)}).first.get_attribute(${pyStr(attr)})`);
          }
        }
        break;
      }
      default:
        lines.push(`${indent}# 未处理的步骤类型: ${commentSafe(step.type)}`);
    }
  }

  function emitPlaywrightPythonSetup(lines, steps) {
    // The panel appends captures after the triggering action. Arm all listeners before it.
    const indent = '        ';
    let actions = [];
    let captures = [];
    function emitGroup() {
      const listeners = captures.map(({ step, n }) => {
        const pattern = pyStr(step.urlPattern || step.url || '');
        return `page.expect_response(lambda r: ${pattern} in r.url and r.status == 200, timeout=15000) as pending_${n}`;
      });
      if (listeners.length) {
        lines.push('', `${indent}with ${listeners.join(', ')}:`);
        if (!actions.length) lines.push(`${indent}    pass`);
      }
      const actionIndent = listeners.length ? indent + '    ' : indent;
      for (const { step, n } of actions) {
        emitPlaywrightPythonStep(lines, step, n, actionIndent);
      }
      for (const { n } of captures) {
        lines.push(`${indent}resp_${n} = pending_${n}.value`);
        lines.push(`${indent}api_payload_${n} = resp_${n}.json() if "json" in resp_${n}.headers.get("content-type", "") else resp_${n}.text()`);
        lines.push(`${indent}api_responses.append({"url": resp_${n}.url, "data": api_payload_${n}})`);
      }
      actions = [];
      captures = [];
    }

    steps.forEach((step, index) => {
      const entry = { step, n: index + 1 };
      if (step.type === 'api_capture') {
        captures.push(entry);
        return;
      }
      if (actions.length && step.type !== 'wait' && step.type !== 'extract') emitGroup();
      actions.push(entry);
    });
    emitGroup();
  }

  function exportPlaywrightPython(steps, meta) {
    const pagination = getPaginationConfig(meta);
    const hasExtract = steps.some((s) => s.type === 'extract');
    const hasApiStep = steps.some((s) => s.type === 'api_capture');
    const needsJson = Boolean(pagination && (pagination.outputFormat === 'json' || pagination.listenApiPattern));
    const needsCsv = Boolean(pagination && pagination.outputFormat === 'csv');

    const lines = [];
    if (needsJson) lines.push('import json');
    if (needsCsv) lines.push('import csv');
    lines.push('from playwright.sync_api import sync_playwright', '', '');

    if (pagination) {
      lines.push(`MAX_PAGES = ${pagination.maxPages}`);
      lines.push(`WAIT_AFTER_PAGE_MS = ${pagination.waitAfterPageMs}`);
      if (pagination.mode === 'url_param' && pagination.urlTemplate) {
        lines.push(`URL_TEMPLATE = ${pyStr(pagination.urlTemplate)}`);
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

    if (pagination && pagination.listenApiPattern) {
      lines.push('');
      lines.push('        # 自动拦截目标翻页 API 响应');
      lines.push('        def on_response(resp):');
      lines.push(`            if ${pyStr(pagination.listenApiPattern)} in resp.url and resp.status == 200:`);
      lines.push('                try:');
      lines.push('                    api_responses.append({"url": resp.url, "data": resp.json()})');
      lines.push('                except Exception:');
      lines.push('                    pass');
      lines.push('        page.on("response", on_response)');
    }

    const { setupSteps, extractSteps } = splitStepsForPagination(steps, pagination);
    emitPlaywrightPythonSetup(lines, setupSteps);

    if (pagination) {
      const ind = '            ';
      lines.push('');
      lines.push(`        # ========== 列表翻页循环模板 (${pagination.mode}) ==========`);
      if (pagination.mode === 'infinite_scroll') {
        lines.push('        last_height = 0');
        lines.push(`        for page_num in range(1, MAX_PAGES + 1):`);
        lines.push(`${ind}print(f"正在滚动加载第 {page_num}/{MAX_PAGES} 轮...")`);
        lines.push(`${ind}page.evaluate("window.scrollTo(0, document.body.scrollHeight)")`);
        lines.push(`${ind}page.wait_for_timeout(WAIT_AFTER_PAGE_MS)`);
        lines.push(`${ind}new_height = page.evaluate("document.body.scrollHeight")`);
        lines.push(`${ind}if new_height == last_height:`);
        lines.push(`${ind}    print("页面高度不再变化，停止滚动")`);
        lines.push(`${ind}    break`);
        lines.push(`${ind}last_height = new_height`);
        lines.push('');
        emitPlaywrightExtractBlock(lines, '        ', extractSteps, pagination, '0');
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
          lines.push(`${ind}next_btn = page.locator(${pyStr(nextSel)}).first`);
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
      if (pagination.listenApiPattern) {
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
    const itemSel = pagination.itemSelector ? playwrightSelectorStr(pagination.itemSelector) : '';
    if (itemSel) {
      lines.push(`${ind}cards = page.locator(${pyStr(itemSel)}).all()`);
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
      lines.push(`${ind}    all_results.append(row)`);
      return;
    }

    if (extractSteps.length === 0) {
      lines.push(`${ind}# TODO: 在此处添加字段提取逻辑，例如 all_results.append({"page": ${pageExpr}, ...})`);
      lines.push(`${ind}all_results.append({"page": ${pageExpr}, "url": page.url})`);
      return;
    }

    lines.push(`${ind}page_record = {"page": ${pageExpr}}`);
    extractSteps.forEach((es, idx) => {
      const field = es.fieldName || `field_${idx + 1}`;
      const attr = es.extractAttr || 'text';
      const pwSel = playwrightSelectorStr(getPrimarySelector(es));
      const multi = Boolean(es.extractMultiple);
      if (multi) {
        if (attr === 'text') {
          lines.push(`${ind}page_record[${pyStr(field)}] = [t.strip() for t in page.locator(${pyStr(pwSel)}).all_inner_texts()]`);
        } else if (attr === 'html') {
          lines.push(`${ind}page_record[${pyStr(field)}] = [e.inner_html() for e in page.locator(${pyStr(pwSel)}).all()]`);
        } else {
          lines.push(`${ind}page_record[${pyStr(field)}] = [e.get_attribute(${pyStr(attr)}) for e in page.locator(${pyStr(pwSel)}).all()]`);
        }
      } else {
        lines.push(`${ind}loc_${idx + 1} = page.locator(${pyStr(pwSel)}).first`);
        if (attr === 'text') {
          lines.push(`${ind}page_record[${pyStr(field)}] = loc_${idx + 1}.inner_text().strip() if loc_${idx + 1}.count() > 0 else ""`);
        } else if (attr === 'html') {
          lines.push(`${ind}page_record[${pyStr(field)}] = loc_${idx + 1}.inner_html() if loc_${idx + 1}.count() > 0 else ""`);
        } else {
          lines.push(`${ind}page_record[${pyStr(field)}] = loc_${idx + 1}.get_attribute(${pyStr(attr)}) if loc_${idx + 1}.count() > 0 else ""`);
        }
      }
    });
    lines.push(`${ind}all_results.append(page_record)`);
  }

  function emitDrissionStep(lines, step, n, ind) {
    const sel = getPrimarySelector(step);
    const dpSel = drissionSelectorStr(sel);
    lines.push('');
    lines.push(`${ind}# Step ${n}: ${commentSafe(step.label || step.type)}`);
    if (step.isTopFrame === false && step.frameUrl) {
      lines.push(`${ind}# 注意: 该操作发生在 iframe 中 (${commentSafe(step.frameUrl)})，可使用 page.get_frame(...)`);
    }

    switch (step.type) {
      case 'goto':
        lines.push(`${ind}page.get(${pyStr(step.url)})`);
        break;
      case 'new_tab':
        lines.push(`${ind}page = page.latest_tab`);
        if (step.url) {
          lines.push(`${ind}# 目标 URL: ${commentSafe(step.url)}`);
        }
        break;
      case 'click':
        lines.push(`${ind}page.ele(${pyStr(dpSel)}).click()`);
        break;
      case 'dblclick':
        lines.push(`${ind}page.actions.move_to(page.ele(${pyStr(dpSel)})).click().click()`);
        break;
      case 'fill':
        lines.push(`${ind}page.ele(${pyStr(dpSel)}).input(${pyStr(step.value || '')}, clear=True)`);
        break;
      case 'select':
        lines.push(`${ind}page.ele(${pyStr(dpSel)}).select.by_value(${pyStr(step.value || '')})`);
        break;
      case 'check':
        lines.push(`${ind}ele = page.ele(${pyStr(dpSel)})`);
        lines.push(step.checked ? `${ind}if not ele.states.is_checked:\n${ind}    ele.click()` : `${ind}if ele.states.is_checked:\n${ind}    ele.click()`);
        break;
      case 'press': {
        const keyMap = { Enter: '\n', Tab: '\t', Escape: 'ESCAPE' };
        const mapped = keyMap[step.key] || step.key || '\n';
        if (dpSel && (step.key === 'Enter' || step.key === 'Tab')) {
          lines.push(`${ind}page.ele(${pyStr(dpSel)}).input(${pyStr(mapped)})`);
        } else {
          lines.push(`${ind}page.actions.key_down(${pyStr(step.key || 'ENTER')}).key_up(${pyStr(step.key || 'ENTER')})`);
        }
        break;
      }
      case 'upload':
        lines.push(`${ind}page.ele(${pyStr(dpSel)}).input(${pyStr((step.files && step.files[0]) || '/path/to/file')})`);
        break;
      case 'scroll':
        lines.push(`${ind}page.run_js("window.scrollTo(${Number(step.x) || 0}, ${Number(step.y) || 0})")`);
        break;
      case 'wait':
        lines.push(`${ind}time.sleep(${((Number(step.durationMs) || 1000) / 1000).toFixed(2)})`);
        break;
      case 'api_capture': {
        const pattern = step.urlPattern || step.url || '';
        lines.push(`${ind}page.listen.start(${pyStr(pattern)})`);
        lines.push(`${ind}packet_${n} = page.listen.wait(timeout=15)`);
        lines.push(`${ind}if packet_${n}:`);
        lines.push(`${ind}    api_responses.append({"url": packet_${n}.url, "data": packet_${n}.response.body})`);
        break;
      }
      case 'extract': {
        const field = step.fieldName || `field_${n}`;
        const attr = step.extractAttr || 'text';
        const multi = Boolean(step.extractMultiple);
        if (multi) {
          if (attr === 'text') {
            lines.push(`${ind}extracted_data[${pyStr(field)}] = [e.text.strip() for e in page.eles(${pyStr(dpSel)})]`);
          } else if (attr === 'html') {
            lines.push(`${ind}extracted_data[${pyStr(field)}] = [e.inner_html for e in page.eles(${pyStr(dpSel)})]`);
          } else {
            lines.push(`${ind}extracted_data[${pyStr(field)}] = [e.attr(${pyStr(attr)}) for e in page.eles(${pyStr(dpSel)})]`);
          }
        } else {
          if (attr === 'text') {
            lines.push(`${ind}extracted_data[${pyStr(field)}] = page.ele(${pyStr(dpSel)}).text.strip()`);
          } else if (attr === 'html') {
            lines.push(`${ind}extracted_data[${pyStr(field)}] = page.ele(${pyStr(dpSel)}).inner_html`);
          } else {
            lines.push(`${ind}extracted_data[${pyStr(field)}] = page.ele(${pyStr(dpSel)}).attr(${pyStr(attr)})`);
          }
        }
        break;
      }
      default:
        lines.push(`${ind}# 未处理的步骤类型: ${commentSafe(step.type)}`);
    }
  }

  function exportDrissionPagePython(steps, meta) {
    const pagination = getPaginationConfig(meta);
    const hasExtract = steps.some((s) => s.type === 'extract');
    const hasApiStep = steps.some((s) => s.type === 'api_capture');
    const hasWait = steps.some((s) => s.type === 'wait') || Boolean(pagination);

    const lines = [];
    if (pagination && (pagination.outputFormat === 'json' || pagination.listenApiPattern)) lines.push('import json');
    if (pagination && pagination.outputFormat === 'csv') lines.push('import csv');
    if (hasWait) lines.push('import time');
    lines.push('from DrissionPage import ChromiumPage', '', '');

    if (pagination) {
      lines.push(`MAX_PAGES = ${pagination.maxPages}`);
      lines.push(`WAIT_SECONDS = ${(pagination.waitAfterPageMs / 1000).toFixed(2)}`);
      if (pagination.mode === 'url_param' && pagination.urlTemplate) {
        lines.push(`URL_TEMPLATE = ${pyStr(pagination.urlTemplate)}`);
      }
      lines.push('', '');
    }

    lines.push('def run():', '    page = ChromiumPage()');
    if (!pagination && hasExtract) lines.push('    extracted_data = {}');
    if (pagination) lines.push('    all_results = []');
    if (hasApiStep || (pagination && pagination.listenApiPattern)) lines.push('    api_responses = []');

    if (pagination && pagination.listenApiPattern) {
      lines.push(`    page.listen.start(${pyStr(pagination.listenApiPattern)})`);
    }

    const { setupSteps, extractSteps } = splitStepsForPagination(steps, pagination);
    setupSteps.forEach((step, idx) => {
      emitDrissionStep(lines, step, idx + 1, '    ');
    });

    if (pagination) {
      const ind = '        ';
      lines.push('');
      lines.push(`    # ========== 列表翻页循环模板 (${pagination.mode}) ==========`);
      if (pagination.mode === 'infinite_scroll') {
        lines.push('    last_height = 0');
        lines.push('    for page_num in range(1, MAX_PAGES + 1):');
        lines.push(`${ind}print(f"正在滚动加载第 {page_num}/{MAX_PAGES} 轮...")`);
        lines.push(`${ind}page.scroll.to_bottom()`);
        lines.push(`${ind}time.sleep(WAIT_SECONDS)`);
        if (pagination.listenApiPattern) {
          lines.push(`${ind}pkt = page.listen.wait(timeout=3)`);
          lines.push(`${ind}if pkt:`);
          lines.push(`${ind}    api_responses.append({"url": pkt.url, "data": pkt.response.body})`);
        }
        lines.push(`${ind}new_height = page.run_js("return document.body.scrollHeight")`);
        lines.push(`${ind}if new_height == last_height:`);
        lines.push(`${ind}    break`);
        lines.push(`${ind}last_height = new_height`);
        lines.push('');
        emitDrissionExtractBlock(lines, '    ', extractSteps, pagination, '0');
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
          lines.push(`${ind}next_btn = page.ele(${pyStr(nextSel)}, timeout=3)`);
          lines.push(`${ind}if not next_btn or not next_btn.states.is_displayed:`);
          lines.push(`${ind}    print("未找到「下一页」按钮，结束翻页")`);
          lines.push(`${ind}    break`);
          lines.push(`${ind}next_btn.click()`);
          lines.push(`${ind}time.sleep(WAIT_SECONDS)`);
        }
      }

      lines.push('');
      appendPythonSaveSnippet(lines, '    ', 'all_results', pagination.outputFormat);
      if (pagination.listenApiPattern) {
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

    lines.push('    page.quit()', '', '', 'if __name__ == "__main__":', '    run()');
    return lines.join('\n') + '\n';
  }

  function emitDrissionExtractBlock(lines, ind, extractSteps, pagination, pageExpr) {
    const itemSel = pagination.itemSelector ? drissionSelectorStr(pagination.itemSelector) : '';
    if (itemSel) {
      lines.push(`${ind}for card in page.eles(${pyStr(itemSel)}):`);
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
      lines.push(`${ind}    all_results.append(row)`);
      return;
    }

    if (extractSteps.length === 0) {
      lines.push(`${ind}all_results.append({"page": ${pageExpr}, "url": page.url})`);
      return;
    }

    lines.push(`${ind}page_record = {"page": ${pageExpr}}`);
    extractSteps.forEach((es, idx) => {
      const field = es.fieldName || `field_${idx + 1}`;
      const attr = es.extractAttr || 'text';
      const dpSel = drissionSelectorStr(getPrimarySelector(es));
      const multi = Boolean(es.extractMultiple);
      if (multi) {
        if (attr === 'text') {
          lines.push(`${ind}page_record[${pyStr(field)}] = [e.text.strip() for e in page.eles(${pyStr(dpSel)})]`);
        } else if (attr === 'html') {
          lines.push(`${ind}page_record[${pyStr(field)}] = [e.inner_html for e in page.eles(${pyStr(dpSel)})]`);
        } else {
          lines.push(`${ind}page_record[${pyStr(field)}] = [e.attr(${pyStr(attr)}) for e in page.eles(${pyStr(dpSel)})]`);
        }
      } else {
        lines.push(`${ind}ele_${idx + 1} = page.ele(${pyStr(dpSel)}, timeout=2)`);
        if (attr === 'text') {
          lines.push(`${ind}page_record[${pyStr(field)}] = ele_${idx + 1}.text.strip() if ele_${idx + 1} else ""`);
        } else if (attr === 'html') {
          lines.push(`${ind}page_record[${pyStr(field)}] = ele_${idx + 1}.inner_html if ele_${idx + 1} else ""`);
        } else {
          lines.push(`${ind}page_record[${pyStr(field)}] = ele_${idx + 1}.attr(${pyStr(attr)}) if ele_${idx + 1} else ""`);
        }
      }
    });
    lines.push(`${ind}all_results.append(page_record)`);
  }

  function exportPlaywrightJs(steps, meta) {
    const pagination = getPaginationConfig(meta);
    const hasExtract = steps.some((s) => s.type === 'extract');
    const hasApiStep = steps.some((s) => s.type === 'api_capture');

    const lines = ["const { chromium } = require('playwright');"];
    if (pagination && (pagination.outputFormat !== 'console' || pagination.listenApiPattern)) {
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
    if (hasApiStep || (pagination && pagination.listenApiPattern)) lines.push('  const apiResponses = [];');

    if (pagination && pagination.listenApiPattern) {
      lines.push('');
      lines.push('  page.on("response", async (resp) => {');
      lines.push(`    if (resp.url().includes(${jsStr(pagination.listenApiPattern)}) && resp.status() === 200) {`);
      lines.push('      try { apiResponses.push({ url: resp.url(), data: await resp.json() }); } catch (_) {}');
      lines.push('    }');
      lines.push('  });');
    }

    const { setupSteps, extractSteps } = splitStepsForPagination(steps, pagination);
    setupSteps.forEach((step, idx) => {
      const n = idx + 1;
      const sel = getPrimarySelector(step);
      const pwSel = playwrightSelectorStr(sel);
      lines.push('');
      lines.push(`  // Step ${n}: ${commentSafe(step.label || step.type)}`);
      if (step.isTopFrame === false && step.frameUrl) {
        lines.push(`  // 注意: 该操作发生在 iframe 中 (${commentSafe(step.frameUrl)})`);
      }

      switch (step.type) {
        case 'goto':
          lines.push(`  await page.goto(${jsStr(step.url)}, { waitUntil: 'domcontentloaded' });`);
          break;
        case 'new_tab':
          lines.push('  page = context.pages().at(-1);');
          lines.push("  await page.waitForLoadState('domcontentloaded');");
          break;
        case 'click':
          lines.push(`  await page.locator(${jsStr(pwSel)}).first().click();`);
          break;
        case 'dblclick':
          lines.push(`  await page.locator(${jsStr(pwSel)}).first().dblclick();`);
          break;
        case 'fill':
          lines.push(`  await page.locator(${jsStr(pwSel)}).first().fill(${jsStr(step.value || '')});`);
          break;
        case 'select':
          lines.push(`  await page.locator(${jsStr(pwSel)}).first().selectOption(${jsStr(step.value || '')});`);
          break;
        case 'check':
          lines.push(
            step.checked
              ? `  await page.locator(${jsStr(pwSel)}).first().check();`
              : `  await page.locator(${jsStr(pwSel)}).first().uncheck();`
          );
          break;
        case 'press':
          if (pwSel) {
            lines.push(`  await page.locator(${jsStr(pwSel)}).first().press(${jsStr(step.key || 'Enter')});`);
          } else {
            lines.push(`  await page.keyboard.press(${jsStr(step.key || 'Enter')});`);
          }
          break;
        case 'upload':
          lines.push(`  await page.locator(${jsStr(pwSel)}).first().setInputFiles(${jsStr((step.files && step.files[0]) || '/path/to/file')});`);
          break;
        case 'scroll':
          lines.push(`  await page.evaluate(() => window.scrollTo(${Number(step.x) || 0}, ${Number(step.y) || 0}));`);
          break;
        case 'wait':
          lines.push(`  await page.waitForTimeout(${Number(step.durationMs) || 1000});`);
          break;
        case 'api_capture': {
          const pattern = step.urlPattern || step.url || '';
          lines.push(`  const resp${n} = await page.waitForResponse((r) => r.url().includes(${jsStr(pattern)}) && r.status() === 200);`);
          lines.push(`  apiResponses.push({ url: resp${n}.url(), data: await resp${n}.text() });`);
          break;
        }
        case 'extract': {
          const field = step.fieldName || `field_${n}`;
          const attr = step.extractAttr || 'text';
          const multi = Boolean(step.extractMultiple);
          if (multi) {
            if (attr === 'text') {
              lines.push(`  extractedData[${jsStr(field)}] = (await page.locator(${jsStr(pwSel)}).allInnerTexts()).map((t) => t.trim());`);
            } else if (attr === 'html') {
              lines.push(`  extractedData[${jsStr(field)}] = await page.locator(${jsStr(pwSel)}).evaluateAll((els) => els.map((e) => e.innerHTML));`);
            } else {
              lines.push(`  extractedData[${jsStr(field)}] = await page.locator(${jsStr(pwSel)}).evaluateAll((els, a) => els.map((e) => e.getAttribute(a)), ${jsStr(attr)});`);
            }
          } else {
            if (attr === 'text') {
              lines.push(`  extractedData[${jsStr(field)}] = (await page.locator(${jsStr(pwSel)}).first().innerText()).trim();`);
            } else if (attr === 'html') {
              lines.push(`  extractedData[${jsStr(field)}] = await page.locator(${jsStr(pwSel)}).first().innerHTML();`);
            } else {
              lines.push(`  extractedData[${jsStr(field)}] = await page.locator(${jsStr(pwSel)}).first().getAttribute(${jsStr(attr)});`);
            }
          }
          break;
        }
        default:
          lines.push(`  // 未处理的步骤类型: ${commentSafe(step.type)}`);
      }
    });

    if (pagination) {
      const endPage = pagination.startPage + pagination.maxPages;
      lines.push('');
      lines.push(`  // ========== 列表翻页循环模板 (${pagination.mode}) ==========`);
      lines.push(`  const MAX_PAGES = ${pagination.maxPages};`);
      lines.push(`  const WAIT_AFTER_PAGE_MS = ${pagination.waitAfterPageMs};`);

      if (pagination.mode === 'infinite_scroll') {
        lines.push('  let lastHeight = 0;');
        lines.push('  for (let round = 1; round <= MAX_PAGES; round++) {');
        lines.push('    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));');
        lines.push('    await page.waitForTimeout(WAIT_AFTER_PAGE_MS);');
        lines.push('    const newHeight = await page.evaluate(() => document.body.scrollHeight);');
        lines.push('    if (newHeight === lastHeight) break;');
        lines.push('    lastHeight = newHeight;');
        lines.push('  }');
        emitPlaywrightJsExtractBlock(lines, '  ', extractSteps, pagination, '0');
      } else {
        lines.push(`  for (let pageNum = ${pagination.startPage}; pageNum < ${endPage}; pageNum++) {`);
        lines.push('    console.log(`正在采集第 ${pageNum} 页...`);');
        if (pagination.mode === 'url_param' && pagination.urlTemplate) {
          lines.push(`    const url = ${jsStr(pagination.urlTemplate)}.replace('{page}', String(pageNum));`);
          lines.push("    await page.goto(url, { waitUntil: 'domcontentloaded' });");
          lines.push('    await page.waitForTimeout(WAIT_AFTER_PAGE_MS);');
        }
        emitPlaywrightJsExtractBlock(lines, '    ', extractSteps, pagination, 'pageNum');
        if (pagination.mode === 'next_button') {
          const nextSel = playwrightSelectorStr(pagination.nextButtonSelector) || '.next-page';
          lines.push(`    if (pageNum >= ${endPage - 1}) break;`);
          lines.push(`    const nextBtn = page.locator(${jsStr(nextSel)}).first();`);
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
      if (pagination.listenApiPattern) {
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
    const itemSel = pagination.itemSelector ? playwrightSelectorStr(pagination.itemSelector) : '';
    if (itemSel) {
      lines.push(`${ind}const cards = await page.locator(${jsStr(itemSel)}).all();`);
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
      lines.push(`${ind}  allResults.push(row);`);
      lines.push(`${ind}}`);
      return;
    }

    if (extractSteps.length === 0) {
      lines.push(`${ind}allResults.push({ page: ${pageExpr}, url: page.url() });`);
      return;
    }

    lines.push(`${ind}const pageRecord = { page: ${pageExpr} };`);
    extractSteps.forEach((es, idx) => {
      const field = es.fieldName || `field_${idx + 1}`;
      const attr = es.extractAttr || 'text';
      const pwSel = playwrightSelectorStr(getPrimarySelector(es));
      const multi = Boolean(es.extractMultiple);
      if (multi) {
        if (attr === 'text') {
          lines.push(`${ind}pageRecord[${jsStr(field)}] = (await page.locator(${jsStr(pwSel)}).allInnerTexts()).map((t) => t.trim());`);
        } else {
          lines.push(`${ind}pageRecord[${jsStr(field)}] = await page.locator(${jsStr(pwSel)}).evaluateAll((els, a) => els.map((e) => a === 'html' ? e.innerHTML : e.getAttribute(a)), ${jsStr(attr)});`);
        }
      } else {
        if (attr === 'text') {
          lines.push(`${ind}pageRecord[${jsStr(field)}] = (await page.locator(${jsStr(pwSel)}).first().innerText()).trim();`);
        } else if (attr === 'html') {
          lines.push(`${ind}pageRecord[${jsStr(field)}] = await page.locator(${jsStr(pwSel)}).first().innerHTML();`);
        } else {
          lines.push(`${ind}pageRecord[${jsStr(field)}] = await page.locator(${jsStr(pwSel)}).first().getAttribute(${jsStr(attr)});`);
        }
      }
    });
    lines.push(`${ind}allResults.push(pageRecord);`);
  }

  function exportSeleniumPython(steps, meta) {
    const pagination = getPaginationConfig(meta);
    const hasExtract = steps.some((s) => s.type === 'extract');
    const hasSelect = steps.some((s) => s.type === 'select');
    const hasDblClick = steps.some((s) => s.type === 'dblclick');
    const hasPress = steps.some((s) => s.type === 'press');
    const hasWait = steps.some((s) => s.type === 'wait') || Boolean(pagination);

    const lines = [];
    if (pagination && (pagination.outputFormat === 'json' || pagination.listenApiPattern)) lines.push('import json');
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
        lines.push(`URL_TEMPLATE = ${pyStr(pagination.urlTemplate)}`);
      }
      lines.push('', '');
    }

    lines.push(
      'def run():',
      '    driver = webdriver.Chrome()',
      '    wait = WebDriverWait(driver, 15)'
    );
    if (!pagination && hasExtract) lines.push('    extracted_data = {}');
    if (pagination) lines.push('    all_results = []');
    lines.push('    try:');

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
    setupSteps.forEach((step, idx) => {
      const n = idx + 1;
      const sel = getPrimarySelector(step);
      lines.push('');
      lines.push(`        # Step ${n}: ${commentSafe(step.label || step.type)}`);
      if (step.isTopFrame === false && step.frameUrl) {
        lines.push(`        # 注意: 该操作发生在 iframe 中 (${commentSafe(step.frameUrl)})，请先 driver.switch_to.frame(...)`);
      }

      switch (step.type) {
        case 'goto':
          lines.push(`        driver.get(${pyStr(step.url)})`);
          break;
        case 'new_tab':
          lines.push('        driver.switch_to.window(driver.window_handles[-1])');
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
          lines.push(`        el.send_keys(${pyStr(step.value || '')})`);
          break;
        case 'select':
          lines.push(`        Select(wait.until(EC.presence_of_element_located(${byTuple(sel)}))).select_by_value(${pyStr(step.value || '')})`);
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
        case 'api_capture':
          lines.push(`        # 提示: 原生 Selenium 不直接拦截响应体，目标接口: ${commentSafe(step.urlPattern || step.url || '')}`);
          lines.push('        # 建议改用 Playwright / DrissionPage 或 Python requests 直连该接口');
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
    });

    if (pagination) {
      const ind = '            ';
      const endPage = pagination.startPage + pagination.maxPages;
      lines.push('');
      lines.push(`        # ========== 列表翻页循环模板 (${pagination.mode}) ==========`);
      if (pagination.mode === 'infinite_scroll') {
        lines.push('        last_height = 0');
        lines.push('        for page_num in range(1, MAX_PAGES + 1):');
        lines.push(`${ind}driver.execute_script("window.scrollTo(0, document.body.scrollHeight);")`);
        lines.push(`${ind}time.sleep(WAIT_SECONDS)`);
        lines.push(`${ind}new_height = driver.execute_script("return document.body.scrollHeight;")`);
        lines.push(`${ind}if new_height == last_height:`);
        lines.push(`${ind}    break`);
        lines.push(`${ind}last_height = new_height`);
        emitSeleniumExtractBlock(lines, '        ', extractSteps, pagination, '0', byArgs);
      } else {
        lines.push(`        for page_num in range(${pagination.startPage}, ${endPage}):`);
        lines.push(`${ind}print(f"正在采集第 {page_num} 页...")`);
        if (pagination.mode === 'url_param' && pagination.urlTemplate) {
          lines.push(`${ind}driver.get(URL_TEMPLATE.replace("{page}", str(page_num)))`);
          lines.push(`${ind}time.sleep(WAIT_SECONDS)`);
        }
        emitSeleniumExtractBlock(lines, ind, extractSteps, pagination, 'page_num', byArgs);
        if (pagination.mode === 'next_button') {
          const nextSel = pagination.nextButtonSelector || { type: 'css', value: '.next-page' };
          lines.push(`${ind}if page_num >= ${endPage - 1}:`);
          lines.push(`${ind}    break`);
          lines.push(`${ind}try:`);
          lines.push(`${ind}    next_btn = driver.find_element(${byArgs(nextSel)})`);
          lines.push(`${ind}    if not next_btn.is_displayed() or not next_btn.is_enabled():`);
          lines.push(`${ind}        break`);
          lines.push(`${ind}    next_btn.click()`);
          lines.push(`${ind}    time.sleep(WAIT_SECONDS)`);
          lines.push(`${ind}except NoSuchElementException:`);
          lines.push(`${ind}    break`);
        }
      }
      lines.push('');
      appendPythonSaveSnippet(lines, '        ', 'all_results', pagination.outputFormat);
    } else {
      lines.push('');
      if (hasExtract) lines.push('        print("采集结果:", extracted_data)');
    }

    lines.push('    finally:', '        driver.quit()', '', '', 'if __name__ == "__main__":', '    run()');
    return lines.join('\n') + '\n';
  }

  function emitSeleniumExtractBlock(lines, ind, extractSteps, pagination, pageExpr, byArgs) {
    if (pagination.itemSelector) {
      lines.push(`${ind}for card in driver.find_elements(${byArgs(pagination.itemSelector)}):`);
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
      lines.push(`${ind}    all_results.append(row)`);
      return;
    }

    if (extractSteps.length === 0) {
      lines.push(`${ind}all_results.append({"page": ${pageExpr}, "url": driver.current_url})`);
      return;
    }

    lines.push(`${ind}page_record = {"page": ${pageExpr}}`);
    extractSteps.forEach((es, idx) => {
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
    });
    lines.push(`${ind}all_results.append(page_record)`);
  }

  function exportPythonRequests(steps, meta) {
    const reqs = Array.isArray(meta && meta.networkRequests) ? meta.networkRequests : [];
    const pagination = getPaginationConfig(meta);
    const jsonReqs = reqs.filter((r) => r.isJson);
    const selectedReqs = jsonReqs.length > 0 ? jsonReqs : reqs;

    const lines = [
      'import json',
      'import time',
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

    if (selectedReqs.length === 0) {
      lines.push('');
      lines.push('    # 尚未抓到 XHR/Fetch 接口请求。请在录制时开启「抓取 XHR/Fetch 接口」并操作页面触发数据加载。');
      const fallbackUrl = (meta && meta.startUrl) || (steps[0] && steps[0].url) || 'https://example.com/api/list?page=1';
      lines.push(`    resp = session.get(${pyStr(fallbackUrl)}, timeout=15)`);
      lines.push('    resp.raise_for_status()');
      lines.push('    print(resp.text[:500])');
    } else if (pagination) {
      const rawMethod = String(targetReq.method || 'GET').toUpperCase();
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

      const bodyPageKey = parsedUrl.pageKey ? null : networkUtils.findPageKey(parsedJsonBody);

      lines.push('    all_results = []');
      lines.push(`    # 基于抓包接口生成翻页循环模板: [${rawMethod}] ${commentSafe(targetReq.pathname || targetReq.url)}`);
      lines.push(`    base_url = ${pyStr(parsedUrl.baseUrl)}`);
      lines.push(`    headers = ${toPythonLiteral(reqHeaders, 1)}`);
      lines.push(`    base_params = ${toPythonLiteral(parsedUrl.params, 1)}`);
      if (hasBody) {
        if (parsedJsonBody !== null) {
          lines.push(`    base_payload = ${toPythonLiteral(parsedJsonBody, 1)}`);
        } else {
          lines.push(`    raw_body = ${pyStr(bodyStr)}`);
        }
      }
      lines.push(`    for page_num in range(${pagination.startPage}, ${pagination.startPage + pagination.maxPages}):`);
      lines.push('        params = dict(base_params)');
      if (bodyPageKey) {
        lines.push('        payload = dict(base_payload)');
        const pageValue = typeof parsedJsonBody[bodyPageKey] === 'string' ? 'str(page_num)' : 'page_num';
        lines.push(`        payload[${pyStr(bodyPageKey)}] = ${pageValue}`);
        lines.push(`        resp = ${callExpr}, headers=headers, params=params, json=payload, timeout=15)`);
      } else {
        const queryKey = parsedUrl.pageKey || networkUtils.defaultPageKey(parsedUrl.params);
        lines.push(`        params[${pyStr(queryKey)}] = page_num`);
        if (hasBody) {
          if (parsedJsonBody !== null) {
            lines.push('        payload = dict(base_payload) if isinstance(base_payload, dict) else base_payload');
            lines.push(`        resp = ${callExpr}, headers=headers, params=params, json=payload, timeout=15)`);
          } else {
            lines.push(`        resp = ${callExpr}, headers=headers, params=params, data=raw_body.encode("utf-8"), timeout=15)`);
          }
        } else {
          lines.push(`        resp = ${callExpr}, headers=headers, params=params, timeout=15)`);
        }
      }
      lines.push('        resp.raise_for_status()');
      lines.push('        data = resp.json() if "json" in resp.headers.get("content-type", "") else resp.text');
      lines.push('        all_results.append({"page": page_num, "data": data})');
      lines.push(`        time.sleep(${(pagination.waitAfterPageMs / 1000).toFixed(2)})`);
      lines.push('');
      lines.push('    with open("crawled_api_data.json", "w", encoding="utf-8") as f:');
      lines.push('        json.dump(all_results, f, ensure_ascii=False, indent=2)');
      lines.push('    print(f"已保存 {len(all_results)} 页接口响应到 crawled_api_data.json")');
    } else {
      selectedReqs.slice(0, 12).forEach((req, idx) => {
        const n = idx + 1;
        const rawMethod = String(req.method || 'GET').toUpperCase();
        const method = rawMethod.toLowerCase();
        const standardMethods = new Set(['get', 'post', 'put', 'delete', 'patch', 'head', 'options']);
        const callExpr = standardMethods.has(method)
          ? `session.${method}(url_${n}`
          : `session.request(${pyStr(rawMethod)}, url_${n}`;
        lines.push('');
        lines.push(`    # API ${n}: [${rawMethod}] ${commentSafe(req.pathname || req.url)} (${req.jsonSummary || req.status})`);
        lines.push(`    url_${n} = ${pyStr(req.url)}`);
        lines.push(`    headers_${n} = ${toPythonLiteral(req.requestHeaders || {}, 1)}`);
        if (req.requestBody && !['get', 'head'].includes(method)) {
          let parsedBody = null;
          try {
            parsedBody = JSON.parse(req.requestBody);
          } catch (_err) {
            parsedBody = null;
          }
          if (parsedBody !== null) {
            lines.push(`    payload_${n} = ${toPythonLiteral(parsedBody, 1)}`);
            lines.push(`    resp_${n} = ${callExpr}, headers=headers_${n}, json=payload_${n}, timeout=15)`);
          } else {
            lines.push(`    body_${n} = ${pyStr(req.requestBody)}`);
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
        responseContentType: req.responseContentType,
        responseBodyPreview: req.responseBodyPreview,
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
