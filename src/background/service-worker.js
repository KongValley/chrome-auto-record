importScripts('../shared/step-utils.js', '../shared/network-utils.js');

const StepUtils = globalThis.AutoRecordStepUtils;
const NetworkUtils = globalThis.AutoRecordNetworkUtils;
const STORAGE_KEY = 'autoRecordState';
const MAX_NETWORK_REQUESTS = 180;

let state = {
  status: 'idle', // 'idle' | 'recording' | 'paused'
  pickMode: false,
  pickTarget: 'extract', // 'extract' | 'next_button' | 'list_item'
  activeTabId: null,
  pendingNewTabId: null,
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

function isInjectableUrl(url) {
  return Boolean(url && (url.startsWith('http://') || url.startsWith('https://') || url.startsWith('file://')));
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
  const extractCount = state.steps.filter((s) => s.type === 'extract').length;
  return {
    status: isTargetTab ? state.status : 'idle',
    pickMode: isTargetTab ? state.pickMode : false,
    pickTarget: state.pickTarget,
    stepCount: state.steps.length,
    extractCount,
    networkCount: state.networkRequests.length,
    settings: state.settings
  };
}

function ensureLoaded() {
  if (!loadPromise) {
    loadPromise = chrome.storage.local
      .get([STORAGE_KEY])
      .then((res) => {
        if (res && res[STORAGE_KEY]) {
          const saved = res[STORAGE_KEY];
          state = Object.assign({}, state, saved, {
            settings: Object.assign({}, StepUtils.DEFAULT_SETTINGS, saved.settings || {}),
            pagination: Object.assign({}, StepUtils.DEFAULT_PAGINATION, saved.pagination || {}),
            steps: Array.isArray(saved.steps) ? saved.steps : [],
            networkRequests: Array.isArray(saved.networkRequests) ? saved.networkRequests : []
          });
          if (state.activeTabId == null && (state.status === 'recording' || state.pickMode)) {
            clearTabTarget();
          }
        }
        updateBadge();
      })
      .catch(() => {
        loadPromise = null;
      });
  }
  return loadPromise;
}

function saveState() {
  if (networkFlushTimer) {
    clearTimeout(networkFlushTimer);
    networkFlushTimer = null;
  }
  saveQueue = saveQueue.then(async () => {
    try {
      await chrome.storage.local.set({ [STORAGE_KEY]: state });
    } catch (_err) {
      // If quota exceeded, trim older network response previews and retry
      if (state.networkRequests.length > 50) {
        state.networkRequests = state.networkRequests.slice(-50);
        try {
          await chrome.storage.local.set({ [STORAGE_KEY]: state });
        } catch (_e2) {
          // ignore
        }
      }
    }
  });
  return saveQueue;
}

function scheduleNetworkPersistAndBroadcast() {
  if (networkFlushTimer) return;
  networkFlushTimer = setTimeout(() => {
    networkFlushTimer = null;
    saveState();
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
  if (!tabId) return;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab || !isInjectableUrl(tab.url)) return;
    await chrome.scripting
      .executeScript({
        target: { tabId, allFrames: true },
        world: 'MAIN',
        files: ['src/content/network-hook.js']
      })
      .catch(() => {});
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['src/shared/selector.js', 'src/content/recorder.js']
    });
  } catch (_err) {
    // Restricted pages or inaccessible frames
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
  if (!tabId) return;
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'FLUSH_PENDING' });
    await new Promise((resolve) => setTimeout(resolve, 60));
  } catch (_err) {
    // ignore
  }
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
  ensureLoaded();
});

