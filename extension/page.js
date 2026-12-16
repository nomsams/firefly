(() => {
  if (globalThis.browserDeskInstalled) return;
  globalThis.browserDeskInstalled = true;

  const keys = globalThis.browserDeskKeys;
  const reader = globalThis.browserDeskReader;
  const dialogs = "dialog[open], [role=dialog], [role=alertdialog], [aria-modal=true]";
  const MAX_TARGETS = 200;
  const MAX_SCAN = 30000;
  const selector = "a[href], button, input:not([type=hidden]), select, textarea, summary, " +
    "[contenteditable=true], [contenteditable=plaintext-only], [contenteditable=''], " +
    "[role=button], [role=link], [role=checkbox], [role=menuitem], [role=combobox], [role=option], " +
    "[role=radio], [role=switch], [role=tab], [tabindex]:not([tabindex='-1'])";
  const tabbable = "a[href], button:not(:disabled), input:not([type=hidden]):not(:disabled), select:not(:disabled), " +
    "textarea:not(:disabled), summary, [contenteditable=true], [tabindex]:not([tabindex^='-'])";
  const textInputTypes = new Set(["text", "search", "url", "email", "tel", "number", "date", "datetime-local", "time"]);
  const focusable = "a[href], button, input, select, textarea, summary, [contenteditable], [tabindex]";
  let snapshot;
  let targets = [];
  let cursor;
  let cursorAt;
  let hovered;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const windowOf = (node) => node?.ownerDocument?.defaultView ?? globalThis;
  const clamp = (value, min, max) => Math.min(Math.max(value, min), Math.max(min, max));

  function rendered(element) {
    const box = element.getBoundingClientRect();
    return element.isConnected && box.width > 0 && box.height > 0 &&
      element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  }

  function visible(element) {
    const win = windowOf(element);
    const box = element.getBoundingClientRect();
    return rendered(element) && box.bottom > 0 && box.right > 0 &&
      box.top < win.innerHeight && box.left < win.innerWidth;
  }

  function label(element) {
    return (element.getAttribute("aria-label") || element.labels?.[0]?.innerText ||
      element.innerText || element.getAttribute("alt") || element.title ||
      element.placeholder || element.tagName.toLowerCase()).replace(/\s+/g, " ").trim().slice(0, 130);
  }

  // instanceof fails across frames, so compare against the element's own window.
  function isA(element, name) {
    const type = windowOf(element)[name] ?? globalThis[name];
    return typeof type === "function" && element instanceof type;
  }

  function credentialField(element) {
    const autocomplete = (element.getAttribute?.("autocomplete") || "").toLowerCase().split(/\s+/);
    return element.type === "password" || autocomplete.some((token) =>
      ["current-password", "new-password", "one-time-code", "webauthn"].includes(token)
    );
  }

  function controlKind(element) {
    if (credentialField(element)) return "sign-in";
    if (isA(element, "HTMLInputElement") && element.type === "file") return "file";
    if (isA(element, "HTMLSelectElement") && !element.multiple) return "select";
    if (isA(element, "HTMLTextAreaElement") || element.isContentEditable ||
        (isA(element, "HTMLInputElement") && textInputTypes.has(element.type))) return "text";
    return "click";
  }

  function describe(element, index) {
    const kind = controlKind(element);
    const description = { index, label: label(element), kind };
    const role = element.getAttribute("role");
    if (role) description.role = role.slice(0, 40);
    if (element.tagName === "A" && typeof element.href === "string") description.href = element.href.slice(0, 200);
    if (element.closest?.(dialogs)) description.region = "dialog";
    if (typeof element.checked === "boolean") description.checked = element.checked;
    if (kind === "text" && typeof element.value === "string" && element.value) description.value = element.value.slice(0, 80);
    if (kind === "select") {
      description.choices = Array.from(element.options).filter((option) => !option.matches(":disabled"))
        .slice(0, 40).map((option) => ({ label: option.label.slice(0, 160), value: option.value.slice(0, 160) }));
    }
    return description;
  }

  // Collects visible controls from the page, open shadow roots and same-origin frames.
  function collect(root, found, query, scanned, depth = 0, wide = false) {
    const limit = wide ? 1500 : MAX_TARGETS;
    for (const element of root.querySelectorAll(selector)) {
      if (found.length >= limit) return;
      if (!(wide ? rendered(element) : visible(element)) || typeof element.click !== "function" || element.matches(":disabled,[aria-disabled=true]")) continue;
      if (query && !label(element).toLowerCase().includes(query)) continue;
      found.push(element);
    }
    if (depth >= 4) return;
    for (const node of root.querySelectorAll("*")) {
      if (found.length >= limit || scanned.count++ > MAX_SCAN) return;
      if (node.shadowRoot) collect(node.shadowRoot, found, query, scanned, depth + 1, wide);
      if (node.contentDocument) {
        try {
          collect(node.contentDocument, found, query, scanned, depth + 1, wide);
        } catch {
          // Cross-origin frames cannot be read.
        }
      }
    }
  }

  function fill(element, value) {
    const kind = controlKind(element);
    if (kind === "sign-in") return { error: "Complete sign-in directly in Firefox." };
    if (kind === "file") return { error: "Use page.upload for file inputs." };
    if (kind === "click" || element.readOnly) return { error: "This control is read-only or does not accept text." };
    if (kind === "select") {
      const options = Array.from(element.options).filter((option) => !option.matches(":disabled"));
      const selected = options.find((option) => option.value === value) || options.find((option) => option.label === value);
      if (!selected) return { error: "Choose an enabled option from the inspected control." };
      element.selectedIndex = selected.index;
    } else if (element.isContentEditable) {
      element.textContent = value;
    } else {
      const win = windowOf(element);
      const prototype = isA(element, "HTMLInputElement") ? win.HTMLInputElement.prototype : win.HTMLTextAreaElement.prototype;
      if (element.maxLength >= 0 && value.length > element.maxLength) return { error: "The value is too long for this field." };
      const setValue = Object.getOwnPropertyDescriptor(prototype, "value").set;
      const probe = element.cloneNode(false);
      setValue.call(probe, value);
      if (value && !probe.value) return { error: "The value is invalid for this field." };
      setValue.call(element, value);
    }
    const EventType = windowOf(element).Event ?? Event;
    element.dispatchEvent(new EventType("input", { bubbles: true, composed: true }));
    element.dispatchEvent(new EventType("change", { bubbles: true }));
    return { message: "Field updated." };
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

  // ---- Visible agent cursor -------------------------------------------------

  function cursorElement() {
    if (cursor?.isConnected) return cursor;
    try {
      const host = document.createElement("div");
      host.setAttribute("data-browser-desk", "cursor");
      host.style.cssText = "all:initial;position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none;";
      const shadow = host.attachShadow({ mode: "closed" });
      const pointer = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      pointer.setAttribute("width", "22");
      pointer.setAttribute("height", "22");
      pointer.setAttribute("viewBox", "0 0 22 22");
      pointer.style.cssText = "position:absolute;left:0;top:0;filter:drop-shadow(0 1px 2px rgba(0,0,0,.5));";
      const arrow = document.createElementNS("http://www.w3.org/2000/svg", "path");
      arrow.setAttribute("d", "M2 2 L2 17 L6 13 L9 20 L12 19 L9 12 L15 12 Z");
      arrow.setAttribute("fill", "#0060df");
      arrow.setAttribute("stroke", "#fff");
      arrow.setAttribute("stroke-width", "1.5");
      pointer.append(arrow);
      const ripple = document.createElement("div");
      ripple.style.cssText = "position:absolute;left:-14px;top:-14px;width:28px;height:28px;border-radius:50%;" +
        "border:2px solid #0060df;opacity:0;box-sizing:border-box;";
      shadow.append(ripple, pointer);
      host.cursorRipple = ripple;
      (document.documentElement || document.body).append(host);
      cursor = host;
    } catch {
      cursor = undefined;
    }
    return cursor;
  }

  function placeCursor(point, ms) {
    const host = cursorElement();
    if (!host) return Promise.resolve();
    const from = cursorAt ?? point;
    cursorAt = point;
    host.style.opacity = "1";
    clearTimeout(host.fadeTimer);
    host.fadeTimer = setTimeout(() => { host.style.opacity = "0"; }, 3000);
    try {
      const animation = host.animate(
        [{ transform: `translate(${from.x}px, ${from.y}px)` }, { transform: `translate(${point.x}px, ${point.y}px)` }],
        { duration: ms, easing: "ease-in-out", fill: "forwards" }
      );
      return Promise.race([animation.finished.then(() => undefined, () => undefined), sleep(ms + 150)]);
    } catch {
      host.style.transform = `translate(${point.x}px, ${point.y}px)`;
      return Promise.resolve();
    }
  }

  function pulse() {
    try {
      cursor?.cursorRipple.animate(
        [{ opacity: 0.9, transform: "scale(.4)" }, { opacity: 0, transform: "scale(1.5)" }],
        { duration: 350, easing: "ease-out" }
      );
    } catch {
      // The overlay is only a visual aid.
    }
  }

  // ---- Event helpers --------------------------------------------------------

  const noBubble = new Set(["mouseenter", "mouseleave", "pointerenter", "pointerleave"]);

  function pointerEvent(type, target, point, { button = 0, buttons = 0, detail = 0, related = null, mods = {} } = {}) {
    const win = windowOf(target);
    const init = {
      bubbles: !noBubble.has(type), cancelable: !noBubble.has(type) && type !== "pointermove" && type !== "mousemove",
      composed: true, view: win, clientX: point.x, clientY: point.y,
      screenX: point.x + (win.screenX || 0), screenY: point.y + (win.screenY || 0),
      button, buttons, detail, relatedTarget: related,
      ctrlKey: !!mods.ctrl, shiftKey: !!mods.shift, altKey: !!mods.alt, metaKey: !!mods.meta
    };
    let event;
    if (type.startsWith("pointer") && win.PointerEvent) {
      event = new win.PointerEvent(type, {
        ...init, pointerId: 1, pointerType: "mouse", isPrimary: true, width: 1, height: 1,
        pressure: buttons ? 0.5 : 0
      });
    } else if (type.startsWith("pointer")) {
      return null;
    } else {
      event = new win.MouseEvent(type, init);
    }
    target.dispatchEvent(event);
    return event;
  }

  function ancestors(node) {
    const chain = [];
    for (let current = node; current; current = current.parentElement) chain.push(current);
    return chain;
  }

  // Moves the virtual pointer onto a node, firing the leave/enter events a real mouse would.
  function hover(target, point, mods) {
    const previous = hovered?.isConnected ? hovered : undefined;
    if (previous !== target) {
      const oldChain = previous ? ancestors(previous) : [];
      const newChain = ancestors(target);
      if (previous) {
        pointerEvent("pointerout", previous, point, { related: target, mods });
        pointerEvent("mouseout", previous, point, { related: target, mods });
        for (const node of oldChain) {
          if (!newChain.includes(node)) {
            pointerEvent("pointerleave", node, point, { related: target, mods });
            pointerEvent("mouseleave", node, point, { related: target, mods });
          }
        }
      }
      pointerEvent("pointerover", target, point, { related: previous ?? null, mods });
      pointerEvent("mouseover", target, point, { related: previous ?? null, mods });
      for (const node of newChain.reverse()) {
        if (!oldChain.includes(node)) {
          pointerEvent("pointerenter", node, point, { related: previous ?? null, mods });
          pointerEvent("mouseenter", node, point, { related: previous ?? null, mods });
        }
      }
      hovered = target;
    }
    pointerEvent("pointermove", target, point, { mods });
    pointerEvent("mousemove", target, point, { mods });
  }

  function hitAt(scope, point) {
    return scope.elementFromPoint(point.x, point.y);
  }

  function scopeOf(element) {
    const root = element.getRootNode?.();
    return root && typeof root.elementFromPoint === "function" ? root : element.ownerDocument;
  }

  function topPoint(element, point) {
    let x = point.x;
    let y = point.y;
    for (let win = windowOf(element); win && win !== win.parent && win.frameElement; win = win.parent) {
      const frame = win.frameElement.getBoundingClientRect();
      x += frame.left;
      y += frame.top;
    }
    return { x, y };
  }

  function describeNode(node) {
    const name = (node.getAttribute?.("aria-label") || node.innerText || node.id || "").replace(/\s+/g, " ").trim().slice(0, 40);
    return `<${node.tagName.toLowerCase()}>${name ? ` "${name}"` : ""}`;
  }

  // Scrolls an element into view and moves the pointer to it. Returns the node that receives events.
  async function approach(element, mods) {
    element.scrollIntoView?.({ block: "center", inline: "nearest", behavior: "instant" });
    const win = windowOf(element);
    const box = element.getBoundingClientRect();
    const point = {
      x: Math.round(clamp(box.left + box.width / 2, 1, win.innerWidth - 1)),
      y: Math.round(clamp(box.top + box.height / 2, 1, win.innerHeight - 1))
    };
    const hit = hitAt(scopeOf(element), point);
    const reaches = hit && (hit === element || element.contains(hit) || hit.contains(element) ||
      hit.closest?.("label")?.control === element || scopeOf(element).host === hit);
    if (!reaches) {
      return { error: `Another element covers this control: ${hit ? describeNode(hit) : "nothing"}. Close it or scroll and inspect again.` };
    }
    await travel(point, element, hit, mods);
    return { node: hit, point };
  }

  async function travel(point, element, hit, mods) {
    const end = topPoint(element, point);
    const start = cursorAt ?? { x: Math.round(innerWidth / 2), y: Math.round(innerHeight / 2) };
    const glide = placeCursor(end, 220);
    const steps = keys.pathPoints(start, end, 4);
    for (const [index, step] of steps.entries()) {
      if (index === steps.length - 1) hover(hit, point, mods);
      else {
        const under = document.elementFromPoint(step.x, step.y);
        if (under && !under.contentDocument) hover(under, step, mods);
      }
      await sleep(25);
    }
    await glide;
  }

  async function press(node, point, { button = 0, count = 1, mods = {} } = {}) {
    const down = button === 2 ? 2 : 1;
    const eventInit = { button, buttons: down, detail: count, mods };
    pointerEvent("pointerdown", node, point, eventInit);
    const mouseDown = pointerEvent("mousedown", node, point, eventInit);
    if (!mouseDown.defaultPrevented) {
      const owner = node.closest?.(focusable);
      if (owner?.focus) owner.focus({ preventScroll: true });
      else node.ownerDocument.activeElement?.blur?.();
    }
    pulse();
    await sleep(35);
    const up = { button, buttons: 0, detail: count, mods };
    pointerEvent("pointerup", node, point, up);
    pointerEvent("mouseup", node, point, up);
    if (button === 0) pointerEvent("click", node, point, up);
    else if (button === 2) pointerEvent("contextmenu", node, point, { ...up, buttons: 2 });
  }

  function modifiers(list) {
    return Object.fromEntries((list ?? []).map((name) => [name, true]));
  }

  async function pointerAction(element, kind, mods = {}) {
    const arrival = await approach(element, mods);
    if (arrival.error) return arrival;
    const { node, point } = arrival;
    if (kind === "hover") return { message: "Pointer moved onto the control." };
    if (kind === "rightclick") {
      await press(node, point, { button: 2, mods });
      return { message: "Right-clicked." };
    }
    await press(node, point, { count: 1, mods });
    if (kind === "dblclick") {
      await sleep(60);
      await press(node, point, { count: 2, mods });
      pointerEvent("dblclick", node, point, { detail: 2, mods });
      return { message: "Double-clicked." };
    }
    return { message: "Clicked." };
  }

  // ---- Keyboard -------------------------------------------------------------

  function activeElement() {
    let node = document.activeElement;
    for (let depth = 0; node && depth < 8; depth += 1) {
      if (node.shadowRoot?.activeElement) node = node.shadowRoot.activeElement;
      else if (node.contentDocument?.activeElement) node = node.contentDocument.activeElement;
      else break;
    }
    return node;
  }

  function keyboardEvent(type, target, info, mods) {
    const event = new (windowOf(target).KeyboardEvent)(type, {
      key: info.key, code: info.code, bubbles: true, cancelable: true, composed: true, view: windowOf(target),
      ctrlKey: !!mods.ctrl, shiftKey: !!mods.shift, altKey: !!mods.alt, metaKey: !!mods.meta
    });
    target.dispatchEvent(event);
    return event;
  }

  function textControl(element) {
    return Boolean(element) && (isA(element, "HTMLTextAreaElement") || element.isContentEditable ||
      (isA(element, "HTMLInputElement") && textInputTypes.has(element.type)));
  }

  function insertText(element, value) {
    if (element.ownerDocument.execCommand("insertText", false, value)) return true;
    if (typeof element.setRangeText === "function") {
      element.setRangeText(value, element.selectionStart ?? element.value.length, element.selectionEnd ?? element.value.length, "end");
      element.dispatchEvent(new (windowOf(element).InputEvent)("input", { bubbles: true, composed: true, inputType: "insertText", data: value }));
      return true;
    }
    return false;
  }

  function selectAll(element) {
    if (typeof element.select === "function") element.select();
    else windowOf(element).getSelection?.()?.selectAllChildren(element);
  }

  function moveCaret(element, key) {
    if (typeof element.selectionStart === "number") {
      try {
        const { selectionStart: start, selectionEnd: end, value } = element;
        const collapsed = start === end;
        if (key === "ArrowLeft") element.setSelectionRange(collapsed ? Math.max(0, start - 1) : start, collapsed ? Math.max(0, start - 1) : start);
        else if (key === "ArrowRight") element.setSelectionRange(collapsed ? Math.min(value.length, end + 1) : end, collapsed ? Math.min(value.length, end + 1) : end);
        else if (key === "Home") element.setSelectionRange(0, 0);
        else if (key === "End") element.setSelectionRange(value.length, value.length);
        return true;
      } catch {
        return false;
      }
    }
    const selection = windowOf(element).getSelection?.();
    if (!selection?.modify) return false;
    const backward = key === "ArrowLeft" || key === "Home";
    selection.modify("move", backward ? "backward" : "forward", key === "Home" || key === "End" ? "lineboundary" : "character");
    return true;
  }

  function moveFocus(from, reverse) {
    const list = Array.from(document.querySelectorAll(tabbable)).filter(visible);
    if (!list.length) return false;
    const index = list.indexOf(from);
    const next = list[(index + (reverse ? -1 : 1) + list.length) % list.length];
    next.focus();
    return true;
  }

  function defaultKeyAction(info, mods, target) {
    const key = info.key;
    const control = textControl(target);
    if (info.printable) {
      if (mods.ctrl || mods.meta) {
        if (key.toLowerCase() === "a" && control) selectAll(target);
        return;
      }
      if (control && !mods.alt) insertText(target, key);
      else if (key === " " && target.matches?.("button, summary, [role=button], input[type=checkbox], input[type=radio]")) target.click();
      else if (key === " " && (target === document.body || target === document.documentElement)) {
        scrollBy(mods.shift ? "up" : "down");
      }
      return;
    }
    switch (key) {
      case "Enter": {
        if (target.matches?.("a[href], button, summary, [role=button], [role=link]")) target.click();
        else if (isA(target, "HTMLTextAreaElement")) insertText(target, "\n");
        else if (target.isContentEditable) target.ownerDocument.execCommand("insertParagraph");
        else if (target.form && isA(target, "HTMLInputElement")) {
          const submit = target.form.querySelector("button:not([type=button]):not([type=reset]), input[type=submit], input[type=image]");
          const fields = target.form.querySelectorAll("input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=submit]):not([type=button])");
          if (submit) submit.click();
          else if (fields.length <= 1) target.form.requestSubmit();
        }
        break;
      }
      case "Tab":
        moveFocus(target, mods.shift);
        break;
      case "Backspace":
        if (control) target.ownerDocument.execCommand("delete");
        break;
      case "Delete":
        if (control) target.ownerDocument.execCommand("forwardDelete");
        break;
      case "ArrowLeft":
      case "ArrowRight":
      case "Home":
      case "End":
        if (control) moveCaret(target, key);
        break;
      case "ArrowUp":
      case "ArrowDown":
        if (isA(target, "HTMLSelectElement")) {
          const next = target.selectedIndex + (key === "ArrowUp" ? -1 : 1);
          if (next >= 0 && next < target.options.length && !target.options[next].disabled) {
            target.selectedIndex = next;
            target.dispatchEvent(new (windowOf(target).Event)("input", { bubbles: true }));
            target.dispatchEvent(new (windowOf(target).Event)("change", { bubbles: true }));
          }
        } else if (!control) {
          scrollBy(key === "ArrowUp" ? "up" : "down", 40);
        }
        break;
      case "PageUp":
      case "PageDown":
        if (!control) scrollBy(key === "PageUp" ? "up" : "down");
        break;
      default:
    }
  }

  function guardedKey(info, target) {
    return target && credentialField(target) && (info.printable || info.key === "Backspace" || info.key === "Delete");
  }

  async function pressKey(name, list) {
    const info = keys.keyInfo(name);
    if (!info) return { error: "Use a named key such as Enter or Tab, or a single character." };
    const target = activeElement() || document.body;
    if (guardedKey(info, target)) return { error: "Complete sign-in directly in Firefox." };
    const mods = modifiers(list);
    const down = keyboardEvent("keydown", target, info, mods);
    if (!down.defaultPrevented) {
      if (info.printable && !mods.ctrl && !mods.meta) keyboardEvent("keypress", target, info, mods);
      defaultKeyAction(info, mods, target);
    }
    keyboardEvent("keyup", target, info, mods);
    return { message: `Pressed ${name}.` };
  }

  async function typeInto(element, value, clear) {
    if (element) {
      const kind = controlKind(element);
      if (kind === "sign-in") return { error: "Complete sign-in directly in Firefox." };
      if (kind !== "text" || element.readOnly) return { error: "This control does not accept typed text." };
      const arrival = await approach(element, {});
      if (arrival.error) return arrival;
      await press(arrival.node, arrival.point);
      element.focus({ preventScroll: true });
    }
    const target = activeElement();
    if (!textControl(target) || target.readOnly || target.disabled) return { error: "Focus a text field first, or choose one from the inspected controls." };
    if (credentialField(target)) return { error: "Complete sign-in directly in Firefox." };
    if (clear) selectAll(target);
    else if (typeof target.setSelectionRange === "function") {
      try { target.setSelectionRange(target.value.length, target.value.length); } catch { /* not selectable */ }
    }
    let typed = 0;
    for (const char of value) {
      if (activeElement() !== target) return { error: `Focus moved away after ${typed} characters.` };
      const result = char === "\n" ? await pressKey("Enter") : await typeChar(target, char);
      if (result.error) return result;
      typed += 1;
      if (typed % 100 === 0) await sleep(0);
    }
    return { message: `Typed ${typed} characters.` };
  }

  async function typeChar(target, char) {
    const info = keys.keyInfo(char);
    if (!info) return { error: "That character cannot be typed." };
    const down = keyboardEvent("keydown", target, info, {});
    if (!down.defaultPrevented) {
      keyboardEvent("keypress", target, info, {});
      insertText(target, char);
    }
    keyboardEvent("keyup", target, info, {});
    return {};
  }

  // ---- Scrolling and waiting ------------------------------------------------

  function scrollBy(direction, amount) {
    const target = scrollTarget();
    if (!target) return false;
    if (direction === "top" || direction === "bottom") {
      target.scrollTo({ top: direction === "top" ? 0 : target.scrollHeight, behavior: "instant" });
    } else if (direction === "left" || direction === "right") {
      const distance = amount ?? Math.round(target.clientWidth * 0.8);
      target.scrollBy({ left: direction === "left" ? -distance : distance, behavior: "instant" });
    } else {
      const distance = amount ?? Math.round(target.clientHeight * 0.8);
      target.scrollBy({ top: direction === "up" ? -distance : distance, behavior: "instant" });
    }
    return true;
  }

  async function wait(message) {
    const timeout = message.timeoutMs ?? 5000;
    if (!message.text) {
      await sleep(timeout);
      return { message: `Waited ${timeout} ms.` };
    }
    const deadline = Date.now() + timeout;
    const present = () => (document.body?.innerText || "").includes(message.text);
    while (Date.now() < deadline) {
      if (present() !== Boolean(message.gone)) return { matched: true, message: message.gone ? "The text is gone." : "The text appeared." };
      await sleep(100);
    }
    return { matched: false, message: message.gone ? "The text is still on the page." : "The text did not appear." };
  }

  // ---- Message handling -----------------------------------------------------

  function pageState() {
    const root = document.scrollingElement;
    return root ? { scrollTop: Math.round(root.scrollTop), scrollHeight: root.scrollHeight, viewportHeight: innerHeight } : {};
  }

  const newSnapshot = () => Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-");

  function inspect(message) {
    snapshot = newSnapshot();
    targets = [];
    collect(document, targets, (message.query || "").toLowerCase().trim(), { count: 0 });
    // An open dialog is where the user's attention is, so its controls come first.
    const inDialog = (element) => Boolean(element.closest?.(dialogs));
    targets = [...targets.filter(inDialog), ...targets.filter((element) => !inDialog(element))];
    const full = (document.body?.innerText || "").trim();
    return {
      snapshot, title: document.title.slice(0, 240), url: location.href,
      text: full.slice(0, 6500),
      ...(full.length > 6500 ? { textLength: full.length, hint: "The text is cut off; use page.read to read the whole page." } : {}),
      ...pageState(),
      elements: targets.map(describe)
    };
  }

  // ---- Reading mode, finding controls, geometry ------------------------------

  function isRendered(element) {
    try {
      return element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    } catch {
      return true;
    }
  }

  function readPage(message) {
    const root = reader.pickRoot(document);
    if (!root) return { error: "This page has no readable content." };
    const result = reader.readText(root, { visible: isRendered, pageUrl: location.href.split("#")[0] });
    return {
      title: document.title.slice(0, 240), url: location.href,
      ...reader.slicePage(result, { offset: message.offset ?? 0, maxChars: message.maxChars ?? 12000, section: message.section })
    };
  }

  function contextOf(element) {
    const region = element.closest?.("dialog, [role=dialog], nav, header, footer, aside, main, form, section, [role=navigation], [role=search], [role=banner]");
    if (!region) return "";
    const name = region.getAttribute("aria-label") || region.querySelector?.("h1, h2, h3, legend")?.textContent || "";
    return [region.getAttribute("role") || region.tagName.toLowerCase(), name.replace(/\s+/g, " ").trim().slice(0, 40)].filter(Boolean).join(": ");
  }

  function rankItem(element) {
    return {
      element, label: label(element), role: element.getAttribute("role") || "", kind: controlKind(element),
      tag: element.tagName.toLowerCase(), type: (element.type || "").toLowerCase(), name: element.getAttribute("name") || "",
      placeholder: element.placeholder || "", title: element.title || "",
      href: element.tagName === "A" && typeof element.href === "string" ? element.href.slice(0, 200) : "",
      value: controlKind(element) === "text" && typeof element.value === "string" ? element.value.slice(0, 80) : "",
      context: contextOf(element)
    };
  }

  // Looks at every control on the page, not just the ones in view, and ranks them against a description.
  function findControls(message) {
    const all = [];
    collect(document, all, "", { count: 0 }, 0, true);
    const picked = reader.rank(all.map(rankItem), message.query, message.role, message.limit ?? 20);
    snapshot = newSnapshot();
    targets = picked.map((item) => item.element);
    return {
      snapshot, url: location.href, scanned: all.length,
      matches: picked.map((item, index) => ({
        ...describe(item.element, index), ...(item.context ? { context: item.context } : {}), inViewport: visible(item.element)
      }))
    };
  }

  function metrics(message) {
    const result = { scrollX: Math.round(scrollX), scrollY: Math.round(scrollY), dpr: devicePixelRatio || 1, innerWidth, innerHeight };
    if (message.index !== undefined) {
      const target = message.snapshot === snapshot ? targets[message.index] : undefined;
      if (!target?.isConnected) return { error: "That element is no longer available. Inspect the page again." };
      target.scrollIntoView?.({ block: "center", inline: "nearest", behavior: "instant" });
      const box = target.getBoundingClientRect();
      const top = topPoint(target, { x: box.left, y: box.top });
      result.scrollX = Math.round(scrollX);
      result.scrollY = Math.round(scrollY);
      result.rect = {
        x: Math.max(0, Math.round(top.x + scrollX)), y: Math.max(0, Math.round(top.y + scrollY)),
        width: Math.max(1, Math.round(box.width)), height: Math.max(1, Math.round(box.height))
      };
    }
    return result;
  }

  // ---- Console capture ---------------------------------------------------------

  const consoleLog = { installed: false, entries: [] };

  function startConsole() {
    if (consoleLog.installed) return { message: "Console capture is already on." };
    consoleLog.installed = true;
    const add = (level, text) => {
      consoleLog.entries.push({ t: Date.now(), level, text: String(text).slice(0, 500) });
      if (consoleLog.entries.length > 200) consoleLog.entries.shift();
    };
    addEventListener("error", (event) => add("error", `${event.message} (${String(event.filename).slice(-80)}:${event.lineno})`), true);
    addEventListener("unhandledrejection", (event) => add("error", `Unhandled rejection: ${String(event.reason?.message ?? event.reason)}`), true);
    addEventListener("securitypolicyviolation", (event) => add("warn", `Blocked by CSP (${event.violatedDirective}): ${String(event.blockedURI).slice(0, 120)}`), true);
    let consoleHooked = false;
    try {
      const page = globalThis.wrappedJSObject;
      if (page?.console && typeof exportFunction === "function") {
        for (const level of ["log", "info", "warn", "error", "debug"]) {
          const original = page.console[level];
          if (typeof original !== "function") continue;
          exportFunction(function (...args) {
            try {
              add(level, args.map((arg) => typeof arg === "string" ? arg : typeof arg === "object" && arg ? JSON.stringify(arg) : String(arg)).join(" "));
            } catch {
              // Never let capture break the page's own logging.
            }
            return original.apply(this, args);
          }, page.console, { defineAs: level });
        }
        consoleHooked = true;
      }
    } catch {
      consoleHooked = false;
    }
    return {
      message: consoleHooked ? "Console capture is on from now." : "Console capture is on for page errors only; console.log output cannot be hooked here."
    };
  }

  function consoleAction(message) {
    if (message.action === "console.start") return startConsole();
    if (!consoleLog.installed) return { error: "Start console capture first with console.start." };
    if (message.action === "console.stop") {
      consoleLog.entries = [];
      return { message: "Console capture stays attached to this page but its buffer is cleared." };
    }
    const wanted = (message.contains || "").toLowerCase();
    let list = consoleLog.entries.filter((entry) => (!message.onlyErrors || entry.level === "error") &&
      (!wanted || entry.text.toLowerCase().includes(wanted)));
    list = list.slice(-(message.limit ?? 100));
    if (message.clear) consoleLog.entries = [];
    return { entries: list };
  }

  // ---- Drag, upload, selection --------------------------------------------------

  function dragEvent(type, target, point, dataTransfer, mods) {
    const win = windowOf(target);
    const init = {
      bubbles: true, cancelable: true, composed: true, view: win, clientX: point.x, clientY: point.y, dataTransfer,
      ctrlKey: !!mods.ctrl, shiftKey: !!mods.shift, altKey: !!mods.alt, metaKey: !!mods.meta
    };
    const event = win.DragEvent ? new win.DragEvent(type, init) : new win.MouseEvent(type, init);
    target.dispatchEvent(event);
    return event;
  }

  async function performDrag(fromNode, from, toNode, to, mods) {
    const html5 = Boolean(fromNode.closest?.("[draggable=true]")) ||
      (fromNode.tagName === "IMG" || fromNode.closest?.("a[href]")) && fromNode.getAttribute("draggable") !== "false";
    const steps = keys.pathPoints(from, to, 8);
    const win = windowOf(fromNode);
    const grab = { button: 0, buttons: 1, detail: 1, mods };
    pointerEvent("pointerdown", fromNode, from, grab);
    const mouseDown = pointerEvent("mousedown", fromNode, from, grab);
    if (!mouseDown.defaultPrevented) fromNode.closest?.(focusable)?.focus?.({ preventScroll: true });
    pulse();
    await sleep(60);
    if (html5 && win.DataTransfer) {
      const transfer = new win.DataTransfer();
      const start = dragEvent("dragstart", fromNode, from, transfer, mods);
      if (start.defaultPrevented) return { error: "The page cancelled the drag." };
      let accepted = false;
      let over = fromNode;
      for (const step of steps) {
        const under = scopeOf(toNode).elementFromPoint(step.x, step.y) ?? toNode;
        dragEvent("drag", fromNode, step, transfer, mods);
        if (under !== over) {
          dragEvent("dragleave", over, step, transfer, mods);
          dragEvent("dragenter", under, step, transfer, mods);
          over = under;
        }
        accepted = dragEvent("dragover", under, step, transfer, mods).defaultPrevented;
        await sleep(20);
      }
      if (accepted) dragEvent("drop", over, to, transfer, mods);
      else dragEvent("dragleave", over, to, transfer, mods);
      dragEvent("dragend", fromNode, to, transfer, mods);
      return { message: accepted ? "Dragged and dropped." : "Dragged, but the target did not accept the drop." };
    }
    for (const step of steps) {
      const under = scopeOf(toNode).elementFromPoint(step.x, step.y) ?? toNode;
      pointerEvent("pointermove", under, step, { buttons: 1, mods });
      pointerEvent("mousemove", under, step, { buttons: 1, mods });
      await sleep(20);
    }
    pointerEvent("pointerup", toNode, to, { button: 0, buttons: 0, detail: 1, mods });
    pointerEvent("mouseup", toNode, to, { button: 0, buttons: 0, detail: 1, mods });
    return { message: "Dragged." };
  }

  async function dragAction(message) {
    const mods = modifiers(message.modifiers);
    if (message.index === undefined) {
      const fromNode = document.elementFromPoint(message.x, message.y);
      const toNode = document.elementFromPoint(message.toX, message.toY);
      if (!fromNode || !toNode) return { error: "Nothing is at the start or end position in the visible page." };
      await travel({ x: message.x, y: message.y }, fromNode, fromNode, mods);
      return performDrag(fromNode, { x: message.x, y: message.y }, toNode, { x: message.toX, y: message.toY }, mods);
    }
    const source = targets[message.index];
    const arrival = await approach(source, mods);
    if (arrival.error) return arrival;
    if (message.toIndex === undefined) {
      const toNode = document.elementFromPoint(message.toX, message.toY);
      if (!toNode) return { error: "Nothing is at the end position in the visible page." };
      return performDrag(arrival.node, arrival.point, toNode, { x: message.toX, y: message.toY }, mods);
    }
    const destination = targets[message.toIndex];
    if (!destination?.isConnected || !visible(destination)) {
      return { error: "The destination is not in view. Scroll so both controls are visible, then inspect again." };
    }
    const box = destination.getBoundingClientRect();
    const point = { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) };
    const toNode = scopeOf(destination).elementFromPoint(point.x, point.y) ?? destination;
    return performDrag(arrival.node, arrival.point, toNode, point, mods);
  }

  function selectText(element) {
    if (credentialField(element)) return { error: "Complete sign-in directly in Firefox." };
    if (typeof element.select === "function" && textControl(element)) element.select();
    else windowOf(element).getSelection?.()?.selectAllChildren(element);
    return { message: "Selected the text." };
  }

  function decode(data) {
    const binary = atob(data);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  }

  function fileInputFor(element) {
    if (isA(element, "HTMLInputElement") && element.type === "file") return element;
    const label = element.closest?.("label");
    if (label?.control?.type === "file") return label.control;
    for (let parent = element, depth = 0; parent && depth < 4; parent = parent.parentElement, depth += 1) {
      const inputs = parent.querySelectorAll?.("input[type=file]") ?? [];
      if (inputs.length === 1) return inputs[0];
    }
    return undefined;
  }

  function uploadFiles(element, files) {
    const input = fileInputFor(element);
    if (!input || input.disabled) return { error: "This control is not a file input, and no single file input is next to it." };
    if (files.length > 1 && !input.multiple) return { error: "This file input accepts one file." };
    const win = windowOf(input);
    const transfer = new win.DataTransfer();
    for (const file of files) transfer.items.add(new win.File([decode(file.data)], file.name, { type: file.type || "application/octet-stream" }));
    input.files = transfer.files;
    input.dispatchEvent(new win.Event("input", { bubbles: true, composed: true }));
    input.dispatchEvent(new win.Event("change", { bubbles: true }));
    return { message: `Attached ${files.length} file${files.length === 1 ? "" : "s"}: ${files.map((file) => file.name).join(", ")}.` };
  }

  const refActions = {
    "page.click": (target, mods) => pointerAction(target, "click", mods),
    "page.dblclick": (target, mods) => pointerAction(target, "dblclick", mods),
    "page.rightclick": (target, mods) => pointerAction(target, "rightclick", mods),
    "page.hover": (target, mods) => pointerAction(target, "hover", mods),
    "page.selectText": async (target) => selectText(target),
    "page.scrollTo": async (target) => {
      target.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
      return { message: "Scrolled the control into view." };
    }
  };

  async function handle(message) {
    const { action } = message;
    if (action === "page.inspect") return inspect(message);
    if (action === "page.read") return readPage(message);
    if (action === "page.find") return findControls(message);
    if (action === "page.metrics") return metrics(message);
    if (action.startsWith("console.")) return consoleAction(message);
    if (action === "page.drag" && message.index !== undefined &&
        (message.snapshot !== snapshot || !targets[message.index]?.isConnected || !rendered(targets[message.index]))) {
      return { error: "That element is no longer available. Inspect the page again." };
    }
    if (action === "page.drag") return dragAction(message);
    if (action in refActions || action === "page.fill" || action === "page.upload" || (action === "page.type" && message.index !== undefined)) {
      const target = targets[message.index];
      if (message.snapshot !== snapshot || !target?.isConnected || !rendered(target) ||
          target.matches(":disabled,[aria-disabled=true]")) {
        return { error: "That element is no longer available. Inspect the page again." };
      }
      if (action === "page.fill") return fill(target, message.value);
      if (action === "page.upload") return uploadFiles(target, message.files);
      if (action === "page.type") return typeInto(target, message.text, message.clear);
      return refActions[action](target, modifiers(message.modifiers));
    }
    if (action === "page.type") return typeInto(undefined, message.text, message.clear);
    if (action === "page.key") return pressKey(message.key, message.modifiers);
    if (action === "page.clickAt") {
      const node = document.elementFromPoint(message.x, message.y);
      if (!node) return { error: "Nothing is at that position in the visible page." };
      const point = { x: message.x, y: message.y };
      await travel(point, node, node, {});
      await press(node, point);
      return { message: `Clicked ${describeNode(node)}.` };
    }
    if (action === "page.scroll") {
      if (!scrollBy(message.direction, message.amount)) return { error: "This page has no scrollable document." };
      return { message: "Scrolled.", ...pageState() };
    }
    if (action === "page.wait") return wait(message);
    return { error: "Unsupported page action." };
  }

  browser.runtime.onMessage.addListener((message, sender) => {
    if (sender.id !== browser.runtime.id || message?.channel !== "browser-desk-page") return false;
    if (location.href !== message.expectedUrl) {
      return Promise.resolve({ error: "The tab navigated. Inspect the page and try again." });
    }
    return handle(message).catch((error) => ({ error: `The page action failed: ${String(error?.message || error).slice(0, 160)}` }));
  });
})();
