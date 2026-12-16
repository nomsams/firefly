// Reading mode and element ranking. Pure functions: they only touch the nodes they are given,
// so they can be tested without a browser. page.js supplies the real document.
(() => {
  if (globalThis.browserDeskReader) return;

  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "CANVAS", "IFRAME", "LINK", "META",
    "INPUT", "BUTTON", "SELECT", "TEXTAREA", "OPTION", "DATALIST", "AUDIO", "VIDEO", "OBJECT", "EMBED"]);
  const CHROME = new Set(["NAV", "ASIDE", "FOOTER"]);
  const CHROME_ROLES = new Set(["navigation", "banner", "contentinfo", "complementary"]);
  const CONTENT = new Set(["ARTICLE", "MAIN", "SECTION"]);
  const BLOCK = new Set(["P", "DIV", "SECTION", "ARTICLE", "MAIN", "UL", "OL", "DL", "DT", "DD", "FIGURE", "FIGCAPTION",
    "FORM", "FIELDSET", "ADDRESS", "DETAILS", "SUMMARY", "HEADER", "CENTER", "BODY", "HTML"]);
  const MAX_NODES = 25000;
  const MAX_TEXT = 1000000;
  const MAX_OUTLINE = 60;
  const ENDS_LIST = /^\s*(?:-|\d+\.) /;

  const clean = (value) => value.replace(/[ \t\f\v\u00a0]+/g, " ").replace(/ *\n */g, "\n").trim();
  const oneLine = (value) => clean(value).replace(/\s+/g, " ");

  // Chooses where the page's real content lives: <main>, a lone <article>, else the whole body.
  function pickRoot(doc) {
    const main = doc.querySelector?.("main, [role=main]");
    if (main) return main;
    const articles = doc.querySelectorAll?.("article") ?? [];
    if (articles.length === 1) return articles[0];
    return doc.body ?? doc.documentElement;
  }

  function readText(root, options = {}) {
    const visible = options.visible ?? (() => true);
    const blocks = [];
    let buf = "";
    let bullet = null;
    let nodes = 0;
    let length = 0;

    const push = (text, extra = {}) => {
      if (!text || length > MAX_TEXT) return;
      const previous = blocks[blocks.length - 1];
      if (previous && previous.text === text && !extra.heading) return;
      blocks.push({ text, ...extra });
      length += text.length + 2;
    };
    const flush = () => {
      const text = clean(buf);
      buf = "";
      if (text) push((bullet ?? "") + text);
      if (text) bullet = null;
    };
    const inline = (node, state) => {
      const saved = buf;
      buf = "";
      walkChildren(node, state);
      const text = oneLine(buf);
      buf = saved;
      return text;
    };
    const children = (node) => {
      if (node.shadowRoot) return [...node.shadowRoot.childNodes];
      if (node.tagName === "SLOT" && typeof node.assignedNodes === "function") {
        const assigned = node.assignedNodes({ flatten: true });
        if (assigned.length) return [...assigned];
      }
      return [...(node.childNodes ?? [])];
    };
    const walkChildren = (node, state) => {
      for (const child of children(node)) walk(child, state);
    };

    function chromeNode(tag, role, state) {
      if (CHROME.has(tag) || (role && CHROME_ROLES.has(role) && tag !== "BODY" && tag !== "MAIN")) return true;
      if (tag === "HEADER" && state.content === 0) return true;
      return false;
    }

    function walk(node, state) {
      if (nodes++ > MAX_NODES || length > MAX_TEXT) return;
      if (node.nodeType === 3) {
        buf += node.nodeValue ?? "";
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = String(node.tagName).toUpperCase();
      if (SKIP.has(tag) || node.hidden || node.getAttribute?.("aria-hidden") === "true") return;
      const role = node.getAttribute?.("role") ?? "";
      if (node !== root && chromeNode(tag, role, state)) return;
      if (!visible(node)) return;
      const inner = CONTENT.has(tag) ? { ...state, content: state.content + 1 } : state;

      const level = /^H[1-6]$/.test(tag) ? Number(tag[1]) : role === "heading" ? Math.min(6, Math.max(1, Number(node.getAttribute("aria-level")) || 2)) : 0;
      if (level) {
        flush();
        const title = inline(node, inner);
        if (title) push(`${"#".repeat(level)} ${title}`, { heading: level, title: title.slice(0, 80) });
        return;
      }
      switch (tag) {
        case "BR":
          buf += "\n";
          return;
        case "HR":
          flush();
          push("---");
          return;
        case "A": {
          const href = node.href || node.getAttribute?.("href") || "";
          const label = inline(node, inner);
          if (!label) return;
          const usable = /^https?:\/\//i.test(href) && !href.startsWith(options.pageUrl ? `${options.pageUrl}#` : "\u0000");
          buf += usable ? `[${label}](${href.slice(0, 200)})` : label;
          return;
        }
        case "CODE":
        case "KBD":
        case "SAMP": {
          const text = node.textContent ?? "";
          buf += text.includes("\n") || text.includes("`") ? text : `\`${text}\``;
          return;
        }
        case "PRE":
          flush();
          push(`\`\`\`\n${(node.textContent ?? "").replace(/\s+$/, "").slice(0, 4000)}\n\`\`\``, { raw: true });
          return;
        case "UL":
        case "OL": {
          flush();
          const list = { ordered: tag === "OL", count: 0, depth: state.list ? state.list.depth + 1 : 0 };
          walkChildren(node, { ...inner, list });
          flush();
          return;
        }
        case "LI": {
          flush();
          const list = state.list ?? { ordered: false, count: 0, depth: 0 };
          list.count += 1;
          bullet = `${"  ".repeat(list.depth)}${list.ordered ? `${list.count}. ` : "- "}`;
          walkChildren(node, inner);
          flush();
          bullet = null;
          return;
        }
        case "BLOCKQUOTE":
          flush();
          bullet = "> ";
          walkChildren(node, inner);
          flush();
          bullet = null;
          return;
        case "TABLE":
          flush();
          walkChildren(node, inner);
          flush();
          return;
        case "TR": {
          flush();
          const cells = children(node).filter((cell) => ["TD", "TH"].includes(String(cell.tagName).toUpperCase()))
            .map((cell) => inline(cell, inner));
          if (cells.some(Boolean)) push(`| ${cells.join(" | ")} |`);
          return;
        }
        default:
      }
      if (BLOCK.has(tag) || tag === "TBODY" || tag === "THEAD" || tag === "TFOOT" || tag === "CAPTION") {
        flush();
        walkChildren(node, inner);
        flush();
        return;
      }
      walkChildren(node, inner);
    }

    walk(root, { content: CONTENT.has(String(root.tagName).toUpperCase()) ? 1 : 0, list: undefined });
    flush();

    let text = "";
    const outline = [];
    for (const [index, block] of blocks.entries()) {
      const previous = blocks[index - 1];
      if (previous) text += (ENDS_LIST.test(previous.text) && ENDS_LIST.test(block.text)) ||
        (previous.text.startsWith("| ") && block.text.startsWith("| ")) ? "\n" : "\n\n";
      if (block.heading && outline.length < MAX_OUTLINE) outline.push({ level: block.heading, text: block.title, offset: text.length });
      text += block.text;
    }
    return { text, outline };
  }

  // Returns one page of the text, ending on a line break when possible.
  function slicePage(result, { offset = 0, maxChars = 12000, section } = {}) {
    const { text, outline } = result;
    let start = Math.min(offset, text.length);
    let note;
    if (section) {
      const wanted = section.toLowerCase();
      const found = outline.find((entry) => entry.text.toLowerCase().includes(wanted));
      if (found) start = found.offset;
      else note = `No heading contains "${section}"; showing from offset ${start}.`;
    }
    let end = Math.min(text.length, start + maxChars);
    if (end < text.length) {
      const cut = text.lastIndexOf("\n", end);
      if (cut > start + maxChars / 2) end = cut;
    }
    return {
      text: text.slice(start, end), offset: start, nextOffset: end < text.length ? end : null,
      length: text.length, outline, ...(note ? { note } : {})
    };
  }

  // ---- Finding controls by description ----------------------------------------

  const ROLE_WORDS = new Set(["button", "link", "field", "input", "box", "textbox", "checkbox", "radio", "tab", "menu",
    "menuitem", "dropdown", "select", "switch", "toggle", "option", "icon"]);
  const STOP_WORDS = new Set(["the", "a", "an", "to", "for", "of", "on", "in", "with", "and", "or", "that", "this", "my"]);

  function matchesRole(item, role) {
    const own = (item.role || "").toLowerCase();
    switch (role) {
      case "button": return own === "button" || (item.tag === "button") || (item.tag === "input" && /^(button|submit|reset|image)$/.test(item.type));
      case "link": return own === "link" || item.tag === "a";
      case "textbox": return item.kind === "text";
      case "checkbox": return own === "checkbox" || (item.tag === "input" && item.type === "checkbox");
      case "radio": return own === "radio" || (item.tag === "input" && item.type === "radio");
      case "select": return item.kind === "select" || own === "combobox";
      case "tab": return own === "tab";
      case "menuitem": return own === "menuitem";
      case "option": return own === "option";
      case "switch": return own === "switch";
      default: return true;
    }
  }

  function rank(items, query, role, limit = 20) {
    const tokens = query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    const required = tokens.filter((token) => !ROLE_WORDS.has(token) && !STOP_WORDS.has(token));
    const wholeQuery = tokens.join(" ");
    const scored = [];
    for (const [order, item] of items.entries()) {
      if (role && !matchesRole(item, role)) continue;
      const label = (item.label || "").toLowerCase();
      const others = [item.role, item.name, item.placeholder, item.title, item.href, item.context, item.value, item.type]
        .filter(Boolean).join(" ").toLowerCase();
      let score = 0;
      let matched = 0;
      for (const token of required) {
        if (label.includes(token)) {
          score += new RegExp(`(^|[^\\p{L}\\p{N}])${token}([^\\p{L}\\p{N}]|$)`, "u").test(label) ? 5 : 3;
          matched += 1;
        } else if (others.includes(token)) {
          score += 2;
          matched += 1;
        }
      }
      if (!required.length) score += 1;
      if (label && label === wholeQuery) score += 10;
      if (!required.length ? !role : matched === 0) continue;
      scored.push({ item, score, matched, order });
    }
    const full = scored.filter((entry) => entry.matched === required.length);
    const pool = full.length ? full : scored;
    pool.sort((a, b) => b.score - a.score || a.order - b.order);
    return pool.slice(0, limit).map((entry) => entry.item);
  }

  globalThis.browserDeskReader = { pickRoot, readText, slicePage, rank, matchesRole };
})();
