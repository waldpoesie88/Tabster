async function applyDisplayMode() {
  let settings = await chrome.storage.local.get({ displayMode: "sidepanel" });
  if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
    if (settings.displayMode === "sidepanel") {
      await chrome.action.setPopup({ popup: "" });
      await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    } else {
      await chrome.action.setPopup({ popup: "popup.html" });
      await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false });
    }
  }
}

chrome.runtime.onInstalled.addListener(() => applyDisplayMode());

chrome.runtime.onStartup.addListener(() => {
  applyDisplayMode();
  restoreGreenTabs();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.displayMode) {
    applyDisplayMode();
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === "switchToTab") {
    chrome.windows.update(message.windowId, { focused: true }, () => {
      chrome.tabs.update(message.tabId, { active: true });
    });
  }
});

function isTabProtected(tab, whitelist) {
  if (!whitelist || whitelist.length === 0) return false;
  return whitelist.some(entry => entry.type === 'tab' && entry.tabId === tab.id);
}

function normalizeUrlForMatch(url) {
  if (!url) return null;
  try {
    let u = new URL(url);
    u.searchParams.delete('t');
    u.searchParams.delete('si');
    u.searchParams.delete('feature');
    u.searchParams.delete('pp');
    [...u.searchParams.keys()].forEach(k => {
      if (k.startsWith('utm_')) u.searchParams.delete(k);
    });
    u.searchParams.sort();
    return u.origin + u.pathname + (u.search || '') + (u.hash || '');
  } catch (e) {
    return url;
  }
}

function findTabByUrl(entryUrl, allTabs, excludeIds) {
  if (!entryUrl) return null;
  let exact = allTabs.find(t => t.url === entryUrl && !excludeIds.has(t.id));
  if (exact) return exact;
  let entryNorm = normalizeUrlForMatch(entryUrl);
  if (entryNorm) {
    let normalized = allTabs.find(t =>
      t.url && !excludeIds.has(t.id) && normalizeUrlForMatch(t.url) === entryNorm
    );
    if (normalized) return normalized;
  }
  return null;
}

// Бережно будим только индивидуально защищенные (зеленые) вкладки при старте браузера
async function restoreGreenTabs() {
  let data = await chrome.storage.local.get({ whitelist: [] });
  let whitelist = data.whitelist || [];
  let tabRules = whitelist.filter(entry => entry.type === 'tab');
  if (tabRules.length === 0) return;

  let allTabs = await chrome.tabs.query({});
  let updated = false;

  let claimedIds = new Set();
  for (let entry of tabRules) {
    let targetTab = allTabs.find(t => t.id === entry.tabId);
    if (!targetTab && entry.url) {
      targetTab = findTabByUrl(entry.url, allTabs, claimedIds);
      if (targetTab) {
        entry.tabId = targetTab.id;
        entry.rule = `tab_${targetTab.id}`;
        updated = true;
      }
    }
    if (targetTab) claimedIds.add(targetTab.id);

    if (targetTab) {
      try { await chrome.tabs.update(targetTab.id, { autoDiscardable: false }); } catch (e) {}
      if (targetTab.discarded) {
        await chrome.tabs.reload(targetTab.id);
        await new Promise(resolve => setTimeout(resolve, 1200));
      }
    }
  }

  if (updated) {
    await chrome.storage.local.set({ whitelist: whitelist });
  }
}

async function checkAndSuspendTabs() {
  let settings = await chrome.storage.local.get({ 
    autoSleepMinutes: 120,
    whitelist: []
  });
  
  let limitMinutes = Number(settings.autoSleepMinutes);
  if (limitMinutes === 0) return;

  let whitelist = settings.whitelist || [];
  let timeLimitMs = limitMinutes * 60 * 1000;
  let allTabs = await chrome.tabs.query({ active: false, audible: false, pinned: false, discarded: false });
  let now = Date.now();

  for (let tab of allTabs) {
    if (tab.url && !tab.url.startsWith('edge://') && !tab.url.startsWith('chrome://')) {
      if (isTabProtected(tab, whitelist)) {
        try { await chrome.tabs.update(tab.id, { autoDiscardable: false }); } catch (e) {}
        continue;
      }

      let idleTime = now - (tab.lastAccessed || now);
      if (idleTime > timeLimitMs) {
        try { await chrome.tabs.discard(tab.id); } catch (e) {}
      }
    }
  }
}

chrome.tabs.onRemoved.addListener(async (closedTabId, removeInfo) => {
  if (removeInfo.isWindowClosing) return;
  
  let settings = await chrome.storage.local.get({ whitelist: [] });
  let whitelist = settings.whitelist || [];
  let updated = whitelist.filter(entry => !(entry.type === 'tab' && entry.tabId === closedTabId));
  if (updated.length !== whitelist.length) {
    await chrome.storage.local.set({ whitelist: updated });
  }
});

chrome.alarms.get("memoryCheck", (alarm) => {
  if (!alarm) {
    chrome.alarms.create("memoryCheck", { periodInMinutes: 5 });
  }
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "memoryCheck") checkAndSuspendTabs();
});
