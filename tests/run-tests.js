'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const Selector = require('../src/shared/selector.js');
const StepUtils = require('../src/shared/step-utils.js');
const NetworkUtils = require('../src/shared/network-utils.js');
const Exporters = require('../src/shared/exporters.js');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  PASS  ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`  FAIL  ${name}`);
    console.error('       ', err && err.stack ? err.stack : err);
    failed += 1;
  }
}

// Lightweight DOM mock for selector engine unit testing
function createMockElement(tagName, attrs = {}, text = '', children = []) {
  const classes = (attrs.class || '').split(/\s+/).filter(Boolean);
  const el = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    id: attrs.id || '',
    type: attrs.type || '',
    value: attrs.value || '',
    placeholder: attrs.placeholder || '',
    innerText: text,
    textContent: text,
    isContentEditable: Boolean(attrs.contenteditable),
    classList: classes,
    children: [],
    parentElement: null,
    previousElementSibling: null,
    ownerDocument: null,
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null;
    }
  };
  children.forEach((child, idx) => {
    child.parentElement = el;
    child.previousElementSibling = idx > 0 ? children[idx - 1] : null;
    el.children.push(child);
  });
  return el;
}

function createMockDoc(uniqueSelectors = new Set()) {
  return {
    querySelectorAll(sel) {
      return uniqueSelectors.has(sel) ? [{}] : [{}, {}];
    },
    evaluate(xp) {
      return { snapshotLength: uniqueSelectors.has(xp) ? 1 : 2 };
    }
  };
}

console.log('\n[1] Selector Engine Tests');

test('identifies dynamic vs stable IDs', () => {
  assert.equal(Selector.isDynamicId('550e8400-e29b-41d4-a716-446655440000'), true);
  assert.equal(Selector.isDynamicId(':r1a:'), true);
  assert.equal(Selector.isDynamicId('react-select-3-input'), true);
  assert.equal(Selector.isDynamicId('el-id-9981-2'), true);
  assert.equal(Selector.isDynamicId('123456'), true);
  assert.equal(Selector.isDynamicId('search-input'), false);
  assert.equal(Selector.isDynamicId('loginForm'), false);
});

test('filters volatile classes and preserves stable classes', () => {
  const el = createMockElement('button', {
    class: 'btn-submit primary active hover:bg-blue-500 css-1a2b3c4 Button_root__9xK2a is-focused'
  });
  assert.deepEqual(Selector.getStableClasses(el), ['btn-submit', 'primary']);
});

test('resolves nested svg/span clicks to interactive button ancestor', () => {
  const pathEl = createMockElement('path');
  const svgEl = createMockElement('svg', {}, '', [pathEl]);
  const btnEl = createMockElement('button', { id: 'submit-btn' }, '提交', [svgEl]);
  const formEl = createMockElement('form', {}, '', [btnEl]);
  void formEl;
  assert.equal(Selector.resolveInteractiveTarget(pathEl), btnEl);
});

test('prefers data-testid over dynamic id and ranks unique candidates', () => {
  const input = createMockElement('input', {
    id: 'react-select-5-input',
    'data-testid': 'keyword-box',
    name: 'q',
    placeholder: '搜索商品'
  });
  const doc = createMockDoc(
    new Set([
      '[data-testid="keyword-box"]',
      'input[name="q"]',
      'input[placeholder="搜索商品"]',
      '//input[@name="q"]'
    ])
  );
  input.ownerDocument = doc;

  const result = Selector.buildSelectorCandidates(input, doc);
  assert.equal(result.primary.value, '[data-testid="keyword-box"]');
  assert.equal(result.primary.type, 'css');
  assert.ok(result.candidates.length >= 3);
  assert.ok(result.candidates.some((c) => c.value === 'input[name="q"]'));
  assert.ok(result.candidates.some((c) => c.type === 'xpath'));
});

test('escapes XPath strings with mixed quotes', () => {
  assert.equal(Selector.escapeXPathString('simple'), '"simple"');
  assert.equal(Selector.escapeXPathString('say "hi"'), `'say "hi"'`);
  assert.equal(Selector.escapeXPathString(`a'b"c`), `concat("a'b", '"', "c")`);
});

