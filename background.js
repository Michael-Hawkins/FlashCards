// Open the app in a tab when the toolbar icon is clicked.
// (Deliberately no tab-focusing logic: querying tabs by URL would require the
// "tabs" permission, which adds a "read your browsing history" install warning.)
chrome.action.onClicked.addListener(() => {
  chrome.tabs.create({ url: chrome.runtime.getURL("index.html") });
});
