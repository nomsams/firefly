(() => {
  if (globalThis.browserDeskInstalled) return;
  globalThis.browserDeskInstalled = true;

  const selector = "a[href], button, input:not([type=hidden]), select, textarea, summary, " +
    "[role=button], [role=link], [role=checkbox], [role=menuitem], [tabindex]:not([tabindex='-1'])";
  let snapshot;
  let targets = [];

  function visible(element) {
    const box = element.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && box.bottom > 0 && box.right > 0 &&
      box.top < innerHeight && box.left < innerWidth &&
      element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  }

  function label(element) {
    return (element.getAttribute("aria-label") || element.labels?.[0]?.innerText ||
      element.innerText || element.getAttribute("alt") || element.title ||
      element.placeholder || element.tagName.toLowerCase()).replace(/\s+/g, " ").trim().slice(0, 130);
  }

  function scrollTarget() {
    let node = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
    while (node && node !== document.body && node !== document.documentElement) {
      if (node.scrollHeight > node.clientHeight + 1 && /^(auto|scroll)$/.test(getComputedStyle(node).overflowY)) {
        return node;
      }
      node = node.parentElement;
    }
    return document.scrollingElement;
  }

  browser.runtime.onMessage.addListener((message, sender) => {
    if (sender.id !== browser.runtime.id || message?.channel !== "browser-desk-page") return false;
    if (location.href !== message.expectedUrl) {
      return Promise.resolve({ error: "The tab navigated. Inspect the page and try again." });
    }
    const { action, direction, index } = message;
    if (action === "page.inspect") {
      snapshot = Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-");
      targets = [];
      for (const element of document.querySelectorAll(selector)) {
        if (visible(element) && typeof element.click === "function" && !element.matches(":disabled,[aria-disabled=true]")) {
          targets.push(element);
          if (targets.length >= 60) break;
        }
      }
      return Promise.resolve({
        snapshot, title: document.title.slice(0, 240), url: location.href,
        text: (document.body?.innerText || "").trim().slice(0, 6500),
        elements: targets.map((element, index) => ({ index, label: label(element) }))
      });
    }
    if (action === "page.click") {
      const target = targets[index];
      if (message.snapshot !== snapshot || !target?.isConnected || !visible(target) ||
          target.matches(":disabled,[aria-disabled=true]")) {
        return Promise.resolve({ error: "That element is no longer available. Inspect the page again." });
      }
      targets = [];
      snapshot = undefined;
      target.click();
      return Promise.resolve({ message: "Clicked. Inspect again to refresh the page." });
    }
    if (action === "page.scroll") {
      const target = scrollTarget();
      if (!target) return Promise.resolve({ error: "This page has no scrollable document." });
      const distance = Math.round(target.clientHeight * 0.8);
      if (direction === "top" || direction === "bottom") {
        target.scrollTo({ top: direction === "top" ? 0 : target.scrollHeight, behavior: "instant" });
      } else {
        target.scrollBy({ top: direction === "up" ? -distance : distance, behavior: "instant" });
      }
      targets = [];
      snapshot = undefined;
      return Promise.resolve({ message: "Scrolled. Inspect again to refresh the page." });
    }
    return false;
  });
})();