test('builds repeating list container selector matching multiple cards', () => {
  const card = createMockElement('div', { class: 'product-card active' }, '商品1');
  const list = createMockElement('div', { id: 'results' }, '', [card]);
  const doc = {
    querySelectorAll(sel) {
      if (sel === 'div.product-card') return [{}, {}, {}];
      return [{}];
    }
  };
  card.ownerDocument = doc;
  void list;
  const res = Selector.buildListSelector(card, doc);
  assert.equal(res.selector.value, 'div.product-card');
  assert.equal(res.matchCount, 3);
});

console.log('\n[2] Step Utils & Coalescing Tests');

test('deduplicates consecutive goto to same URL', () => {
  let steps = [];
  steps = StepUtils.appendStep(steps, { type: 'goto', url: 'https://example.com' });
  steps = StepUtils.appendStep(steps, { type: 'goto', url: 'https://example.com' });
  assert.equal(steps.length, 1);
});

test('merges focusing click + repeated fills on same input', () => {
  const sel = { type: 'css', value: '#kw' };
  let steps = [];
  steps = StepUtils.appendStep(steps, { type: 'click', selector: sel, frameUrl: 'https://a.com' });
  steps = StepUtils.appendStep(steps, { type: 'fill', selector: sel, frameUrl: 'https://a.com', value: '爬' });
  steps = StepUtils.appendStep(steps, { type: 'fill', selector: sel, frameUrl: 'https://a.com', value: '爬虫工具' });
  assert.equal(steps.length, 1);
  assert.equal(steps[0].type, 'fill');
  assert.equal(steps[0].value, '爬虫工具');
});

test('masks password values when maskPasswords is enabled', () => {
  const steps = StepUtils.appendStep(
    [],
    {
      type: 'fill',
      selector: { type: 'css', value: 'input[name="pwd"]' },
      element: { tagName: 'input', inputType: 'password', isPassword: true },
      value: 'super-secret-123'
    },
    { maskPasswords: true }
  );
  assert.equal(steps[0].isSensitive, true);
  assert.equal(steps[0].masked, true);
  assert.equal(steps[0].value, '{{PASSWORD}}');
});

test('collapses double clicks cleanly', () => {
  const sel = { type: 'css', value: '.row-item' };
  const t = Date.now();
  let steps = [];
  steps = StepUtils.appendStep(steps, { type: 'click', selector: sel, timestamp: t });
  steps = StepUtils.appendStep(steps, { type: 'click', selector: sel, timestamp: t + 100 });
  steps = StepUtils.appendStep(steps, { type: 'dblclick', selector: sel, timestamp: t + 150 });
  assert.equal(steps.length, 1);
  assert.equal(steps[0].type, 'dblclick');
});

console.log('\n[3] Crawler Script Exporters Tests');

const sampleSteps = [
  {
    type: 'goto',
    label: '访问页面 https://shop.example.com',
    url: 'https://shop.example.com'
  },
  {
    type: 'fill',
    label: '输入 "显卡" 到 搜索框',
    selector: { type: 'css', value: 'input[name="q"]' },
    value: '显卡',
    element: { tagName: 'input', name: 'q' }
  },
  {
    type: 'press',
    label: '按键 Enter',
    selector: { type: 'css', value: 'input[name="q"]' },
    key: 'Enter'
  },
  {
    type: 'select',
    label: '选择 "价格从低到高"',
    selector: { type: 'css', value: '#sort' },
    value: 'price_asc',
    optionText: '价格从低到高'
  },
  {
    type: 'click',
    label: '点击 仅看有货',
    selector: { type: 'xpath', value: '//button[normalize-space()="仅看有货"]' },
    isTopFrame: false,
    frameUrl: 'https://shop.example.com/iframe/filter'
  },
  {
    type: 'wait',
    label: '等待 1500ms',
    durationMs: 1500
  },
  {
    type: 'extract',
    label: '采集 [titles] (text)',
    selector: { type: 'css', value: '.product-card h3' },
    fieldName: 'titles',
    extractAttr: 'text',
    extractMultiple: true,
    sampleValue: 'RTX 5090'
  },
  {
    type: 'extract',
    label: '采集 [first_link] (href)',
    selector: { type: 'css', value: '.product-card a.detail' },
    fieldName: 'first_link',
    extractAttr: 'href',
    extractMultiple: false,
    sampleValue: '/item/1001'
  }
];

