importScripts('../shared/network-utils.js', '../shared/step-utils.js');

const StepUtils = globalThis.AutoRecordStepUtils;
const NetworkUtils = globalThis.AutoRecordNetworkUtils;
const STORAGE_KEY = 'autoRecordState';
const TARGET_STORAGE_KEY = 'autoRecordTarget';
const MAX_NETWORK_REQUESTS = 180;
const CONTENT_ACTIONS = new Set([
  'RECORD_STEP', 'RECORD_NETWORK', 'PICK_TARGET_SELECTED', 'TOGGLE_PICK_MODE',
  'SET_PICK_MODE', 'PAUSE_RECORDING', 'RESUME_RECORDING', 'STOP_RECORDING'
]);

let state = {
  status: 'idle', // 'idle' | 'recording' | 'paused'
  pickMode: false,
  pickTarget: 'extract', // 'extract' | 'next_button' | 'list_item'
  activeTabId: null,
  pendingNewTabId: null,
  recordingId: null,
  activeTabUrl: '',
  activeTabTitle: '',
  startUrl: '',
  steps: [],
  networkRequests: [],
  pagination: Object.assign({}, StepUtils.DEFAULT_PAGINATION),
  settings: Object.assign({}, StepUtils.DEFAULT_SETTINGS)
};

let loadPromise = null;
let saveQueue = Promise.resolve();
let networkFlushTimer = null;

function formatErrorMessage(err) {
  if (!err) return '未知错误';
  if (typeof err === 'string') return err;
  if (typeof err.message === 'string' && err.message) return err.message;
  return String(err);
}

function reportBackgroundError(scope, err) {
  try {
    console.error(`[Crawler Auto Record] ${scope}:`, err);
  } catch (_err) {
    // ignore console failures
  }
}

function guardAsyncListener(scope, handler) {
  return (...args) => {
    let result;
    try {
      result = handler(...args);
    } catch (err) {
      reportBackgroundError(scope, err);
      return;
    }
    if (result && typeof result.catch === 'function') {
      result.catch((err) => reportBackgroundError(scope, err));
    }
  };
}

function isInjectableUrl(url) {
  return Boolean(url && (url.startsWith('http://') || url.startsWith('https://') || url.startsWith('file://')));
}

function getTabUrl(tab) {
  if (!tab) return '';
  return tab.url || tab.pendingUrl || '';
}

function makeUniqueFieldName(rawName, usedNames) {
  const base = String(rawName == null ? '' : rawName).trim() || 'field';
  if (!usedNames.has(base)) return base;
  let suffix = 2;
  while (usedNames.has(`${base}_${suffix}`)) suffix += 1;
  return `${base}_${suffix}`;
}

function isMaskingEnabled() {
  return Boolean(state.settings && state.settings.maskPasswords !== false);
}

function sanitizeUrlIfMasking(rawUrl) {
  if (rawUrl == null || rawUrl === '' || !isMaskingEnabled()) return rawUrl;
  return NetworkUtils.sanitizeUrl(rawUrl, true);
}

function sanitizePagination(pagination) {
  if (!isMaskingEnabled()) return pagination;
  const safe = { ...pagination };
  safe.urlTemplate = NetworkUtils.sanitizeUrl(safe.urlTemplate);
  safe.listenApiPattern = NetworkUtils.sanitizeUrl(safe.listenApiPattern);
  for (const key of ['itemSelector', 'nextButtonSelector']) {
    const selector = safe[key];
    if (!selector) continue;
    safe[key] = { ...selector, frameUrl: NetworkUtils.sanitizeUrl(selector.frameUrl) };
    if (NetworkUtils.sanitizeUrl(selector.value) !== selector.value) safe[key] = null;
  }
  return safe;
}

function sanitizeStoredSensitiveState() {
  if (!isMaskingEnabled()) return false;
  const sanitized = {
    startUrl: NetworkUtils.sanitizeUrl(state.startUrl),
    activeTabUrl: NetworkUtils.sanitizeUrl(state.activeTabUrl),
    activeTabTitle: NetworkUtils.sanitizeUrl(state.activeTabTitle),
    steps: state.steps.map((step) => StepUtils.sanitizeStep(step, state.settings)),
    networkRequests: state.networkRequests.map((req) => NetworkUtils.normalizeCapturedRequest(req, state.settings)),
    pagination: sanitizePagination(state.pagination)
  };
  const changed = Object.keys(sanitized).some((key) => JSON.stringify(sanitized[key]) !== JSON.stringify(state[key]));
  Object.assign(state, sanitized);
  return changed;
}

