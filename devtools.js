// Create the DevTools panel
chrome.devtools.panels.create(
  "API Scout",
  "", // Icon path (can be left blank for default)
  "panel.html",
  (panel) => {
    console.log("API Scout panel created successfully.");
  }
);