test('exports Playwright Python script correctly', () => {
  const code = Exporters.exportSteps(sampleSteps, 'playwright-python');
  assert.ok(code.includes('from playwright.sync_api import sync_playwright'));
  assert.ok(code.includes('page.goto("https://shop.example.com"'));
  assert.ok(code.includes('page.locator("input[name=\\"q\\"]").first.fill("显卡")'));
  assert.ok(code.includes('page.locator("xpath=//button[normalize-space()=\\"仅看有货\\"]").first.click()'));
  assert.ok(code.includes('iframe'));
  assert.ok(code.includes('all_inner_texts()'));
  assert.ok(code.includes('get_attribute("href")'));
});

test('exports DrissionPage Python script correctly', () => {
  const code = Exporters.exportSteps(sampleSteps, 'drissionpage-python');
  assert.ok(code.includes('from DrissionPage import ChromiumPage'));
  assert.ok(code.includes('import time'));
  assert.ok(code.includes('page.get("https://shop.example.com")'));
  assert.ok(code.includes('page.ele("css:input[name=\\"q\\"]").input("显卡", clear=True)'));
  assert.ok(code.includes('page.ele("css:input[name=\\"q\\"]").input("\\n")'));
  assert.ok(code.includes('page.ele("xpath://button[normalize-space()=\\"仅看有货\\"]").click()'));
  assert.ok(code.includes('page.eles("css:.product-card h3")'));
  assert.ok(code.includes('.attr("href")'));
});

test('exports Selenium Python script correctly', () => {
  const code = Exporters.exportSteps(sampleSteps, 'selenium-python');
  assert.ok(code.includes('from selenium import webdriver'));
  assert.ok(code.includes('from selenium.webdriver.support.ui import Select'));
  assert.ok(code.includes('By.CSS_SELECTOR, "input[name=\\"q\\"]"'));
  assert.ok(code.includes('By.XPATH, "//button[normalize-space()=\\"仅看有货\\"]"'));
  assert.ok(code.includes('Keys.ENTER'));
  assert.ok(code.includes('driver.find_elements(By.CSS_SELECTOR, ".product-card h3")'));
});

test('exports Playwright JS script correctly', () => {
  const code = Exporters.exportSteps(sampleSteps, 'playwright-js');
  assert.ok(code.includes("require('playwright')"));
  assert.ok(code.includes('await page.goto("https://shop.example.com"'));
  assert.ok(code.includes('allInnerTexts()'));
});

test('exports valid structured JSON and AI prompt', () => {
  const jsonText = Exporters.exportSteps(sampleSteps, 'json');
  const parsed = JSON.parse(jsonText);
  assert.equal(parsed.stepCount, sampleSteps.length);
  assert.equal(parsed.steps[6].fieldName, 'titles');
  assert.equal(parsed.steps[6].extractMultiple, true);

  const md = Exporters.exportSteps(sampleSteps, 'ai-prompt');
  assert.ok(md.includes('# 网页操作与接口抓包录制记录'));
  assert.ok(md.includes('采集字段'));
  assert.ok(md.includes('RTX 5090'));
});

console.log('\n[4] Manifest & File Integrity Tests');

test('manifest.json is valid MV3 and all referenced assets exist', () => {
  const rootDir = path.resolve(__dirname, '..');
  const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);

  const refs = [
    manifest.side_panel.default_path,
    manifest.background.service_worker,
    ...Object.values(manifest.icons),
    ...Object.values(manifest.action.default_icon),
    ...manifest.content_scripts.flatMap((cs) => cs.js || [])
  ];

  refs.forEach((rel) => {
    const full = path.join(rootDir, rel);
    assert.ok(fs.existsSync(full), `Missing file referenced in manifest.json: ${rel}`);
  });
});