function getPublicState() {
  const extractCount = state.steps.filter((s) => s.type === 'extract').length;
  return {
    status: state.status,
    pickMode: state.pickMode,
    pickTarget: state.pickTarget,
    activeTabId: state.activeTabId,
    activeTabUrl: state.activeTabUrl,
    activeTabTitle: state.activeTabTitle,
    startUrl: state.startUrl,
    stepCount: state.steps.length,
    extractCount,
    networkCount: state.networkRequests.length,
    steps: state.steps,
    networkRequests: state.networkRequests,
    pagination: state.pagination,
    settings: state.settings
  };
}

function isRecordingTarget(tabId) {
  return tabId != null && tabId === state.activeTabId;
}

function clearTabTarget() {
  state.activeTabId = null;
  state.pendingNewTabId = null;
  state.activeTabUrl = '';
  state.activeTabTitle = '';
  state.pickMode = false;
  state.pickTarget = 'extract';
  if (state.status === 'recording') state.status = 'paused';
}

function getContentStateForTab(tabId) {
  const isTargetTab = isRecordingTarget(tabId);
  const extractSteps = state.steps.filter((s) => s.type === 'extract');
  const extractCount = extractSteps.length;
  const extractFieldNames = extractSteps
    .map((s) => (typeof s.fieldName === 'string' ? s.fieldName.trim() : ''))
    .filter(Boolean);
  return {
    status: isTargetTab ? state.status : 'idle',
    recordingId: isTargetTab ? state.recordingId : null,
    pickMode: isTargetTab ? state.pickMode : false,
    pickTarget: state.pickTarget,
    stepCount: state.steps.length,
    extractCount,
    extractFieldNames,
    networkCount: state.networkRequests.length,
    settings: state.settings
  };
}

async function findTabById(tabId) {
  if (tabId == null || !chrome.tabs) return null;
  if (typeof chrome.tabs.get === 'function') {
    try {
      return await chrome.tabs.get(tabId);
    } catch (_err) {
      return null;
    }
  }
  if (typeof chrome.tabs.query === 'function') {
    try {
      const tabs = await chrome.tabs.query({});
      return (tabs || []).find((tab) => tab && tab.id === tabId) || null;
    } catch (_err) {
      return null;
    }
  }
  return null;
}

async function validateRestoredTarget() {
  let changed = false;

  if (state.activeTabId != null) {
    const tab = await findTabById(state.activeTabId);
    const resolvedUrl = (tab && getTabUrl(tab)) || state.activeTabUrl || '';
    if (!tab || !isInjectableUrl(resolvedUrl)) {
      clearTabTarget();
      changed = true;
    } else {
      const nextActiveTabUrl = sanitizeUrlIfMasking(getTabUrl(tab) || state.activeTabUrl);
      if (nextActiveTabUrl !== state.activeTabUrl) {
        state.activeTabUrl = nextActiveTabUrl;
        changed = true;
      }
      state.activeTabTitle = sanitizeUrlIfMasking(tab.title) || state.activeTabTitle;
    }
  } else if (state.status === 'recording' || state.pickMode) {
    clearTabTarget();
    changed = true;
  }

  if (state.pendingNewTabId != null) {
    const pendingTab = await findTabById(state.pendingNewTabId);
    if (!pendingTab) {
      state.pendingNewTabId = null;
      changed = true;
    }
  }

  return changed;
}

async function persistState() {
  const { activeTabId, pendingNewTabId, ...snapshot } = state;
  const target = { activeTabId, pendingNewTabId, recordingId: snapshot.recordingId };
  try {
    await chrome.storage.local.set({ [STORAGE_KEY]: snapshot });
  } catch (error) {
    if (!/quota/i.test(error.message) || snapshot.networkRequests.length <= 50) throw error;
    const requests = snapshot.networkRequests;
    const discarded = requests.length - 50;
    snapshot.networkRequests = requests.slice(discarded);
    await chrome.storage.local.set({ [STORAGE_KEY]: snapshot });
    if (state.networkRequests === requests) state.networkRequests = requests.slice(discarded);
  }
  await chrome.storage.session.set({ [TARGET_STORAGE_KEY]: target });
}

