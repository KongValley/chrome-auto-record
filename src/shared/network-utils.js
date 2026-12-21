(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  root.AutoRecordNetworkUtils = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const STATIC_EXT_RE = /\.(?:js|mjs|css|map|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|otf|mp4|webm|mp3|wav|pdf)$/i;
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
    /(?:^|\.)log-ingestion\./i
  ];
  const SENSITIVE_KEY_RE = /(?:pass(?:word)?|pwd|token|secret|api[-_]?key|authorization|cookie|session|csrf|credential|signature|private[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|x-amz-security-token)/i;
  const SENSITIVE_HEADER_RE = /^(authorization|cookie|set-cookie|x-api-key|api-key|x-access-token|x-auth-token|x-session-token|x-csrf-token|x-xsrf-token|x-amz-security-token|proxy-authorization)$/i;
  const MASKED_VALUE = '{{MASKED}}';
  const MASKED_HEADER_VALUE = '{{MASKED_HEADER}}';

  function generateRequestId() {
    return 'req_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
  }

  function normalizeMethod(value) {
    const method = String(value || 'GET').trim().toUpperCase();
    return /^[A-Z][A-Z0-9_-]{0,31}$/.test(method) ? method : '';
  }

  function sanitizeUrl(rawUrl, maskSensitive = true) {
    const value = String(rawUrl || '');
    if (!maskSensitive || !value) return value;
    // Keep duplicate fields, route fragments, and the original escaping of unrelated parameters.
    return value
      .replace(/^(https?:\/\/)[^/?#]*@/i, '$1')
      .replace(/([?&#])([^?&#=]+)=([^&#]*)/g, (pair, delimiter, key) => {
        const decodedKey = new URLSearchParams(key + '=').keys().next().value;
        return SENSITIVE_KEY_RE.test(decodedKey) ? delimiter + key + '=' + encodeURIComponent(MASKED_VALUE) : pair;
      });
  }

  function shouldIgnoreRequest(req, options) {
    const opts = Object.assign({ ignoreStatic: true, ignoreAnalytics: true }, options || {});
    if (!req || !req.url) return true;
    const url = String(req.url);
    if (!url.startsWith('http://') && !url.startsWith('https://')) {
      return true;
    }
    try {
      const parsed = new URL(url);
      if (opts.ignoreStatic && STATIC_EXT_RE.test(parsed.pathname)) return true;
      if (opts.ignoreAnalytics && NOISE_HOST_PATTERNS.some((re) => re.test(parsed.hostname))) return true;
    } catch (_err) {
      const pathOnly = url.split(/[?#]/, 1)[0];
      if (opts.ignoreStatic && STATIC_EXT_RE.test(pathOnly)) return true;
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
      if (maskSensitive && (SENSITIVE_HEADER_RE.test(k) || SENSITIVE_KEY_RE.test(k))) {
        out[k] = MASKED_HEADER_VALUE;
      } else if (maskSensitive && /^(referer|origin|location)$/i.test(k)) {
        out[k] = sanitizeUrl(val, true);
      } else {
        out[k] = val;
      }
    });
    return out;
  }

  function maskJsonValue(value) {
    if (Array.isArray(value)) return value.map(maskJsonValue);
    if (!value || typeof value !== 'object') return value;
    const output = Object.create(null);
    Object.keys(value).forEach((key) => {
      output[key] = SENSITIVE_KEY_RE.test(key) ? MASKED_VALUE : maskJsonValue(value[key]);
    });
    return output;
  }

  function maskJsonText(text) {
    try {
      return JSON.stringify(maskJsonValue(JSON.parse(text)));
    } catch (_err) {
      // Hide partial JSON only when it appears to contain sensitive keys.
      return SENSITIVE_KEY_RE.test(text) ? MASKED_VALUE : String(text);
    }
  }

  function sanitizeBody(rawBody, contentType, maskSensitive) {
    const body = String(rawBody == null ? '' : rawBody);
    if (!maskSensitive || !body) return body;
    if (body === MASKED_VALUE) return body;
    if (/json/i.test(contentType) || /^\s*[\[{]/.test(body)) return maskJsonText(body);
    const hasFilePlaceholder = /\[File:/i.test(body);
    const isSingleLineForm = !/[\r\n]/.test(body) && /^[^\s=&]+=[^&]*(?:&[^\s=&]+=[^&]*)*$/.test(body);
    if (!hasFilePlaceholder && (/application\/x-www-form-urlencoded/i.test(contentType) || isSingleLineForm)) {
      try {
        const params = new URLSearchParams(body);
        const pairs = [];
        for (const [key, value] of params) {
          pairs.push([key, SENSITIVE_KEY_RE.test(key) ? MASKED_VALUE : value]);
        }
        return new URLSearchParams(pairs).toString();
      } catch (_err) {
        return maskJsonText(body);
      }
    }
    return body.replace(
      /((?:^|[?&\s])[^=&#\s]*(?:pass(?:word)?|pwd|token|secret|api[-_]?key|authorization|cookie|session|csrf|credential|signature|private[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|x-amz-security-token)[^=&#\s]*)=([^&#\s]*)/gi,
      `$1=${encodeURIComponent(MASKED_VALUE)}`
    );
  }

  function summarizeJson(text) {
    if (!text || typeof text !== 'string') return { isJson: false, summary: '' };
    const trimmed = text.trim();
    if (!trimmed || trimmed === MASKED_VALUE || trimmed === MASKED_HEADER_VALUE || (trimmed[0] !== '{' && trimmed[0] !== '[')) {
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
      if (/^[\[{]\s*(?:["'{\[]|[0-9-])/.test(trimmed)) {
        return { isJson: true, summary: 'JSON (已截断预览)' };
      }
    }
    return { isJson: false, summary: '' };
  }

  function normalizeCapturedRequest(raw, settings) {
    const maskSensitive = !settings || settings.maskPasswords !== false;
    const rawHeaders = raw && raw.requestHeaders && typeof raw.requestHeaders === 'object' ? raw.requestHeaders : {};
    const contentTypeKey = Object.keys(rawHeaders).find((key) => key.toLowerCase() === 'content-type');
    const contentType = String((raw && raw.requestContentType) || (contentTypeKey ? rawHeaders[contentTypeKey] : '') || '');
    const url = sanitizeUrl((raw && raw.url) || '', maskSensitive);
    let pathname = url;
    let host = '';
    try {
      const parsed = new URL(url);
      host = parsed.host;
      pathname = parsed.pathname + (parsed.search || '');
    } catch (_err) {
      // ignore
    }

    const rawResponsePreview = String((raw && raw.responseBodyPreview) || '');
    const responseContentType = String((raw && raw.responseContentType) || '');
    const responseBodyPreview = sanitizeBody(
      rawResponsePreview,
      responseContentType,
      maskSensitive
    );
    const rawBody = String(raw?.requestBody ?? '');
    const requestBody = sanitizeBody(rawBody, contentType, maskSensitive);
    const bodyTruncated = Boolean(raw?.bodyTruncated || (rawBody.length >= 4000 && rawBody.endsWith('…')));
    const jsonMeta = summarizeJson(responseBodyPreview);
    const rawJsonMeta = !jsonMeta.isJson && responseBodyPreview === MASKED_VALUE ? summarizeJson(rawResponsePreview) : null;
    const isJson = jsonMeta.isJson || Boolean(rawJsonMeta && rawJsonMeta.isJson) || /json/i.test(responseContentType);
    const jsonSummary = jsonMeta.summary || (rawJsonMeta && rawJsonMeta.isJson ? 'JSON (已截断且已脱敏)' : (isJson ? 'JSON' : ''));

    return {
      id: (raw && raw.id) || generateRequestId(),
      kind: (raw && raw.kind) || 'fetch',
      method: normalizeMethod(raw?.method) || 'INVALID',
      url,
      host,
      pathname,
      pageUrl: sanitizeUrl((raw && raw.pageUrl) || '', maskSensitive),
      requestHeaders: sanitizeHeaders(raw && raw.requestHeaders, maskSensitive),
      requestBody,
      bodyKind: String((raw && raw.bodyKind) || (/json/i.test(contentType) ? 'json' : /urlencoded/i.test(contentType) ? 'urlencoded' : /multipart/i.test(contentType) ? 'multipart' : requestBody ? 'text' : 'none')),
      bodyTruncated,
      responseTruncated: Boolean(raw?.responseTruncated || (raw?.responseBodyPreview?.length >= 2500 && raw.responseBodyPreview.endsWith('…'))),
      status: Number(raw && raw.status) || 0,
      responseContentType,
      responseBodyPreview,
      responseSize: Number(raw && raw.responseSize) || responseBodyPreview.length,
      isJson,
      jsonSummary,
      durationMs: Math.max(0, Math.round(Number(raw && raw.durationMs) || 0)),
      timestamp: Number(raw && raw.timestamp) || Date.now()
    };
  }

  function shellSingleQuote(str) {
    return "'" + String(str == null ? '' : str).replace(/'/g, "'\\''") + "'";
  }

  function isUrlEncoded(req) {
    return req.bodyKind === 'urlencoded' || Object.entries(req.requestHeaders || {}).some(
      ([key, value]) => /^content-type$/i.test(key) && /application\/x-www-form-urlencoded/i.test(value)
    );
  }

  function isReplayableRequest(req) {
    if (!req || !/^https?:\/\//i.test(req.url) || !normalizeMethod(req.method) || req.method === 'INVALID') return false;
    try {
      new URL(req.url);
    } catch (_err) {
      return false;
    }
    if (req.bodyTruncated || ['binary', 'multipart', 'formdata', 'stream'].includes(req.bodyKind)) return false;
    const body = String(req.requestBody || '');
    if (body.length >= 4000 && body.endsWith('…')) return false;
    if (/^\[(Blob|Binary|FormData)\b|\[File:|%5BFile%3A/i.test(body)) return false;
    return !Object.entries(req.requestHeaders || {}).some(([name, value]) =>
      /[\r\n\0]/.test(name + value) || (/^content-type$/i.test(name) && /multipart\//i.test(value))
    );
  }

  function hasMaskedValue(value) {
    return /\{\{MASKED(?:_HEADER)?\}\}|%7B%7BMASKED(?:_HEADER)?%7D%7D/i.test(String(value));
  }

  function envName(field) {
    return 'API_' + field.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
  }

  function shellValue(value, field) {
    if (!hasMaskedValue(value)) return shellSingleQuote(value);
    return '"${' + envName(field) + ':?请设置脱敏字段的原始值}"';
  }

  function toCurl(req) {
    if (!isReplayableRequest(req)) return '# 请求方法或请求体不可重放，请检查截断、文件或二进制数据。';
    const method = normalizeMethod(req.method);
    const lines = [`curl -X ${method} ${shellValue(req.url, 'URL')}`];
    for (const [key, value] of Object.entries(req.requestHeaders || {})) {
      lines.push(`  -H ${shellSingleQuote(key + ': ')}${shellValue(value, 'HEADER_' + key)}`);
    }
    if (req.requestBody && !['GET', 'HEAD'].includes(method)) {
      lines.push(`  --data-raw ${shellValue(req.requestBody, 'BODY')}`);
    }
    return lines.join(' \\\n');
  }

  function toPythonLiteral(value, indentLevel = 0, field = '') {
    if (field && typeof value === 'string' && hasMaskedValue(value)) {
      return `os.environ[${JSON.stringify(envName(field))}]`;
    }
    const pad = '    '.repeat(indentLevel);
    const nextPad = '    '.repeat(indentLevel + 1);
    if (value === null || value === undefined) return 'None';
    if (typeof value === 'boolean') return value ? 'True' : 'False';
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'None';
    if (typeof value === 'string') return JSON.stringify(value);
    if (Array.isArray(value)) {
      if (value.length === 0) return '[]';
      const items = value.map((v, index) => `${nextPad}${toPythonLiteral(v, indentLevel + 1, field && `${field}_${index}`)}`);
      return `[\n${items.join(',\n')}\n${pad}]`;
    }
    if (typeof value === 'object') {
      const keys = Object.keys(value);
      if (keys.length === 0) return '{}';
      const pairs = keys.map((k) => `${nextPad}${JSON.stringify(k)}: ${toPythonLiteral(value[k], indentLevel + 1, field && `${field}_${k}`)}`);
      return `{\n${pairs.join(',\n')}\n${pad}}`;
    }
    return JSON.stringify(String(value));
  }

  function toPythonRequests(req) {
    if (!isReplayableRequest(req)) return 'raise RuntimeError("请求方法或请求体不可重放，请检查截断、文件或二进制数据")\n';
    const rawMethod = normalizeMethod(req.method);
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
      `url = ${toPythonLiteral(req.url, 0, 'URL')}`
    ];

    if (hasHeaders) {
      lines.push(`headers = ${toPythonLiteral(headers, 0, 'HEADER')}`);
    } else {
      lines.push('headers = {}');
    }

    if (body && !['get', 'head'].includes(method)) {
      if (isJsonBody) {
        try {
          const parsed = JSON.parse(body);
          lines.push(`payload = ${toPythonLiteral(parsed, 0, 'BODY')}`);
          lines.push(`resp = ${callPrefix}, headers=headers, json=payload, timeout=15)`);
        } catch (_err) {
          lines.push(`data = ${toPythonLiteral(body, 0, 'BODY')}`);
          lines.push(`resp = ${callPrefix}, headers=headers, data=data.encode("utf-8"), timeout=15)`);
        }
      } else {
        lines.push(`data = ${toPythonLiteral(body, 0, 'BODY')}`);
        lines.push(`resp = ${callPrefix}, headers=headers, data=data.encode("utf-8"), timeout=15)`);
      }
    } else {
      lines.push(`resp = ${callPrefix}, headers=headers, timeout=15)`);
    }

    if (lines.some((line) => line.includes('os.environ['))) lines.unshift('import os');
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

  const PAGE_PARAM_KEYS = ['page', 'pageNum', 'pageNo', 'pageIndex', 'page_index', 'page_num', 'page_no', 'currPage', 'currentPage', 'pn', 'p', 'current'];

  function findPageKey(params) {
    if (!params || typeof params !== 'object' || Array.isArray(params)) return null;
    for (const key of PAGE_PARAM_KEYS) {
      const value = params[key];
      if (Number.isSafeInteger(value) && value >= 0) return key;
      if (typeof value === 'string' && /^\d+$/.test(value)) return key;
    }
    return null;
  }

  function findPagePath(value, path = []) {
    if (!value || typeof value !== 'object') return null;
    const pageKey = findPageKey(value);
    if (pageKey) return path.concat(pageKey);
    for (const [key, child] of Object.entries(value)) {
      const nested = findPagePath(child, path.concat(Array.isArray(value) ? Number(key) : key));
      if (nested) return nested;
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
      if (parsed.hash && parsed.hash.includes('?')) {
        const hashIndex = parsed.hash.indexOf('?');
        const hashPath = parsed.hash.slice(0, hashIndex);
        const hashParams = new URLSearchParams(parsed.hash.slice(hashIndex + 1));
        const hashObject = Object.fromEntries(hashParams);
        const hashKey = findPageKey(hashObject) || defaultPageKey(hashObject);
        hashParams.set(hashKey, '{page}');
        parsed.hash = `${hashPath}?${hashParams.toString()}`;
        return parsed.toString().replace(`${hashKey}=%7Bpage%7D`, `${hashKey}={page}`);
      }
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
    sanitizeUrl,
    sanitizeHeaders,
    summarizeJson,
    normalizeCapturedRequest,
    toPythonLiteral,
    toCurl,
    toPythonRequests,
    extractUrlPattern,
    findPageKey,
    findPagePath,
    isReplayableRequest,
    isUrlEncoded,
    hasMaskedValue,
    defaultPageKey,
    suggestUrlPageTemplate,
    normalizeMethod,
    MASKED_VALUE,
    MASKED_HEADER_VALUE
  };
});