test('manifest.json contains a valid pinned RSA public key', () => {
  const rootDir = path.resolve(__dirname, '..');
  const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, 'manifest.json'), 'utf8'));
  assert.equal(typeof manifest.key, 'string');
  assert.ok(manifest.key.length > 100);
  const der = Buffer.from(manifest.key, 'base64');
  const keyObj = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
  assert.equal(keyObj.asymmetricKeyType, 'rsa');
  const hash = crypto.createHash('sha256').update(der).digest();
  let extId = '';
  for (let i = 0; i < 16; i += 1) {
    extId += String.fromCharCode(97 + ((hash[i] >> 4) & 0xf));
    extId += String.fromCharCode(97 + (hash[i] & 0xf));
  }
  assert.match(extId, /^[a-p]{32}$/);
  assert.ok(manifest.content_scripts.some((cs) => cs.world === 'MAIN' && cs.js.includes('src/content/network-hook.js')));
});

console.log('\n[5] Network Capture & Pagination Loop Tests');

test('filters static assets and analytics noise but keeps JSON APIs', () => {
  assert.equal(NetworkUtils.shouldIgnoreRequest({ url: 'https://cdn.example.com/app.bundle.js' }), true);
  assert.equal(NetworkUtils.shouldIgnoreRequest({ url: 'https://www.google-analytics.com/g/collect' }), true);
  assert.equal(NetworkUtils.shouldIgnoreRequest({ url: 'https://api.example.com/v1/products?page=1' }), false);
});

test('normalizes captured API, masks sensitive headers, summarizes JSON, and builds cURL/requests', () => {
  const rec = NetworkUtils.normalizeCapturedRequest(
    {
      kind: 'fetch',
      method: 'POST',
      url: 'https://api.example.com/v1/search?page=1',
      requestHeaders: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-token'
      },
      requestBody: '{"keyword":"显卡","page":1}',
      status: 200,
      responseContentType: 'application/json; charset=utf-8',
      responseBodyPreview: JSON.stringify({ code: 0, data: { items: [{ id: 1 }, { id: 2 }] } }),
      durationMs: 124
    },
    { maskPasswords: true }
  );

  assert.equal(rec.isJson, true);
  assert.equal(rec.jsonSummary, 'JSON · data.items[2]');
  assert.equal(rec.requestHeaders.Authorization, '{{MASKED_HEADER}}');

  const curl = NetworkUtils.toCurl(rec);
  assert.ok(curl.includes("curl -X POST 'https://api.example.com/v1/search?page=1'"));
  assert.ok(curl.includes('--data-raw'));

  const pyReq = NetworkUtils.toPythonRequests(rec);
  assert.ok(pyReq.includes('requests.post(url, headers=headers, json=payload'));
});

test('suggests URL page templates cleanly', () => {
  assert.equal(
    NetworkUtils.suggestUrlPageTemplate('https://shop.example.com/list?q=gpu&page=2'),
    'https://shop.example.com/list?q=gpu&page={page}'
  );
  assert.equal(
    NetworkUtils.suggestUrlPageTemplate('https://shop.example.com/list'),
    'https://shop.example.com/list?page={page}'
  );
});

test('exports Playwright Python with next_button pagination loop, item container, API listener and JSON save', () => {
  const pagination = {
    enabled: true,
    mode: 'next_button',
    nextButtonSelector: { type: 'css', value: 'a.next-page' },
    itemSelector: { type: 'css', value: '.product-card' },
    startPage: 1,
    maxPages: 5,
    waitAfterPageMs: 1200,
    listenApiPattern: '/v1/search',
    outputFormat: 'json'
  };
  const code = Exporters.exportSteps(sampleSteps, 'playwright-python', { pagination });
  assert.ok(code.includes('import json'));
  assert.ok(code.includes('MAX_PAGES = 5'));
  assert.ok(code.includes('for page_num in range(1, 6):'));
  assert.ok(code.includes('cards = page.locator(".product-card").all()'));
  assert.ok(code.includes('page.expect_response'));
  assert.ok(code.includes('"/v1/search"'));
  assert.ok(code.includes('crawled_data.json'));
});