async function loadState() {
  const [res, session] = await Promise.all([
    chrome.storage.local.get(STORAGE_KEY),
    chrome.storage.session.get(TARGET_STORAGE_KEY)
  ]);
  if (res && res[STORAGE_KEY]) {
    const saved = res[STORAGE_KEY];
    const target = session[TARGET_STORAGE_KEY];
    const sessionTarget = target?.recordingId === saved.recordingId ? target : null;
    state = Object.assign({}, state, saved, {
      activeTabId: sessionTarget ? sessionTarget.activeTabId : null,
      pendingNewTabId: sessionTarget ? sessionTarget.pendingNewTabId : null,
      settings: Object.assign({}, StepUtils.DEFAULT_SETTINGS, saved.settings || {}),
      pagination: Object.assign({}, StepUtils.DEFAULT_PAGINATION, saved.pagination || {}),
      steps: Array.isArray(saved.steps) ? saved.steps : [],
      networkRequests: Array.isArray(saved.networkRequests) ? saved.networkRequests : []
    });
    let changed = sanitizeStoredSensitiveState();
    if (await validateRestoredTarget()) changed = true;
    if (changed) await saveState();
  }
  updateBadge();
}

function ensureLoaded() {
  if (!loadPromise) {
    loadPromise = loadState().catch((err) => {
      loadPromise = null;
      throw err;
    });
  }
  return loadPromise;
}

function saveState() {
  if (networkFlushTimer) {
    clearTimeout(networkFlushTimer);
    networkFlushTimer = null;
  }
  const pendingSave = saveQueue.then(persistState);
  saveQueue = pendingSave.catch(() => {});
  return pendingSave;
}

function scheduleNetworkPersistAndBroadcast() {
  if (networkFlushTimer) return;
  networkFlushTimer = setTimeout(() => {
    networkFlushTimer = null;
    saveState().catch((err) => {
      reportBackgroundError('scheduleNetworkPersistAndBroadcast', err);
      chrome.runtime.sendMessage({ type: 'PANEL_SAVE_ERROR', error: formatErrorMessage(err) }).catch(() => {});
    });
    chrome.runtime.sendMessage({ type: 'PANEL_STATE_UPDATE', state: getPublicState() }).catch(() => {});
    if (state.activeTabId) {
      chrome.tabs
        .sendMessage(state.activeTabId, { type: 'STATE_UPDATE', state: getContentStateForTab(state.activeTabId) })
        .catch(() => {});
    }
  }, 120);
}

function updateBadge() {
  try {
    if (state.status === 'recording') {
      chrome.action.setBadgeText({ text: state.steps.length > 0 ? String(state.steps.length) : 'REC' });
      chrome.action.setBadgeBackgroundColor({ color: '#ef4444' });
    } else if (state.status === 'paused') {
      chrome.action.setBadgeText({ text: 'PAU' });
      chrome.action.setBadgeBackgroundColor({ color: '#f59e0b' });
    } else {
      chrome.action.setBadgeText({ text: '' });
    }
  } catch (_err) {
    // ignore
  }
}

async function ensureContentScriptsInjected(tabId) {
  if (tabId == null) {
    return { ok: false, tab: null, error: '目标标签页不存在' };
  }
  const tab = await findTabById(tabId);
  if (!tab) {
    return { ok: false, tab: null, error: '目标标签页不存在' };
  }
  if (!isInjectableUrl(getTabUrl(tab))) {
    return { ok: false, tab, error: '当前页面不支持录制' };
  }
  if (!chrome.scripting || typeof chrome.scripting.executeScript !== 'function') {
    return { ok: false, tab, error: '无法在当前页面注入录制脚本' };
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      world: 'MAIN',
      files: ['src/content/network-hook.js']
    });
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['src/shared/selector.js', 'src/content/recorder.js']
    });
    return { ok: true, tab };
  } catch (_err) {
    return { ok: false, tab, error: '当前页面不支持录制，无法注入脚本' };
  }
}

