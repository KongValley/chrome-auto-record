(function () {
  'use strict';

  if (window.__CRAWLER_AUTO_RECORD_NET_HOOK__) {
    return;
  }
  window.__CRAWLER_AUTO_RECORD_NET_HOOK__ = true;

  const BRIDGE_SOURCE = '__CRAWLER_AUTO_RECORD_BRIDGE__';
  const MAX_BODY_LEN = 4000;
  const MAX_RESP_LEN = 2500;
  const STARTUP_BUFFER_LIMIT = 25;
  const QUICK_STATIC_RE = /\.(?:js|mjs|css|map|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|otf|mp4|webm|mp3|wav|pdf)(?:[?#]|$)/i;

  let captureEnabled = false;
  // Keep early requests until the recording preferences arrive at document_idle.
  let ignoreStaticNetwork = false;
  let initialized = false;
  let startupBuffer = [];

  function resolveUrl(rawUrl) {
    try {
      return new URL(String(rawUrl || ''), window.location.href).href;
    } catch (_err) {
      return String(rawUrl || '');
    }
  }

  function truncate(str, limit) {
    if (str == null) return '';
    const s = String(str);
    return s.length <= limit ? s : s.slice(0, limit) + '…';
  }

  function serializeRequestBody(body) {
    if (body == null) return '';
    if (typeof body === 'string') return truncate(body, MAX_BODY_LEN);
    if (body instanceof URLSearchParams) return truncate(body.toString(), MAX_BODY_LEN);
    if (typeof FormData !== 'undefined' && body instanceof FormData) {
      const pairs = [];
      try {
        body.forEach((v, k) => {
          pairs.push(`${k}=${typeof v === 'string' ? v : `[File:${v && v.name ? v.name : 'binary'}]`}`);
        });
      } catch (_err) {
        return '[FormData]';
      }
      return truncate(pairs.join('&'), MAX_BODY_LEN);
    }
    if (typeof Blob !== 'undefined' && body instanceof Blob) {
      return `[Blob ${body.type || 'application/octet-stream'} ${body.size} bytes]`;
    }
    if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
      return `[Binary ${body.byteLength || 0} bytes]`;
    }
    try {
      return truncate(JSON.stringify(body), MAX_BODY_LEN);
    } catch (_err) {
      return String(body);
    }
  }

  function headersToObject(headers) {
    const obj = {};
    if (!headers) return obj;
    try {
      if (typeof Headers !== 'undefined' && headers instanceof Headers) {
        headers.forEach((v, k) => {
          obj[k] = v;
        });
      } else if (Array.isArray(headers)) {
        headers.forEach((pair) => {
          if (Array.isArray(pair) && pair.length >= 2) {
            obj[String(pair[0])] = String(pair[1]);
          }
        });
      } else if (typeof headers === 'object') {
        Object.keys(headers).forEach((k) => {
          obj[k] = String(headers[k]);
        });
      }
    } catch (_err) {
      // ignore
    }
    return obj;
  }

  function isTextLikeContentType(ct) {
    if (!ct) return true;
    return /json|text|xml|javascript|form-urlencoded|graphql/i.test(ct);
  }

  function isSkippableUrl(url) {
    if (!url || (!url.startsWith('http://') && !url.startsWith('https://'))) return true;
    return ignoreStaticNetwork && QUICK_STATIC_RE.test(url);
  }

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

  function emitCaptured(record) {
    if (!initialized) {
      if (startupBuffer.length < STARTUP_BUFFER_LIMIT) {
        startupBuffer.push(record);
      } else if (!QUICK_STATIC_RE.test(record.url)) {
        // A burst of static requests must not crowd out early API responses.
        const index = startupBuffer.findIndex((entry) => QUICK_STATIC_RE.test(entry.url));
        if (index >= 0) {
          startupBuffer.splice(index, 1);
          startupBuffer.push(record);
        }
      }
      return;
    }
    if (!captureEnabled) return;
    try {
      window.postMessage(
        {
          source: BRIDGE_SOURCE,
          type: 'NET_CAPTURED',
          payload: record
        },
        getTargetOrigin()
      );
    } catch (_err) {
      // ignore
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.source !== BRIDGE_SOURCE) return;
    if (msg.type === 'SET_NET_CAPTURE') {
      captureEnabled = Boolean(msg.enabled);
      ignoreStaticNetwork = msg.ignoreStaticNetwork !== false;
      if (!initialized) {
        initialized = true;
        if (captureEnabled && startupBuffer.length > 0) {
          const pending = startupBuffer;
          startupBuffer = [];
          pending.forEach((rec) => {
            if (!isSkippableUrl(rec.url)) emitCaptured(rec);
          });
        } else {
          startupBuffer = [];
        }
      }
    }
  });

  // 1. Hook window.fetch
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function hookedFetch(input, init) {
      const shouldInspect = !initialized || captureEnabled;
      if (!shouldInspect) {
        return origFetch.apply(this, arguments);
      }

      const startedAt = Date.now();
      let url = '';
      let method = 'GET';
      let reqHeaders = {};
      let reqBody = '';
      let reqBodyPromise = null;

      try {
        if (typeof Request !== 'undefined' && input instanceof Request) {
          url = resolveUrl(input.url);
          method = (init && init.method) || input.method || 'GET';
          reqHeaders = Object.assign(headersToObject(input.headers), headersToObject(init && init.headers));
          if (init && init.body !== undefined) {
            reqBody = serializeRequestBody(init.body);
          } else if (!['GET', 'HEAD'].includes(String(method).toUpperCase()) && !input.bodyUsed) {
            const reqCt = (input.headers && input.headers.get && input.headers.get('content-type')) || '';
            if (isTextLikeContentType(reqCt)) {
              try {
                reqBodyPromise = input
                  .clone()
                  .text()
                  .then((t) => truncate(t, MAX_BODY_LEN))
                  .catch(() => '');
              } catch (_cloneErr) {
                reqBodyPromise = null;
              }
            }
          }
        } else {
          url = resolveUrl(input);
          method = (init && init.method) || 'GET';
          reqHeaders = headersToObject(init && init.headers);
          if (init && init.body !== undefined) {
            reqBody = serializeRequestBody(init.body);
          }
        }
      } catch (_err) {
        // ignore extraction errors
      }

      if (isSkippableUrl(url)) {
        return origFetch.apply(this, arguments);
      }

      const emitWithBody = (record) => {
        if (reqBodyPromise) {
          reqBodyPromise.then((resolvedBody) => {
            record.requestBody = resolvedBody || record.requestBody;
            emitCaptured(record);
          });
        } else {
          emitCaptured(record);
        }
      };

      return origFetch.apply(this, arguments).then(
        (response) => {
          try {
            const contentType = (response.headers && response.headers.get('content-type')) || '';
            const status = response.status || 0;
            const durationMs = Date.now() - startedAt;

            if (isTextLikeContentType(contentType)) {
              const cloned = response.clone();
              cloned
                .text()
                .then((text) => {
                  emitWithBody({
                    kind: 'fetch',
                    method: String(method).toUpperCase(),
                    url,
                    pageUrl: window.location.href,
                    requestHeaders: reqHeaders,
                    requestBody: reqBody,
                    status,
                    responseContentType: contentType,
                    responseBodyPreview: truncate(text, MAX_RESP_LEN),
                    responseSize: text ? text.length : 0,
                    durationMs,
                    timestamp: startedAt
                  });
                })
                .catch(() => {
                  emitWithBody({
                    kind: 'fetch',
                    method: String(method).toUpperCase(),
                    url,
                    pageUrl: window.location.href,
                    requestHeaders: reqHeaders,
                    requestBody: reqBody,
                    status,
                    responseContentType: contentType,
                    responseBodyPreview: '',
                    responseSize: 0,
                    durationMs,
                    timestamp: startedAt
                  });
                });
            } else {
              emitWithBody({
                kind: 'fetch',
                method: String(method).toUpperCase(),
                url,
                pageUrl: window.location.href,
                requestHeaders: reqHeaders,
                requestBody: reqBody,
                status,
                responseContentType: contentType,
                responseBodyPreview: `[Non-text: ${contentType}]`,
                responseSize: 0,
                durationMs,
                timestamp: startedAt
              });
            }
          } catch (_err) {
            // never break page fetch
          }
          return response;
        },
        (err) => {
          emitWithBody({
            kind: 'fetch',
            method: String(method).toUpperCase(),
            url,
            pageUrl: window.location.href,
            requestHeaders: reqHeaders,
            requestBody: reqBody,
            status: 0,
            responseContentType: '',
            responseBodyPreview: `[Network Error: ${err && err.message ? err.message : 'failed'}]`,
            responseSize: 0,
            durationMs: Date.now() - startedAt,
            timestamp: startedAt
          });
          throw err;
        }
      );
    };
  }

  // 2. Hook XMLHttpRequest
  if (typeof XMLHttpRequest !== 'undefined' && XMLHttpRequest.prototype) {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSetHeader = XMLHttpRequest.prototype.setRequestHeader;
    const origSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function hookedOpen(method, url) {
      this.__arMeta = {
        method: String(method || 'GET').toUpperCase(),
        url: resolveUrl(url),
        headers: {},
        body: '',
        startedAt: 0
      };
      return origOpen.apply(this, arguments);
    };

    XMLHttpRequest.prototype.setRequestHeader = function hookedSetHeader(name, value) {
      if (this.__arMeta && name) {
        this.__arMeta.headers[String(name)] = String(value);
      }
      return origSetHeader.apply(this, arguments);
    };

    XMLHttpRequest.prototype.send = function hookedSend(body) {
      const shouldInspect = !initialized || captureEnabled;
      if (shouldInspect && this.__arMeta && !isSkippableUrl(this.__arMeta.url)) {
        const meta = this.__arMeta;
        meta.startedAt = Date.now();
        meta.body = serializeRequestBody(body);

        this.addEventListener(
          'loadend',
          () => {
            try {
              const contentType = this.getResponseHeader('content-type') || '';
              let preview = '';
              let size = 0;
              if ((!this.responseType || this.responseType === 'text') && isTextLikeContentType(contentType)) {
                const rawText = typeof this.responseText === 'string' ? this.responseText : '';
                size = rawText.length;
                preview = truncate(rawText, MAX_RESP_LEN);
              } else if (this.responseType === 'json' && this.response != null) {
                const str = JSON.stringify(this.response);
                size = str.length;
                preview = truncate(str, MAX_RESP_LEN);
              } else if (contentType) {
                preview = `[${this.responseType || 'binary'}: ${contentType}]`;
              }

              emitCaptured({
                kind: 'xhr',
                method: meta.method,
                url: meta.url,
                pageUrl: window.location.href,
                requestHeaders: meta.headers,
                requestBody: meta.body,
                status: this.status || 0,
                responseContentType: contentType,
                responseBodyPreview: preview,
                responseSize: size,
                durationMs: Date.now() - meta.startedAt,
                timestamp: meta.startedAt
              });
            } catch (_err) {
              // never break page XHR
            }
          },
          { once: true }
        );
      }
      return origSend.apply(this, arguments);
    };
  }
})();