test('exports DrissionPage Python with infinite_scroll pagination and CSV save', () => {
  const pagination = {
    enabled: true,
    mode: 'infinite_scroll',
    itemSelector: { type: 'css', value: '.feed-item' },
    maxPages: 8,
    waitAfterPageMs: 1000,
    listenApiPattern: '/api/feed',
    outputFormat: 'csv'
  };
  const code = Exporters.exportSteps(sampleSteps, 'drissionpage-python', { pagination });
  assert.ok(code.includes('import csv'));
  assert.ok(code.includes('page.listen.start("/api/feed")'));
  assert.ok(code.includes('page.scroll.to_bottom()'));
  assert.ok(code.includes('crawled_data.csv'));
});

test('exports Selenium Python and Playwright JS with url_param pagination', () => {
  const pagination = {
    enabled: true,
    mode: 'url_param',
    urlTemplate: 'https://shop.example.com/list?page={page}',
    startPage: 1,
    maxPages: 3,
    waitAfterPageMs: 1500,
    outputFormat: 'json'
  };
  const selCode = Exporters.exportSteps(sampleSteps, 'selenium-python', { pagination });
  assert.ok(selCode.includes('URL_TEMPLATE = "https://shop.example.com/list?page={page}"'));
  assert.ok(selCode.includes('driver.get(URL_TEMPLATE.replace("{page}", str(page_num)))'));

  const jsCode = Exporters.exportSteps(sampleSteps, 'playwright-js', { pagination });
  assert.ok(jsCode.includes("const fs = require('fs');"));
  assert.ok(jsCode.includes("replace('{page}', String(pageNum))"));
});

test('exports Python requests direct API crawler script from captured requests', () => {
  const reqs = [
    NetworkUtils.normalizeCapturedRequest({
      kind: 'fetch',
      method: 'GET',
      url: 'https://api.example.com/v1/items?page=1',
      status: 200,
      responseContentType: 'application/json',
      responseBodyPreview: '{"items":[1,2,3]}'
    })
  ];
  const code = Exporters.exportSteps(sampleSteps, 'python-requests', {
    networkRequests: reqs,
    pagination: {
      enabled: true,
      mode: 'next_button',
      startPage: 1,
      maxPages: 4,
      waitAfterPageMs: 1000,
      listenApiPattern: '/v1/items',
      outputFormat: 'json'
    }
  });
  assert.ok(code.includes('import requests'));
  assert.ok(code.includes('for page_num in range(1, 5):'));
  assert.ok(code.includes('base_url = "https://api.example.com/v1/items"'));
  assert.ok(code.includes('params["page"] = page_num'));
  assert.ok(code.includes('crawled_api_data.json'));
});

console.log('\n[6] Code Review Regression Tests');

test('relativizes card child CSS and XPath selectors inside itemSelector loops', () => {
  const itemSel = { type: 'css', value: 'div.product-card' };
  const cssRel = Exporters.relativizeSelectorForItem(
    { type: 'css', value: '#list > div.product-card:nth-of-type(1) > h3.title' },
    itemSel
  );
  assert.equal(cssRel.value, 'h3.title');

  const spaceRel = Exporters.relativizeSelectorForItem(
    { type: 'css', value: '.product-card a.detail' },
    { type: 'css', value: '.product-card' }
  );
  assert.equal(spaceRel.value, 'a.detail');

  const xpathRel = Exporters.relativizeSelectorForItem(
    { type: 'xpath', value: '//span[@class="price"]' },
    itemSel
  );
  assert.equal(xpathRel.type, 'xpath');
  assert.equal(xpathRel.value, './/span[@class="price"]');

  const cardSteps = [
    {
      type: 'extract',
      fieldName: 'title',
      extractAttr: 'text',
      selector: { type: 'css', value: '#list > div.product-card:nth-of-type(1) > h3.title' }
    },
    {
      type: 'extract',
      fieldName: 'price',
      extractAttr: 'text',
      selector: { type: 'xpath', value: '//span[@class="price"]' }
    }
  ];
  const pg = { enabled: true, mode: 'next_button', itemSelector: itemSel, maxPages: 2 };
  const pwCode = Exporters.exportSteps(cardSteps, 'playwright-python', { pagination: pg });
  assert.ok(pwCode.includes('card.locator("h3.title").first'));
  assert.ok(pwCode.includes('card.locator("xpath=.//span[@class=\\"price\\"]").first'));

  const selCode = Exporters.exportSteps(cardSteps, 'selenium-python', { pagination: pg });
  assert.ok(selCode.includes('card.find_elements(By.CSS_SELECTOR, "h3.title")'));
  assert.ok(selCode.includes('card.find_elements(By.XPATH, ".//span[@class=\\"price\\"]")'));
});