async function broadcastState() {
  updateBadge();
  const panelPayload = { type: 'PANEL_STATE_UPDATE', state: getPublicState() };

  chrome.runtime.sendMessage(panelPayload).catch(() => {});

  try {
    const tabs = await chrome.tabs.query({});
    for (let i = 0; i < tabs.length; i += 1) {
      const tab = tabs[i];
      if (tab && tab.id && isInjectableUrl(tab.url)) {
        chrome.tabs
          .sendMessage(tab.id, { type: 'STATE_UPDATE', state: getContentStateForTab(tab.id) })
          .catch(() => {});
      }
    }
  } catch (_err) {
    // ignore
  }
}

async function getCurrentActiveTab() {
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tabs && tabs.length > 0 ? tabs[0] : null;
}

async function flushTabPendingInput(tabId) {
  if (tabId == null) return { ok: true };
  let frames;
  try {
    frames = await chrome.webNavigation.getAllFrames({ tabId });
  } catch (_err) {
    // The tab may have disappeared since the last input.
    return { ok: true };
  }
  let firstError = '';
  await Promise.all((frames || []).map(async ({ frameId }) => {
    const result = await chrome.tabs.sendMessage(tabId, { type: 'FLUSH_PENDING' }, { frameId })
      .catch(() => null);
    // Chrome also lists frames where content scripts are unavailable.
    if (result?.ok === false && !firstError) {
      firstError = result.error || '未能保存最后的输入步骤';
      reportBackgroundError('flushTabPendingInput', firstError);
    }
  }));
  return firstError ? { ok: false, error: firstError } : { ok: true };
}

async function switchToNewTab(tab, resolvedUrl) {
  if (state.status !== 'recording' || !tab || tab.id == null) return false;
  const url = resolvedUrl || getTabUrl(tab);
  if (!isInjectableUrl(url)) return false;
  const safeUrl = sanitizeUrlIfMasking(url);

  const alreadyActive = state.activeTabId === tab.id && state.pendingNewTabId == null;
  state.pendingNewTabId = null;
  state.activeTabId = tab.id;
  state.activeTabUrl = safeUrl;
  state.activeTabTitle = sanitizeUrlIfMasking(tab.title) || '';
  if (!alreadyActive) {
    state.steps = StepUtils.appendStep(
      state.steps,
      {
        type: 'new_tab',
        url: safeUrl,
        pageTitle: state.activeTabTitle,
        timestamp: Date.now()
      },
      state.settings
    );
  }
  await saveState();
  await broadcastState();
  return true;
}

chrome.runtime.onInstalled.addListener(() => {
  if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  }
});

chrome.runtime.onStartup.addListener(() => {
  if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  }
  ensureLoaded().catch((err) => reportBackgroundError('runtime.onStartup', err));
});

chrome.tabs.onCreated.addListener(guardAsyncListener('tabs.onCreated', async (tab) => {
  await ensureLoaded();
  if (state.status !== 'recording' || !tab || tab.id == null) return;
  if (tab.openerTabId == null || tab.openerTabId !== state.activeTabId) return;

  state.pendingNewTabId = tab.id;
  const url = tab.pendingUrl || tab.url || '';
  if (tab.active !== false && isInjectableUrl(url)) {
    await switchToNewTab(tab, url);
    return;
  }
  await saveState();
}));

chrome.tabs.onActivated.addListener(guardAsyncListener('tabs.onActivated', async (activeInfo) => {
  await ensureLoaded();
  if (state.status !== 'recording' || !activeInfo) return;
  if (state.pendingNewTabId == null || activeInfo.tabId !== state.pendingNewTabId) return;

  const tab = await findTabById(activeInfo.tabId);
  if (!tab) {
    if (state.pendingNewTabId === activeInfo.tabId) {
      state.pendingNewTabId = null;
      await saveState();
    }
    return;
  }
  if (state.pendingNewTabId !== activeInfo.tabId) return;
  const url = tab.pendingUrl || tab.url || '';
  if (tab.active !== false && isInjectableUrl(url)) {
    await switchToNewTab(tab, url);
  }
}));

