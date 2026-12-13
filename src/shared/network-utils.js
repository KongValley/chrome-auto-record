(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  root.AutoRecordNetworkUtils = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const STATIC_EXT_RE = /\.(?:js|mjs|css|map|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|otf|mp4|webm|mp3|wav|pdf)(?:[?#]|$)/i;
  const NOISE_HOST_PATTERNS = [
    /google-analytics\.com/i,
    /googletagmanager\.com/i,
    /doubleclick\.net/i,
    /hm\.baidu\.com/i,
    /cnzz\.com/i,
    /sentry\.io/i,
    /hotjar\.com/i,
    /clarity\.ms/i,
    /mixpanel\.com/i,
    /segment\.io/i,
    /datadoghq\.com/i,
    /log-ingestion/i,
    /beacon/i
  ];
  const SENSITIVE_HEADER_RE = /^(authorization|cookie|set-cookie|x-api-key|x-auth-token|proxy-authorization)$/i;

  function generateRequestId() {
    return 'req_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
  }

  function shouldIgnoreRequest(req, options) {
    const opts = Object.assign({ ignoreStatic: true, ignoreAnalytics: true }, options || {});
    if (!req || !req.url) return true;
    const url = String(req.url);
    if (!url.startsWith('http://') && !url.startsWith('https://')) {
      return true;
    }
    if (opts.ignoreStatic && STATIC_EXT_RE.test(url)) {
      return true;
    }
    if (opts.ignoreAnalytics && NOISE_HOST_PATTERNS.some((re) => re.test(url))) {
      return true;
    }
    return false;
  }

  function sanitizeHeaders(headers, maskSensitive) {
    const out = {};
    if (!headers || typeof headers !== 'object') return out;
    Object.keys(headers).forEach((key) => {
      const k = String(key).trim();
      if (!k) return;
      const val = String(headers[key] == null ? '' : headers[key]);
      if (maskSensitive && SENSITIVE_HEADER_RE.test(k)) {
        out[k] = '{{MASKED_HEADER}}';
      } else {
        out[k] = val;
      }
    });
    return out;
  }

  function summarizeJson(text) {
    if (!text || typeof text !== 'string') return { isJson: false, summary: '' };
    const trimmed = text.trim();
    if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) {
      return { isJson: false, summary: '' };
    }
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return { isJson: true, summary: `JSON Array(${parsed.length})` };
      }
      if (parsed && typeof parsed === 'object') {
        const keys = Object.keys(parsed);
        const arrayHint = [];
        for (let i = 0; i < keys.length; i += 1) {
          const k = keys[i];
          const v = parsed[k];
          if (Array.isArray(v)) {
            arrayHint.push(`${k}[${v.length}]`);
          } else if (v && typeof v === 'object') {
            const subKeys = Object.keys(v);
            for (let j = 0; j < subKeys.length; j += 1) {
              const sk = subKeys[j];
              if (Array.isArray(v[sk])) {
                arrayHint.push(`${k}.${sk}[${v[sk].length}]`);
                break;
              }
            }
          }
          if (arrayHint.length >= 2) break;
        }
        if (arrayHint.length > 0) {
          return { isJson: true, summary: `JSON · ${arrayHint.join(', ')}` };
        }
        return { isJson: true, summary: `JSON { ${keys.slice(0, 4).join(', ')}${keys.length > 4 ? ', …' : ''} }` };
      }
    } catch (_err) {
      // Truncated JSON preview may not parse completely; check heuristic
      if (/^[\[{]\s*"/.test(trimmed)) {
        return { isJson: true, summary: 'JSON (已截断预览)' };
      }
    }
    return { isJson: false, summary: '' };
  }

  function normalizeCapturedRequest(raw, settings) {
    const maskSensitive = !settings || settings.maskPasswords !== false;
    const url = String((raw && raw.url) || '');
    let pathname = url;
    let host = '';
    try {
      const parsed = new URL(url);
      host = parsed.host;
      pathname = parsed.pathname + (parsed.search || '');
    } catch (_err) {
      // ignore
    }

    const responseBodyPreview = String((raw && raw.responseBodyPreview) || '');
    const contentType = String((raw && raw.responseContentType) || '');
    const jsonMeta = summarizeJson(responseBodyPreview);
    const isJson = jsonMeta.isJson || /json/i.test(contentType);

    return {
      id: (raw && raw.id) || generateRequestId(),
      kind: (raw && raw.kind) || 'fetch',
      method: String((raw && raw.method) || 'GET').toUpperCase(),
      url,
      host,
      pathname,
      pageUrl: String((raw && raw.pageUrl) || ''),
      requestHeaders: sanitizeHeaders(raw && raw.requestHeaders, maskSensitive),
      requestBody: raw && raw.requestBody != null ? String(raw.requestBody) : '',
      status: Number(raw && raw.status) || 0,
      responseContentType: contentType,
      responseBodyPreview,
      responseSize: Number(raw && raw.responseSize) || responseBodyPreview.length,
      isJson,
      jsonSummary: jsonMeta.summary || (isJson ? 'JSON' : ''),
      durationMs: Math.max(0, Math.round(Number(raw && raw.durationMs) || 0)),
      timestamp: Number(raw && raw.timestamp) || Date.now()
    };
  }

  function shellSingleQuote(str) {
    return "'" + String(str == null ? '' : str).replace(/'/g, "'\\''") + "'";
  }

  function toCurl(req) {
    if (!req || !req.url) return '';
    const lines = [`curl -X ${req.method || 'GET'} ${shellSingleQuote(req.url)}`];
    const headers = req.requestHeaders || {};
    Object.keys(headers).forEach((k) => {
      lines.push(`  -H ${shellSingleQuote(`${k}: ${headers[k]}`)}`);
    });
    if (req.requestBody && !['GET', 'HEAD'].includes((req.method || 'GET').toUpperCase())) {
      lines.push(`  --data-raw ${shellSingleQuote(req.requestBody)}`);
    }
    return lines.join(' \\\n');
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

  function toPythonRequests(req) {
    if (!req || !req.url) return '';
    const rawMethod = String(req.method || 'GET').toUpperCase();
    const method = rawMethod.toLowerCase();
    const standardMethods = new Set(['get', 'post', 'put', 'delete', 'patch', 'head', 'options']);
    const callPrefix = standardMethods.has(method)
      ? `requests.${method}(url`
      : `requests.request(${JSON.stringify(rawMethod)}, url`;

    const headers = req.requestHeaders || {};
    const hasHeaders = Object.keys(headers).length > 0;
    const body = req.requestBody || '';
    const contentType = Object.keys(headers).find((k) => k.toLowerCase() === 'content-type');
    const isJsonBody =
      Boolean(body) &&
      ((contentType && /json/i.test(headers[contentType])) || /^\s*[\[{]/.test(body));

    const lines = [
      'import requests',
      '',
      `url = ${JSON.stringify(req.url)}`
    ];

    if (hasHeaders) {
      lines.push(`headers = ${toPythonLiteral(headers, 0)}`);
    } else {
      lines.push('headers = {}');
    }

    if (body && !['get', 'head'].includes(method)) {
      if (isJsonBody) {
        try {
          const parsed = JSON.parse(body);
          lines.push(`payload = ${toPythonLiteral(parsed, 0)}`);
          lines.push(`resp = ${callPrefix}, headers=headers, json=payload, timeout=15)`);
        } catch (_err) {
          lines.push(`data = ${JSON.stringify(body)}`);
          lines.push(`resp = ${callPrefix}, headers=headers, data=data.encode("utf-8"), timeout=15)`);
        }
      } else {
        lines.push(`data = ${JSON.stringify(body)}`);
        lines.push(`resp = ${callPrefix}, headers=headers, data=data.encode("utf-8"), timeout=15)`);
      }
    } else {
      lines.push(`resp = ${callPrefix}, headers=headers, timeout=15)`);
    }

    lines.push('resp.raise_for_status()');
    if (req.isJson) {
      lines.push('print(resp.json())');
    } else {
      lines.push('print(resp.text[:500])');
    }
    return lines.join('\n') + '\n';
  }

  function extractUrlPattern(url) {
    try {
      const parsed = new URL(url);
      return parsed.pathname;
    } catch (_err) {
      return String(url || '').split('?')[0];
    }
  }

  const PAGE_PARAM_KEYS = ['page', 'pageNum', 'pageNo', 'page_num', 'page_no', 'currPage', 'pn', 'p', 'current'];

  function findPageKey(params) {
    if (!params || typeof params !== 'object' || Array.isArray(params)) return null;
    for (const key of PAGE_PARAM_KEYS) {
      const value = params[key];
      if (Number.isSafeInteger(value) && value >= 0) return key;
      if (typeof value === 'string' && /^\d+$/.test(value)) return key;
    }
    return null;
  }

  function defaultPageKey(params) {
    return PAGE_PARAM_KEYS.find((key) => !Object.hasOwn(params, key)) || 'pageIndex';
  }

  function suggestUrlPageTemplate(url) {
    if (!url) return '';
    try {
      const parsed = new URL(url);
      const params = Object.fromEntries(parsed.searchParams);
      const key = findPageKey(params) || defaultPageKey(params);
      parsed.searchParams.set(key, '{page}');
      return parsed.toString().replace(`${key}=%7Bpage%7D`, `${key}={page}`);
    } catch (_err) {
      return url;
    }
  }

  return {
    generateRequestId,
    shouldIgnoreRequest,
    sanitizeHeaders,
    summarizeJson,
    normalizeCapturedRequest,
    toPythonLiteral,
    toCurl,
    toPythonRequests,
    extractUrlPattern,
    findPageKey,
    defaultPageKey,
    suggestUrlPageTemplate
  };
});