test('emits valid Python True/False/None literals and UTF-8 body encoding for requests', () => {
  const jsonReq = NetworkUtils.normalizeCapturedRequest({
    kind: 'fetch',
    method: 'POST',
    url: 'https://api.example.com/v1/query?pageNum=1&size=20',
    requestHeaders: { 'Content-Type': 'application/json' },
    requestBody: JSON.stringify({ keyword: '显卡', inStock: true, promo: false, cursor: null }),
    status: 200,
    responseContentType: 'application/json',
    responseBodyPreview: '{"items":[]}'
  });

  const singlePy = NetworkUtils.toPythonRequests(jsonReq);
  assert.ok(singlePy.includes('"inStock": True'));
  assert.ok(singlePy.includes('"promo": False'));
  assert.ok(singlePy.includes('"cursor": None'));
  assert.ok(!singlePy.includes(': true'));
  assert.ok(!singlePy.includes(': false'));
  assert.ok(!singlePy.includes(': null'));

  const pagedPy = Exporters.exportSteps([], 'python-requests', {
    networkRequests: [jsonReq],
    pagination: { enabled: true, mode: 'next_button', startPage: 1, maxPages: 3, waitAfterPageMs: 1000 }
  });
  assert.ok(pagedPy.includes('base_url = "https://api.example.com/v1/query"'));
  assert.ok(pagedPy.includes('"size": "20"'));
  assert.ok(pagedPy.includes('params["pageNum"] = page_num'));
  assert.ok(pagedPy.includes('"inStock": True'));

  const formReq = NetworkUtils.normalizeCapturedRequest({
    kind: 'xhr',
    method: 'POST',
    url: 'https://api.example.com/v1/form',
    requestHeaders: { 'Content-Type': 'application/x-www-form-urlencoded' },
    requestBody: 'q=显卡&sort=1',
    status: 200,
    responseContentType: 'text/plain',
    responseBodyPreview: 'ok'
  });
  const formPy = NetworkUtils.toPythonRequests(formReq);
  assert.ok(formPy.includes('data.encode("utf-8")'));
});

test('Playwright JS supports CSV output and waitForResponse in next_button pagination', () => {
  const jsCode = Exporters.exportSteps(sampleSteps, 'playwright-js', {
    pagination: {
      enabled: true,
      mode: 'next_button',
      nextButtonSelector: { type: 'css', value: 'a.next' },
      maxPages: 3,
      waitAfterPageMs: 1000,
      listenApiPattern: '/v1/list',
      outputFormat: 'csv'
    }
  });
  assert.ok(jsCode.includes('Promise.all(['));
  assert.ok(jsCode.includes('page.waitForResponse'));
  assert.ok(jsCode.includes("crawled_data.csv"));
  assert.ok(jsCode.includes('\\ufeff'));
});

test('buildListSelector avoids bare tag fallback like div', () => {
  const body = createMockElement('body', {});
  const div = createMockElement('div', { class: 'active' }, 'item');
  div.parentElement = body;
  const doc = {
    querySelectorAll(sel) {
      if (sel === 'body > div') return [{}, {}];
      if (sel === 'div') return [{}, {}, {}, {}, {}];
      return [];
    }
  };
  div.ownerDocument = doc;
  const res = Selector.buildListSelector(div, doc);
  assert.equal(res.selector.value, 'body > div');
  assert.equal(res.matchCount, 2);
});

console.log('\n[7] Second-Pass Review (v1.0.1) Regression Tests');

test('coalesces consecutive scroll steps even with null selector', () => {
  let steps = [];
  steps = StepUtils.appendStep(steps, {
    type: 'scroll',
    url: 'https://example.com/list',
    frameUrl: 'https://example.com/list',
    x: 0,
    y: 400
  });
  steps = StepUtils.appendStep(steps, {
    type: 'scroll',
    url: 'https://example.com/list',
    frameUrl: 'https://example.com/list',
    x: 0,
    y: 1200
  });
  assert.equal(steps.length, 1);
  assert.equal(steps[0].y, 1200);
});