chrome.tabs.onCreated.addListener(async (tab) => {
  await ensureLoaded();
  if (state.status !== 'recording') return;
  if (tab.openerTabId && tab.openerTabId === state.activeTabId) {
    const url = tab.pendingUrl || tab.url || '';
    if (isInjectableUrl(url)) {
      state.activeTabId = tab.id;
      state.pendingNewTabId = null;
      state.activeTabUrl = url;
      state.steps = StepUtils.appendStep(
        state.steps,
        {
          type: 'new_tab',
          url,
          pageTitle: tab.title || '',
          timestamp: Date.now()
        },
        state.settings
      );
      await saveState();
      await broadcastState();
    } else {
      state.pendingNewTabId = tab.id;
      await saveState();
    }
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await ensureLoaded();
  if (isRecordingTarget(tabId)) {
    clearTabTarget();
    await saveState();
    await broadcastState();
  } else if (state.pendingNewTabId === tabId) {
    state.pendingNewTabId = null;
    await saveState();
  }
});

chrome.webNavigation.onCommitted.addListener(async (details) => {
  await ensureLoaded();
  if (state.status !== 'recording') return;
  if (details.frameId !== 0) return;
  if (details.tabId !== state.activeTabId) return;
  if (!isInjectableUrl(details.url)) return;

  const explicitTransitions = new Set(['typed', 'auto_bookmark', 'generated', 'keyword', 'keyword_generated']);
  state.activeTabUrl = details.url;

  if (explicitTransitions.has(details.transitionType)) {
    state.steps = StepUtils.appendStep(
      state.steps,
      {
        type: 'goto',
        url: details.url,
        timestamp: Date.now()
      },
      state.settings
    );
    await saveState();
    await broadcastState();
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  await ensureLoaded();
  if (state.status === 'recording' && state.pendingNewTabId && tabId === state.pendingNewTabId) {
    const resolvedUrl = changeInfo.url || (tab && tab.url) || '';
    if (isInjectableUrl(resolvedUrl)) {
      state.pendingNewTabId = null;
      state.activeTabId = tabId;
      state.activeTabUrl = resolvedUrl;
      state.activeTabTitle = (tab && tab.title) || '';
      state.steps = StepUtils.appendStep(
        state.steps,
        {
          type: 'new_tab',
          url: resolvedUrl,
          pageTitle: state.activeTabTitle,
          timestamp: Date.now()
        },
        state.settings
      );
      await ensureContentScriptsInjected(tabId);
      await saveState();
      await broadcastState();
      return;
    }
  }

  if (state.status === 'recording' && tabId === state.activeTabId) {
    if (changeInfo.url && isInjectableUrl(changeInfo.url)) {
      state.activeTabUrl = changeInfo.url;
    }
    if (changeInfo.title) {
      state.activeTabTitle = changeInfo.title;
    }
    if (changeInfo.status === 'complete' && isInjectableUrl(tab.url)) {
      chrome.tabs
        .sendMessage(tabId, { type: 'STATE_UPDATE', state: getContentStateForTab(tabId) })
        .catch(() => {});
      await saveState();
      chrome.runtime.sendMessage({ type: 'PANEL_STATE_UPDATE', state: getPublicState() }).catch(() => {});
    }
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return false;

  (async () => {
    await ensureLoaded();

    switch (message.type) {
      case 'GET_STATE': {
        const fromPanel = sender.url && sender.url === chrome.runtime.getURL('src/sidepanel/sidepanel.html');
        if (sender.tab?.id != null && !fromPanel) {
          sendResponse({ ok: true, state: getContentStateForTab(sender.tab.id) });
          break;
        }
        if (!state.activeTabUrl) {
          const tab = await getCurrentActiveTab();
          if (tab) {
            state.activeTabUrl = tab.url || '';
            state.activeTabTitle = tab.title || '';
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
        if (message.clearExisting) {
          state.steps = [];
          state.networkRequests = [];
        }
        state.status = 'recording';
        state.pendingNewTabId = null;
        state.pickMode = false;
        state.pickTarget = 'extract';

        state.activeTabId = tab.id;
        state.activeTabUrl = tab.url || '';
        state.activeTabTitle = tab.title || '';
        if (!state.startUrl || state.steps.length === 0) {
          state.startUrl = tab.url || '';
        }
        if (isInjectableUrl(tab.url) && (!state.pagination.urlTemplate || state.steps.length === 0)) {
          state.pagination.urlTemplate = NetworkUtils.suggestUrlPageTemplate(tab.url);
        }
        if (isInjectableUrl(tab.url) && state.steps.length === 0) {
          state.steps = StepUtils.appendStep(
            state.steps,
            {
              type: 'goto',
              url: tab.url,
              pageTitle: tab.title || '',
              timestamp: Date.now()
            },
            state.settings
          );
        }
        await ensureContentScriptsInjected(tab.id);

        await saveState();
        await broadcastState();
        sendResponse({ ok: true, state: getPublicState() });
        break;
      }

      case 'PAUSE_RECORDING': {
        if (state.activeTabId) {
          await flushTabPendingInput(state.activeTabId);
        }
        state.status = 'paused';
        state.pendingNewTabId = null;
        await saveState();
        await broadcastState();
        sendResponse({ ok: true, state: getPublicState() });
        break;
      }

      case 'RESUME_RECORDING': {
        const tab = await getCurrentActiveTab();
        if (!tab) {
          sendResponse({ ok: false, error: '没有可录制的标签页' });
          break;
        }
        state.pendingNewTabId = null;
        state.activeTabId = tab.id;
        state.activeTabUrl = tab.url || '';
        state.activeTabTitle = tab.title || '';
        state.status = 'recording';
        await ensureContentScriptsInjected(tab.id);
        await saveState();
        await broadcastState();
        sendResponse({ ok: true, state: getPublicState() });
        break;
      }

      case 'STOP_RECORDING': {
        if (state.activeTabId) {
          await flushTabPendingInput(state.activeTabId);
        }
        state.status = 'idle';
        state.pendingNewTabId = null;
        state.pickMode = false;
        state.pickTarget = 'extract';
        await saveState();
        await broadcastState();
        sendResponse({ ok: true, state: getPublicState() });
        break;
      }

      case 'TOGGLE_PICK_MODE':
      case 'SET_PICK_MODE': {
        const target = message.pickTarget || 'extract';
        const nextPick =
          message.type === 'SET_PICK_MODE'
            ? Boolean(message.enabled)
            : !(state.pickMode && state.pickTarget === target);
        state.pickMode = nextPick;
        state.pickTarget = nextPick ? target : 'extract';
        if (nextPick) {
          const tab = await getCurrentActiveTab();
          if (tab) {
            if (!isRecordingTarget(tab.id)) state.pendingNewTabId = null;
            state.activeTabId = tab.id;
            state.activeTabUrl = tab.url || '';
            state.activeTabTitle = tab.title || '';
            await ensureContentScriptsInjected(tab.id);
          }
        }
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
          state.pagination = Object.assign({}, state.pagination, {
            enabled: true,
            mode: 'next_button',
            nextButtonSelector: message.selector
          });
          state.pickMode = false;
          state.pickTarget = 'extract';
          await saveState();
          await broadcastState();
        } else if (target === 'list_item' && message.selector) {
          state.pagination = Object.assign({}, state.pagination, {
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
        if (!rawStep) {
          sendResponse({ ok: false });
          break;
        }
        const allowExtract = rawStep.type === 'extract' && state.pickMode;
        if (!isRecordingTarget(sender.tab?.id) || (state.status !== 'recording' && !allowExtract)) {
          sendResponse({ ok: false, ignored: true });
          break;
        }

        state.activeTabUrl = sender.tab.url || state.activeTabUrl;
        state.activeTabTitle = sender.tab.title || state.activeTabTitle;

        state.steps = StepUtils.appendStep(state.steps, rawStep, state.settings);
        await saveState();
        await broadcastState();
        sendResponse({ ok: true, stepCount: state.steps.length });
        break;
      }

      case 'RECORD_NETWORK': {
        const rawReq = message.request;
        if (!rawReq || state.status !== 'recording' || state.settings.captureNetwork === false) {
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
        state.pagination = Object.assign({}, StepUtils.DEFAULT_PAGINATION, state.pagination, message.pagination || {});
        if (state.pagination.listenApiPattern !== previousPattern && !message.pagination?.boundRequestId) {
          state.pagination.boundRequestId = null;
        }
        if (state.pagination.mode === 'url_param' && !state.pagination.urlTemplate) {
          const base = state.activeTabUrl || state.startUrl || (state.steps[0] && state.steps[0].url) || '';
          if (base) {
            state.pagination.urlTemplate = NetworkUtils.suggestUrlPageTemplate(base);
          }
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
        const updated = Object.assign({}, state.steps[idx], patch);
        if (patch.value !== undefined && updated.masked) {
          updated.masked = false;
        }
        updated.label = StepUtils.buildStepSummary(updated);
        state.steps[idx] = updated;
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
        state.settings = Object.assign({}, state.settings, message.settings || {});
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
  })();

  return true;
});
