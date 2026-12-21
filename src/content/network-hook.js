(function () {
  'use strict';

  if (window.__CRAWLER_AUTO_RECORD_NET_HOOK__) {
    return;
  }
  window.__CRAWLER_AUTO_RECORD_NET_HOOK__ = true;

  const CONNECT_EVENT = '__crawler_auto_record_connect__';
  const MAX_BODY_LEN = 4000;
  const MAX_RESP_LEN = 2500;
  const EARLY_BUFFER_LIMIT = 25;
  const MAX_HEADER_COUNT = 80;
  const MAX_HEADER_VALUE_LEN = 4096;
  const QUICK_STATIC_RE = /\.(?:js|mjs|css|map|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|otf|mp4|webm|mp3|wav|pdf)$/i;
  let activePort = null;
  let sendRecord;
  let captureEnabled = null;
  let ignoreStaticNetwork = false;
  let generation = 1;
  let probeSeq = 0;
  let pendingProbe = null;
  const earlyRequests = [];

  function attachPort(port) {
    if (activePort && activePort !== port) {
      try {
        activePort.close();
      } catch (_err) {
        // ignore
      }
    }
    activePort = port;
    sendRecord = port.postMessage.bind(port);
    port.onmessage = ({ data }) => {
      if (!data) return;
      if (data.probeAck != null && pendingProbe && data.probeAck === pendingProbe.id) {
        clearTimeout(pendingProbe.timer);
        pendingProbe = null;
        return;
      }
      if (data.disconnect && activePort === port) {
        activePort = null;
        sendRecord = null;
        captureEnabled = false;
        if (pendingProbe) {
          clearTimeout(pendingProbe.timer);
          const nextPort = pendingProbe.candidatePort;
          pendingProbe = null;
          if (nextPort) attachPort(nextPort);
        }
        return;
      }
      if (typeof data.enabled !== 'boolean') return;
      generation = data.revision;
      captureEnabled = data.enabled;
      ignoreStaticNetwork = data.ignoreStaticNetwork;
      for (const record of earlyRequests.splice(0)) emitCaptured(record, 1);
    };
  }

  // The isolated script hands over a private port synchronously at document_start.
  // Reconnection is only accepted if the existing port no longer responds to a live probe.
  window.addEventListener(CONNECT_EVENT, (event) => {
    event.stopImmediatePropagation();
    const port = event.ports?.[0];
    if (!port) return;
    if (!activePort) {
      attachPort(port);
      return;
    }
    if (pendingProbe) {
      clearTimeout(pendingProbe.timer);
      pendingProbe = null;
    }
    const id = ++probeSeq;
    const timer = setTimeout(() => {
      if (!pendingProbe || pendingProbe.id !== id) return;
      const nextPort = pendingProbe.candidatePort;
      pendingProbe = null;
      attachPort(nextPort);
    }, 60);
    pendingProbe = { id, candidatePort: port, timer };
    try {
      activePort.postMessage({ probe: id });
    } catch (_err) {
      clearTimeout(timer);
      pendingProbe = null;
      attachPort(port);
    }
  }, { capture: true });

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
    return {
      value: s.length <= limit ? s : s.slice(0, limit) + '…',
      truncated: s.length > limit
    };
  }

  function serializeRequestBody(body) {
    if (body == null) return { value: '', kind: 'none', truncated: false };
    if (typeof body === 'string') {
      const result = truncate(body, MAX_BODY_LEN);
      return { value: result.value, kind: /^\s*[\[{]/.test(body) ? 'json' : 'text', truncated: result.truncated };
    }
    if (body instanceof URLSearchParams) {
      const result = truncate(body.toString(), MAX_BODY_LEN);
      return { value: result.value, kind: 'urlencoded', truncated: result.truncated };
    }
    if (typeof FormData !== 'undefined' && body instanceof FormData) {
      const pairs = [];
      let hasFile = false;
      try {
        body.forEach((v, k) => {
          if (typeof v === 'string') pairs.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
          else {
            hasFile = true;
            pairs.push(`${encodeURIComponent(k)}=[File:${v && v.name ? v.name : 'binary'}]`);
          }
        });
      } catch (_err) {
        return { value: '[FormData]', kind: 'multipart', truncated: false };
      }
      const result = truncate(pairs.join('&'), MAX_BODY_LEN);
      return { value: result.value, kind: hasFile ? 'multipart' : 'formdata', truncated: result.truncated };
    }
    if (typeof Blob !== 'undefined' && body instanceof Blob) {
      return { value: `[Blob ${body.type || 'application/octet-stream'} ${body.size} bytes]`, kind: 'binary', truncated: false };
    }
    if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
      return { value: `[Binary ${body.byteLength || 0} bytes]`, kind: 'binary', truncated: false };
    }
    return { value: '[Stream]', kind: 'stream', truncated: false };
  }

  function headersToObject(headers) {
    const obj = {};
    if (!headers) return obj;
    let count = 0;
    try {
      if (typeof Headers !== 'undefined' && headers instanceof Headers) {
        headers.forEach((v, k) => {
          if (count >= MAX_HEADER_COUNT) return;
          obj[String(k).slice(0, 256)] = String(v).slice(0, MAX_HEADER_VALUE_LEN);
          count += 1;
        });
      } else if (Array.isArray(headers)) {
        headers.forEach((pair) => {
          if (count < MAX_HEADER_COUNT && Array.isArray(pair) && pair.length >= 2) {
            obj[String(pair[0]).slice(0, 256)] = String(pair[1]).slice(0, MAX_HEADER_VALUE_LEN);
            count += 1;
          }
        });
      } else if (typeof headers === 'object') {
        Object.keys(headers).forEach((k) => {
          if (count >= MAX_HEADER_COUNT) return;
          obj[String(k).slice(0, 256)] = String(headers[k]).slice(0, MAX_HEADER_VALUE_LEN);
          count += 1;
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

  function isStaticUrl(url) {
    try {
      return QUICK_STATIC_RE.test(new URL(url).pathname);
    } catch (_err) {
      return QUICK_STATIC_RE.test(String(url).split(/[?#]/, 1)[0]);
    }
  }

  function isSkippableUrl(url) {
    if (!url || (!url.startsWith('http://') && !url.startsWith('https://'))) return true;
    if (!ignoreStaticNetwork) return false;
    return isStaticUrl(url);
  }

  function emitCaptured(record, startedGeneration) {
    if (captureEnabled === null) {
      if (earlyRequests.length < EARLY_BUFFER_LIMIT) {
        earlyRequests.push(record);
      } else if (!isStaticUrl(record.url)) {
        const staticIdx = earlyRequests.findIndex((entry) => isStaticUrl(entry.url));
        if (staticIdx >= 0) {
          earlyRequests.splice(staticIdx, 1);
          earlyRequests.push(record);
        }
      }
      return;
    }
    if (!captureEnabled || generation !== startedGeneration || isSkippableUrl(record.url)) return;
    try {
      sendRecord({ ...record, revision: generation });
    } catch (_err) {
      // The extension may be reloaded during the request.
    }
  }

  // Read only the preview prefix of streams. A clone's cancel promise may wait for the page.
  async function readPreview(message, limit) {
    const reader = message.body?.getReader();
    if (!reader) return { value: '', truncated: false };
    const decoder = new TextDecoder();
    let text = '';
    try {
      while (text.length <= limit) {
        const { done, value } = await reader.read();
        if (done) {
          text += decoder.decode();
          break;
        }
        text += decoder.decode(value.subarray(0, limit * 4 + 4), { stream: true });
        if (value.length > limit * 4 + 4) break;
      }
      return truncate(text, limit);
    } finally {
      reader.cancel().catch(() => {});
    }
  }

  function captureBody(record, bodyInfo) {
    record.requestBody = bodyInfo.value;
    record.bodyKind = bodyInfo.kind;
    record.bodyTruncated = bodyInfo.truncated;
    if (bodyInfo.kind === 'urlencoded' && !Object.keys(record.requestHeaders).some((k) => k.toLowerCase() === 'content-type')) {
      record.requestHeaders['content-type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
    }
  }

  async function inspectFetch(record, response, bodyPromise, epoch) {
    if (epoch !== generation || captureEnabled === false) return;
    record.durationMs = Date.now() - record.timestamp;
    try {
      record.status = response?.status || 0;
      const contentType = response?.headers.get('content-type') || '';
      record.responseContentType = contentType.slice(0, 256);
      if (!response) {
        record.responseBodyPreview = '[Network Error]';
      } else if (isTextLikeContentType(contentType) && !/event-stream/i.test(contentType)) {
        const preview = await readPreview(response.clone(), MAX_RESP_LEN);
        record.responseBodyPreview = preview.value;
        record.responseTruncated = preview.truncated;
        record.responseSize = Number(response.headers.get('content-length')) || preview.value.length;
      } else {
        record.responseBodyPreview = `[Non-text: ${record.responseContentType}]`;
      }
      if (bodyPromise) captureBody(record, await bodyPromise);
      emitCaptured(record, epoch);
    } catch (_err) {
      // A reader can fail if the page aborts its request.
    }
  }

  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function hookedFetch(input, init) {
      if (captureEnabled === false || !sendRecord) return origFetch.apply(this, arguments);
      const epoch = generation;
      let record;
      let bodyPromise;
      try {
        const request = input instanceof Request ? input : null;
        const url = resolveUrl(request ? request.url : input);
        if (!isSkippableUrl(url)) {
          record = {
            kind: 'fetch', url, pageUrl: window.location.href, timestamp: Date.now(),
            method: String(init?.method || request?.method || 'GET'),
            requestHeaders: headersToObject(init?.headers ?? request?.headers)
          };
          if (init?.body != null || !request?.body) {
            captureBody(record, serializeRequestBody(init?.body));
          } else {
            const type = request.headers.get('content-type') || '';
            captureBody(record, { value: '[Binary]', kind: /multipart/i.test(type) ? 'multipart' : 'binary', truncated: false });
            if (type && isTextLikeContentType(type) && !request.bodyUsed) {
              bodyPromise = readPreview(request.clone(), MAX_BODY_LEN)
                .then((preview) => ({ ...preview, kind: /urlencoded/i.test(type) ? 'urlencoded' : /json/i.test(type) ? 'json' : 'text' }))
                .catch(() => ({ value: '', kind: 'stream', truncated: true }));
            }
          }
        }
      } catch (_err) {
        record = null;
      }
      const result = origFetch.apply(this, arguments);
      if (record) {
        result.then(
          (response) => inspectFetch(record, response, bodyPromise, epoch),
          () => inspectFetch(record, null, bodyPromise, epoch)
        );
      }
      return result;
    };
  }

  const xhrRequests = new WeakMap();
  const proto = XMLHttpRequest.prototype;
  const origOpen = proto.open;
  const origSetHeader = proto.setRequestHeader;
  const origSend = proto.send;

  proto.open = function hookedOpen(method, url) {
    const result = origOpen.apply(this, arguments);
    xhrRequests.delete(this);
    if (captureEnabled !== false && sendRecord) {
      const absoluteUrl = resolveUrl(url);
      if (!isSkippableUrl(absoluteUrl)) {
        xhrRequests.set(this, {
          kind: 'xhr', method: String(method), url: absoluteUrl, pageUrl: window.location.href,
          requestHeaders: Object.create(null), epoch: generation
        });
      }
    }
    return result;
  };

  proto.setRequestHeader = function hookedSetHeader(name, value) {
    const result = origSetHeader.apply(this, arguments);
    const record = xhrRequests.get(this);
    if (record && captureEnabled !== false && Object.keys(record.requestHeaders).length < MAX_HEADER_COUNT) {
      record.requestHeaders[String(name).slice(0, 256)] = String(value).slice(0, MAX_HEADER_VALUE_LEN);
    }
    return result;
  };

  proto.send = function hookedSend(body) {
    const record = xhrRequests.get(this);
    if (record && captureEnabled !== false && record.epoch === generation) {
      record.timestamp = Date.now();
      captureBody(record, serializeRequestBody(body));
      this.addEventListener('loadend', () => {
        if (record !== xhrRequests.get(this) || record.epoch !== generation || captureEnabled === false) return;
        xhrRequests.delete(this);
        try {
          const contentType = (this.getResponseHeader('content-type') || '').slice(0, 256);
          let text = '';
          if ((!this.responseType || this.responseType === 'text') && isTextLikeContentType(contentType)) {
            text = this.responseText || '';
          } else if (this.responseType === 'json' && this.response != null) {
            text = JSON.stringify(this.response);
          }
          const preview = truncate(text, MAX_RESP_LEN);
          emitCaptured({
            ...record, status: this.status, responseContentType: contentType,
            responseBodyPreview: preview.value, responseTruncated: preview.truncated,
            responseSize: text.length, durationMs: Date.now() - record.timestamp
          }, record.epoch);
        } catch (_err) {
          // A failed request can have an inaccessible response.
        }
      }, { once: true });
    }
    return origSend.apply(this, arguments);
  };
})();