test('merges preceding click on same select even after >1.5s delay', () => {
  const sel = { type: 'css', value: '#category' };
  const t = Date.now();
  let steps = [];
  steps = StepUtils.appendStep(steps, { type: 'click', selector: sel, frameUrl: 'https://a.com', timestamp: t });
  steps = StepUtils.appendStep(steps, {
    type: 'select',
    selector: sel,
    frameUrl: 'https://a.com',
    value: 'gpu',
    optionText: '显卡',
    timestamp: t + 4200
  });
  assert.equal(steps.length, 1);
  assert.equal(steps[0].type, 'select');
});

test('updates JSON body page key instead of query params for POST JSON paginated APIs', () => {
  const postApi = NetworkUtils.normalizeCapturedRequest({
    kind: 'fetch',
    method: 'POST',
    url: 'https://api.example.com/v1/products/search?lang=zh',
    requestHeaders: { 'Content-Type': 'application/json' },
    requestBody: JSON.stringify({ keyword: '显卡', pageNum: 1, pageSize: 20, inStock: true }),
    status: 200,
    responseContentType: 'application/json',
    responseBodyPreview: '{"items":[]}'
  });
  const code = Exporters.exportSteps([], 'python-requests', {
    networkRequests: [postApi],
    pagination: { enabled: true, mode: 'next_button', startPage: 1, maxPages: 3, waitAfterPageMs: 1000 }
  });
  assert.ok(code.includes('payload["pageNum"] = page_num'));
  assert.ok(!code.includes('params["page"] = page_num'));
  assert.ok(code.includes('"inStock": True'));
});

test('saves intercepted API responses to crawled_api_responses.json across browser exporters', () => {
  const pg = {
    enabled: true,
    mode: 'next_button',
    nextButtonSelector: { type: 'css', value: '.next' },
    maxPages: 2,
    waitAfterPageMs: 1000,
    listenApiPattern: '/v1/list',
    outputFormat: 'csv'
  };
  const pwPy = Exporters.exportSteps(sampleSteps, 'playwright-python', { pagination: pg });
  assert.ok(pwPy.includes('import json'));
  assert.ok(pwPy.includes('crawled_api_responses.json'));

  const dpPy = Exporters.exportSteps(sampleSteps, 'drissionpage-python', { pagination: pg });
  assert.ok(dpPy.includes('import json'));
  assert.ok(dpPy.includes('crawled_api_responses.json'));

  const pwJs = Exporters.exportSteps(sampleSteps, 'playwright-js', { pagination: pg });
  assert.ok(pwJs.includes('crawled_api_responses.json'));
});

test('prefers structural candidate over card-1-specific href/text inside itemSelector loop and warns when none', () => {
  const itemSel = { type: 'css', value: '.product-card' };
  const stepsWithFallback = [
    {
      type: 'extract',
      fieldName: 'detail_url',
      extractAttr: 'href',
      selector: { type: 'css', strategy: 'href', value: 'a[href="/item/1001"]' },
      selectors: [
        { type: 'css', strategy: 'href', value: 'a[href="/item/1001"]' },
        { type: 'css', strategy: 'css-path', value: '#list > div.product-card:nth-of-type(1) > a.detail-link' }
      ]
    },
    {
      type: 'extract',
      fieldName: 'fixed_title',
      extractAttr: 'text',
      selector: { type: 'xpath', strategy: 'xpath-text', value: '//h3[normalize-space()="RTX 5090"]' },
      selectors: [{ type: 'xpath', strategy: 'xpath-text', value: '//h3[normalize-space()="RTX 5090"]' }]
    }
  ];
  const code = Exporters.exportSteps(stepsWithFallback, 'playwright-python', {
    pagination: { enabled: true, mode: 'next_button', itemSelector: itemSel, maxPages: 2 }
  });
  assert.ok(code.includes('card.locator("a.detail-link").first'));
  assert.ok(code.includes('可能仅匹配第 1 张卡片'));
});

console.log('\n[8] Recording and export regressions');