chrome.tabs.onRemoved.addListener(guardAsyncListener('tabs.onRemoved', async (tabId) => {
  await ensureLoaded();
  if (isRecordingTarget(tabId)) {
    clearTabTarget();
    await saveState();
    await broadcastState();
  } else if (state.pendingNewTabId === tabId) {
    state.pendingNewTabId = null;
    await saveState();
  }
}));

chrome.webNavigation.onCommitted.addListener(guardAsyncListener('webNavigation.onCommitted', async (details) => {
  await ensureLoaded();
  if (state.status !== 'recording') return;
  if (details.frameId !== 0) return;
  if (details.tabId !== state.activeTabId) return;
  if (!isInjectableUrl(details.url)) return;

  const explicitTransitions = new Set(['typed', 'auto_bookmark', 'generated', 'keyword', 'keyword_generated']);
  const safeUrl = sanitizeUrlIfMasking(details.url);
  state.activeTabUrl = safeUrl;

  if (explicitTransitions.has(details.transitionType)) {
    state.steps = StepUtils.appendStep(
      state.steps,
      {
        type: 'goto',
        url: safeUrl,
        timestamp: Date.now()
      },
      state.settings
    );
    await saveState();
    await broadcastState();
  }
}));

chrome.tabs.onUpdated.addListener(guardAsyncListener('tabs.onUpdated', async (tabId, changeInfo, tab) => {
  await ensureLoaded();
  if (state.status === 'recording' && state.pendingNewTabId && tabId === state.pendingNewTabId) {
    const pendingTab = tab || { id: tabId };
    const resolvedUrl = changeInfo.url || getTabUrl(pendingTab);
    if (pendingTab.active !== false && isInjectableUrl(resolvedUrl)) {
      await switchToNewTab(Object.assign({}, pendingTab, { id: tabId }), resolvedUrl);
      return;
    }
  }

  if (state.status === 'recording' && tabId === state.activeTabId) {
    if (changeInfo.url && !isInjectableUrl(changeInfo.url)) {
      clearTabTarget();
      await saveState();
      await broadcastState();
      return;
    }
    if (changeInfo.url && isInjectableUrl(changeInfo.url)) {
      state.activeTabUrl = sanitizeUrlIfMasking(changeInfo.url);
    }
    if (changeInfo.title) {
      state.activeTabTitle = sanitizeUrlIfMasking(changeInfo.title);
    }
    if (changeInfo.status === 'complete' && isInjectableUrl(getTabUrl(tab))) {
      chrome.tabs
        .sendMessage(tabId, { type: 'STATE_UPDATE', state: getContentStateForTab(tabId) })
        .catch(() => {});
      await saveState();
      chrome.runtime.sendMessage({ type: 'PANEL_STATE_UPDATE', state: getPublicState() }).catch(() => {});
    }
  }
}));

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return false;

  (async () => {
    await ensureLoaded();

    const fromPanel = sender.url === chrome.runtime.getURL('src/sidepanel/sidepanel.html');
    if (!fromPanel && message.type === 'GET_STATE') {
      sendResponse({ ok: true, state: getContentStateForTab(sender.tab?.id) });
      return;
    }
    if (!fromPanel && (!CONTENT_ACTIONS.has(message.type) || !isRecordingTarget(sender.tab?.id))) {
      sendResponse({ ok: false, ignored: true });
      return;
    }

    switch (message.type) {
      case 'GET_STATE': {
        if (!state.activeTabUrl) {
          const tab = await getCurrentActiveTab();
          if (tab) {
            state.activeTabUrl = sanitizeUrlIfMasking(tab.url || '');
            state.activeTabTitle = sanitizeUrlIfMasking(tab.title) || '';
          }
        }
        sendResponse({ ok: true, state: getPublicState() });
        break;
      }

      case 'START_RECORDING': {
        const tab = await getCurrentActiveTab();
        if (!tab) {
          sendResponse({ ok: false, error: '没有可录制的标签页' });
          break;
        }
        const injection = await ensureContentScriptsInjected(tab.id);
        if (!injection.ok) {
          sendResponse({ ok: false, error: injection.error });
          break;
        }

        const readyTab = injection.tab || tab;
        const tabUrl = getTabUrl(readyTab);
        const safeTabUrl = sanitizeUrlIfMasking(tabUrl);
        state.steps = [];
        state.networkRequests = [];
        state.startUrl = isInjectableUrl(tabUrl) ? safeTabUrl : '';
        state.pagination = Object.assign({}, StepUtils.DEFAULT_PAGINATION, {
          urlTemplate: isInjectableUrl(tabUrl)
            ? sanitizeUrlIfMasking(NetworkUtils.suggestUrlPageTemplate(tabUrl))
            : ''
        });
        state.recordingId = crypto.randomUUID();
        state.status = 'recording';
        state.pendingNewTabId = null;
        state.pickMode = false;
        state.pickTarget = 'extract';

        state.activeTabId = tab.id;
        state.activeTabUrl = safeTabUrl;
        state.activeTabTitle = sanitizeUrlIfMasking(readyTab.title) || '';
        if (isInjectableUrl(tabUrl)) {
          state.steps = StepUtils.appendStep(
            state.steps,
            {
              type: 'goto',
              url: safeTabUrl,
              pageTitle: readyTab.title || '',
              timestamp: Date.now()
            },
            state.settings
          );
        }

        await saveState();
        await broadcastState();
        sendResponse({ ok: true, state: getPublicState() });
        break;
      }

      case 'PAUSE_RECORDING': {
        let flushWarning = '';
        if (state.activeTabId != null) {
          const flushRes = await flushTabPendingInput(state.activeTabId);
          if (!flushRes.ok) flushWarning = flushRes.error;
        }
        state.status = 'paused';
        state.pendingNewTabId = null;
        await saveState();
        await broadcastState();
        sendResponse({ ok: true, state: getPublicState(), warning: flushWarning || undefined });
        break;
      }

      case 'RESUME_RECORDING': {
        const tab = await getCurrentActiveTab();
        if (!tab) {
          sendResponse({ ok: false, error: '没有可录制的标签页' });
          break;
        }
        const injection = await ensureContentScriptsInjected(tab.id);
        if (!injection.ok) {
          sendResponse({ ok: false, error: injection.error });
          break;
        }
        const readyTab = injection.tab || tab;
        state.pendingNewTabId = null;
        state.activeTabId = tab.id;
        state.activeTabUrl = sanitizeUrlIfMasking(getTabUrl(readyTab));
        state.activeTabTitle = sanitizeUrlIfMasking(readyTab.title) || '';
        state.recordingId = crypto.randomUUID();
        state.status = 'recording';
        await saveState();
        await broadcastState();
        sendResponse({ ok: true, state: getPublicState() });
        break;
      }

      case 'STOP_RECORDING': {
        let flushWarning = '';
        if (state.activeTabId != null) {
          const flushRes = await flushTabPendingInput(state.activeTabId);
          if (!flushRes.ok) flushWarning = flushRes.error;
        }
        state.status = 'idle';
        state.pendingNewTabId = null;
        state.pickMode = false;
        state.pickTarget = 'extract';
        await saveState();
        await broadcastState();
        sendResponse({ ok: true, state: getPublicState(), warning: flushWarning || undefined });
        break;
      }

      case 'TOGGLE_PICK_MODE':
      case 'SET_PICK_MODE': {
        const target = message.pickTarget || 'extract';
        const nextPick =
          message.type === 'SET_PICK_MODE'
            ? Boolean(message.enabled)
            : !(state.pickMode && state.pickTarget === target);
        if (nextPick) {
          const tab = await getCurrentActiveTab();
          if (!tab) {
            sendResponse({ ok: false, error: '没有可录制的标签页' });
            break;
          }
          const injection = await ensureContentScriptsInjected(tab.id);
          if (!injection.ok) {
            sendResponse({ ok: false, error: injection.error });
            break;
          }
          const readyTab = injection.tab || tab;
          if (!isRecordingTarget(readyTab.id)) {
            if (state.activeTabId != null) await flushTabPendingInput(state.activeTabId);
            state.pendingNewTabId = null;
          }
          state.activeTabId = readyTab.id;
          state.activeTabUrl = sanitizeUrlIfMasking(getTabUrl(readyTab));
          state.activeTabTitle = sanitizeUrlIfMasking(readyTab.title) || '';
        }
        state.pickMode = nextPick;
        state.pickTarget = nextPick ? target : 'extract';
        await saveState();
        await broadcastState();
        sendResponse({ ok: true, state: getPublicState() });
        break;
      }

      case 'PICK_TARGET_SELECTED': {
        const target = message.pickTarget;
        if (!isRecordingTarget(sender.tab?.id) || !state.pickMode || target !== state.pickTarget) {
          sendResponse({ ok: false, ignored: true });
          break;
        }
        if (target === 'next_button' && message.selector) {
          state.pagination = sanitizePagination({
            ...state.pagination,
            enabled: true,
            mode: 'next_button',
            nextButtonSelector: message.selector
          });
          state.pickMode = false;
          state.pickTarget = 'extract';
          await saveState();
          await broadcastState();
        } else if (target === 'list_item' && message.selector) {
          state.pagination = sanitizePagination({
            ...state.pagination,
            enabled: true,
            itemSelector: message.selector
          });
          state.pickMode = false;
          state.pickTarget = 'extract';
          await saveState();
          await broadcastState();
        }
        sendResponse({ ok: true, state: getPublicState() });
        break;
      }

      case 'RECORD_STEP': {
        const rawStep = message.step;
        if (!rawStep || message.recordingId !== state.recordingId) {
          sendResponse({ ok: false });
          break;
        }
        const allowExtract = rawStep.type === 'extract' && state.pickMode;
        if (!isRecordingTarget(sender.tab?.id) || (state.status !== 'recording' && !allowExtract)) {
          sendResponse({ ok: false, ignored: true });
          break;
        }

        state.activeTabUrl = sanitizeUrlIfMasking(sender.tab.url || state.activeTabUrl);
        state.activeTabTitle = sanitizeUrlIfMasking(sender.tab.title) || state.activeTabTitle;

        let stepToRecord = rawStep;
        if (rawStep.type === 'extract') {
          const usedNames = new Set(
            state.steps
              .filter((s) => s.type === 'extract' && s.fieldName)
              .map((s) => String(s.fieldName).trim())
              .filter(Boolean)
          );
          const baseName = rawStep.fieldName || `field_${usedNames.size + 1}`;
          stepToRecord = Object.assign({}, rawStep, {
            fieldName: makeUniqueFieldName(baseName, usedNames)
          });
        }

        state.steps = StepUtils.appendStep(state.steps, stepToRecord, state.settings);
        await saveState();
        await broadcastState();
        sendResponse({ ok: true, stepCount: state.steps.length });
        break;
      }

      case 'RECORD_NETWORK': {
        const rawReq = message.request;
        if (!rawReq || message.recordingId !== state.recordingId || state.status !== 'recording' || state.settings.captureNetwork === false) {
          sendResponse({ ok: false, ignored: true });
          break;
        }
        if (!isRecordingTarget(sender.tab?.id)) {
          sendResponse({ ok: false, ignored: true, reason: 'inactive_tab' });
          break;
        }
        const ignoreOpts = {
          ignoreStatic: state.settings.ignoreStaticNetwork !== false,
          ignoreAnalytics: state.settings.ignoreStaticNetwork !== false
        };
        if (NetworkUtils.shouldIgnoreRequest(rawReq, ignoreOpts)) {
          sendResponse({ ok: false, filtered: true });
          break;
        }

        const normalized = NetworkUtils.normalizeCapturedRequest(rawReq, state.settings);
        state.networkRequests.push(normalized);
        if (state.networkRequests.length > MAX_NETWORK_REQUESTS) {
          state.networkRequests = state.networkRequests.slice(-MAX_NETWORK_REQUESTS);
        }
        scheduleNetworkPersistAndBroadcast();
        sendResponse({ ok: true, networkCount: state.networkRequests.length });
        break;
      }

      case 'DELETE_NETWORK_REQUEST': {
        state.networkRequests = state.networkRequests.filter((r) => r.id !== message.requestId);
        await saveState();
        await broadcastState();
        sendResponse({ ok: true, state: getPublicState() });
        break;
      }

      case 'CLEAR_NETWORK': {
        state.networkRequests = [];
        await saveState();
        await broadcastState();
        sendResponse({ ok: true, state: getPublicState() });
        break;
      }

      case 'UPDATE_PAGINATION': {
        const previousPattern = state.pagination.listenApiPattern;
        const nextPagination = Object.assign({}, StepUtils.DEFAULT_PAGINATION, state.pagination, message.pagination || {});
        if (nextPagination.mode === 'url_param' && !nextPagination.urlTemplate) {
          const base = state.activeTabUrl || state.startUrl || (state.steps[0] && state.steps[0].url) || '';
          if (base) {
            nextPagination.urlTemplate = NetworkUtils.suggestUrlPageTemplate(base);
          }
        }
        state.pagination = sanitizePagination(nextPagination);
        if (state.pagination.listenApiPattern !== previousPattern && !message.pagination?.boundRequestId) {
          state.pagination.boundRequestId = null;
        }
        await saveState();
        await broadcastState();
        sendResponse({ ok: true, state: getPublicState() });
        break;
      }

      case 'ADD_MANUAL_STEP': {
        const rawStep = message.step;
        if (rawStep) {
          state.steps = StepUtils.appendStep(state.steps, rawStep, state.settings);
          await saveState();
          await broadcastState();
        }
        sendResponse({ ok: true, state: getPublicState() });
        break;
      }

      case 'UPDATE_STEP': {
        const { stepId, patch } = message;
        const idx = state.steps.findIndex((s) => s.id === stepId);
        if (idx < 0 || !patch) {
          sendResponse({ ok: false, error: '找不到需要修改的步骤' });
          break;
        }
        const original = state.steps[idx];
        const updated = { ...original, ...patch, id: original.id };
        if (original.masked || original.isSensitive) updated.isSensitive = true;
        if (patch.value !== undefined && !isMaskingEnabled()) updated.masked = false;
        updated.label = '';
        state.steps[idx] = StepUtils.sanitizeStep(updated, state.settings);
        await saveState();
        await broadcastState();
        sendResponse({ ok: true, state: getPublicState() });
        break;
      }

      case 'DELETE_STEP': {
        state.steps = state.steps.filter((s) => s.id !== message.stepId);
        await saveState();
        await broadcastState();
        sendResponse({ ok: true, state: getPublicState() });
        break;
      }

      case 'MOVE_STEP': {
        const { stepId, direction } = message;
        const idx = state.steps.findIndex((s) => s.id === stepId);
        const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
        if (idx >= 0 && targetIdx >= 0 && targetIdx < state.steps.length) {
          const copy = state.steps.slice();
          const item = copy[idx];
          copy[idx] = copy[targetIdx];
          copy[targetIdx] = item;
          state.steps = copy;
          await saveState();
          await broadcastState();
        }
        sendResponse({ ok: true, state: getPublicState() });
        break;
      }

      case 'CLEAR_STEPS': {
        state.steps = [];
        state.startUrl = '';
        await saveState();
        await broadcastState();
        sendResponse({ ok: true, state: getPublicState() });
        break;
      }

      case 'UPDATE_SETTINGS': {
        const wasMasking = state.settings.maskPasswords !== false;
        state.settings = Object.assign({}, state.settings, message.settings || {});
        if (!wasMasking && state.settings.maskPasswords !== false) {
          sanitizeStoredSensitiveState();
        }
        await saveState();
        await broadcastState();
        sendResponse({ ok: true, state: getPublicState() });
        break;
      }

      case 'HIGHLIGHT_STEP': {
        const tab = await getCurrentActiveTab();
        if (tab && tab.id && isInjectableUrl(tab.url) && message.selector) {
          chrome.tabs
            .sendMessage(tab.id, {
              type: 'HIGHLIGHT_SELECTOR',
              selector: message.selector,
              scrollIntoView: Boolean(message.scrollIntoView)
            })
            .catch(() => {});
        }
        sendResponse({ ok: true });
        break;
      }

      case 'CLEAR_HIGHLIGHT': {
        const tab = await getCurrentActiveTab();
        if (tab && tab.id && isInjectableUrl(tab.url)) {
          chrome.tabs.sendMessage(tab.id, { type: 'CLEAR_HIGHLIGHT' }).catch(() => {});
        }
        sendResponse({ ok: true });
        break;
      }

      default:
        sendResponse({ ok: false, error: 'Unknown message type' });
    }
  })().catch((err) => {
    reportBackgroundError(`runtime.onMessage:${message.type}`, err);
    sendResponse({ ok: false, error: formatErrorMessage(err) });
  });

  return true;
});
