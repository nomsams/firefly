(() => {
  if (globalThis.browserDeskInstalled) return;
  globalThis.browserDeskInstalled = true;

  const selector = "a[href], button, input:not([type=hidden]), select, textarea, summary, " +
    "[contenteditable=true], [contenteditable=plaintext-only], [contenteditable=''], " +
    "[role=button], [role=link], [role=checkbox], [role=menuitem], [role=combobox], [role=option], " +
    "[role=radio], [role=switch], [role=tab], [tabindex]:not([tabindex='-1'])";
  const textInputTypes = new Set(["text", "search", "url", "email", "tel", "number", "date", "datetime-local", "time"]);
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

  function credentialField(element) {
    const autocomplete = (element.getAttribute("autocomplete") || "").toLowerCase().split(/\s+/);
    return element.type === "password" || autocomplete.some((token) =>
      ["current-password", "new-password", "one-time-code", "webauthn"].includes(token)
    );
  }

  function controlKind(element) {
    if (credentialField(element)) return "sign-in";
    if (element instanceof HTMLSelectElement && !element.multiple) return "select";
    if (element instanceof HTMLTextAreaElement || element.isContentEditable ||
        (element instanceof HTMLInputElement && textInputTypes.has(element.type))) return "text";
    return "click";
  }

  function describe(element, index) {
    const kind = controlKind(element);
    const description = { index, label: label(element), kind };
    if (kind === "select") {
      description.choices = Array.from(element.options).filter((option) => !option.matches(":disabled"))
        .slice(0, 40).map((option) => ({ label: option.label.slice(0, 160), value: option.value.slice(0, 160) }));
    }
    return description;
  }

  function fill(element, value) {
    const kind = controlKind(element);
    if (kind === "sign-in") return { error: "Complete sign-in directly in Firefox." };
    if (kind === "click" || element.readOnly) return { error: "This control is read-only or does not accept text." };
    if (kind === "select") {
      const options = Array.from(element.options).filter((option) => !option.matches(":disabled"));
      const selected = options.find((option) => option.value === value) || options.find((option) => option.label === value);
      if (!selected) return { error: "Choose an enabled option from the inspected control." };
      element.selectedIndex = selected.index;
    } else if (element.isContentEditable) {
      element.textContent = value;
    } else {
      const prototype = element instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      if (element.maxLength >= 0 && value.length > element.maxLength) return { error: "The value is too long for this field." };
      const setValue = Object.getOwnPropertyDescriptor(prototype, "value").set;
      const probe = element.cloneNode(false);
      setValue.call(probe, value);
      if (value && !probe.value) return { error: "The value is invalid for this field." };
      setValue.call(element, value);
    }
    element.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
    return { message: "Field updated. Inspect again before using another control." };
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
        elements: targets.map(describe)
      });
    }
    if (action === "page.click" || action === "page.fill") {
      const target = targets[index];
      if (message.snapshot !== snapshot || !target?.isConnected || !visible(target) ||
          target.matches(":disabled,[aria-disabled=true]")) {
        return Promise.resolve({ error: "That element is no longer available. Inspect the page again." });
      }
      targets = [];
      snapshot = undefined;
      if (action === "page.fill") return Promise.resolve(fill(target, message.value));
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