test('arms Python response listeners before the triggering click, including consecutive captures', () => {
  const code = Exporters.exportSteps([
    sampleSteps[0],
    { type: 'click', selector: { type: 'css', value: '#go' } },
    { type: 'wait', durationMs: 100 },
    { type: 'api_capture', urlPattern: '/products' },
    { type: 'api_capture', urlPattern: '/counts' }
  ], 'playwright-python');
  assert.doesNotMatch(code, /wait_for_response/);
  assert.match(code, /page\.goto[\s\S]+page\.expect_response.*products[\s\S]+page\.expect_response.*counts[\s\S]+#go[\s\S]+pending_4\.value[\s\S]+pending_5\.value/);
});

test('URL pagination navigates before setup and skips redundant navigation for extraction alone', () => {
  const pagination = { enabled: true, mode: 'url_param', urlTemplate: 'https://shop.example.com/list?page={page}' };
  for (const format of ['playwright-python', 'playwright-js', 'drissionpage-python', 'selenium-python']) {
    const code = Exporters.exportSteps(sampleSteps, format, { pagination });
    const navigation = code.indexOf('get("https://shop.example.com")');
    const initial = navigation >= 0 ? navigation : code.indexOf('goto("https://shop.example.com"');
    assert.ok(initial >= 0 && initial < code.indexOf('显卡'), format);
    const simple = Exporters.exportSteps([sampleSteps[0], sampleSteps[6]], format, { pagination });
    assert.doesNotMatch(simple, /(?:get|goto)\("https:\/\/shop\.example\.com"/);
  }
});

test('Playwright JS compiles after two new-tab operations', () => {
  const newTab = { type: 'new_tab', url: 'https://shop.example.com/details' };
  const code = Exporters.exportSteps([sampleSteps[0], newTab, newTab], 'playwright-js');
  assert.equal(code.match(/context\.pages\(\)/g).length, 2);
  new vm.Script(code);
});

test('resolves bound requests across the complete capture list and handles removed bindings', () => {
  const networkRequests = Array.from({ length: 13 }, (_, i) => ({
    id: `r${i + 1}`, url: `https://example.com/data/${i + 1}`, isJson: true
  }));
  const pagination = { enabled: true, listenApiPattern: '/data/13' };
  const generate = () => Exporters.exportSteps([], 'python-requests', { networkRequests, pagination });
  assert.ok(generate().includes('base_url = "https://example.com/data/13"'));
  networkRequests.push({ id: 'r14', url: 'https://example.com/data/13?sort=desc', isJson: false });
  pagination.boundRequestId = 'r14';
  assert.ok(generate().includes('"sort": "desc"'));
  networkRequests.pop();
  assert.ok(generate().includes('重新绑定'));
  assert.ok(!generate().includes('session.get('));
  delete pagination.boundRequestId;
  pagination.listenApiPattern = '/missing';
  assert.ok(generate().includes('重新绑定'));
});

test('keeps business fields intact and preserves numeric string page types', () => {
  const req = { method: 'POST', url: 'https://example.com/items?pageNum=1&current=active' };
  const generate = (body) => Exporters.exportSteps([], 'python-requests', {
    networkRequests: [{ ...req, requestBody: JSON.stringify(body) }], pagination: { enabled: true }
  });
  for (const current of ['active', 2, null, false]) {
    const code = generate({ current });
    assert.ok(code.includes('params["pageNum"] = page_num'));
    assert.ok(code.includes('"current": "active"'));
    assert.ok(!code.includes('payload["current"]'));
  }
  req.url = 'https://example.com/items';
  assert.ok(generate({ current: 'active' }).includes('params["page"] = page_num'));
  assert.ok(generate({ page: '2' }).includes('payload["page"] = str(page_num)'));
});

test('URL templates leave nonnumeric business fields and fragments intact', () => {
  assert.equal(
    NetworkUtils.suggestUrlPageTemplate('https://example.com/list?current=active#results'),
    'https://example.com/list?current=active&page={page}#results'
  );
  assert.equal(
    NetworkUtils.suggestUrlPageTemplate('https://example.com/list?page=details&pageNo=1'),
    'https://example.com/list?page=details&pageNo={page}'
  );
});

console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
if (failed > 0) {
  process.exit(1);
}
