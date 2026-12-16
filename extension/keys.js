// Key and pointer-path helpers shared with page.js (loaded first as a classic script).
(() => {
  if (globalThis.browserDeskKeys) return;
  const NAMED = ["Enter", "Tab", "Escape", "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft",
    "ArrowRight", "Home", "End", "PageUp", "PageDown"];

  // Describes a key name or a single typed character as KeyboardEvent key/code values.
  function keyInfo(name) {
    if (typeof name !== "string") return null;
    if (name === "Space") name = " ";
    if (NAMED.includes(name)) return { key: name, code: name, printable: false };
    const chars = Array.from(name);
    if (chars.length !== 1 || /[\u0000-\u001f\u007f]/.test(name)) return null;
    const upper = name.toUpperCase();
    let code = "";
    if (/^[a-z]$/i.test(name)) code = `Key${upper}`;
    else if (/^[0-9]$/.test(name)) code = `Digit${name}`;
    else if (name === " ") code = "Space";
    return { key: name, code, printable: true };
  }

  const ease = (t) => (t < 0.5 ? 2 * t * t : 1 - ((-2 * t + 2) ** 2) / 2);

  // Evenly timed, eased straight-line path from one point to another.
  function pathPoints(from, to, steps) {
    const points = [];
    for (let step = 1; step <= steps; step += 1) {
      const t = ease(step / steps);
      points.push({ x: Math.round(from.x + (to.x - from.x) * t), y: Math.round(from.y + (to.y - from.y) * t) });
    }
    return points;
  }

  globalThis.browserDeskKeys = Object.freeze({ NAMED, keyInfo, pathPoints });
})();
