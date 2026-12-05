// Time-Travel board history: the timeline bar under the canvas.
// Versions are stored on the server (never inside the live board), so they cost the live canvas nothing.
const $ = (id) => document.getElementById(id);
const clock = (t) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

export function createHistory({ apiBase, room, me, toast, hooks }) {
  const bar = $("timeline");
  const range = $("tl-range");
  const strip = $("tl-strip");
  const info = $("tl-info");
  const compare = $("tl-compare");
  let versions = [];
  let selId = null;
  let poll = null;
  const cache = new Map();

  async function api(path, opt) {
    const r = await fetch(apiBase + "/api/rooms/" + encodeURIComponent(room) + path, Object.assign({ cache: "no-store" }, opt || {}));
    if (!r.ok) throw new Error("HTTP " + r.status);
    return r.json();
  }

  async function loadState(id) {
    if (cache.has(id)) return cache.get(id);
    const d = await api("/history/" + id);
    cache.set(id, d.state);
    if (cache.size > 10) cache.delete(cache.keys().next().value);
    return d.state;
  }

  const authorsText = (v) => v.authors.map((a) => a.name).join(" + ");
  const colourOf = (v) => (v.authors.length > 1 ? "linear-gradient(90deg," + v.authors.map((a) => a.color).join(",") + ")" : v.authors[0].color);

  function draw() {
    strip.textContent = "";
    versions.forEach(function (v, i) {
      const b = document.createElement("button");
      b.className = "tl-bar" + (v.id === selId ? " on" : "");
      b.style.background = colourOf(v);
      b.title = "#" + v.n + "  " + clock(v.time) + "  " + authorsText(v) + ": " + v.label;
      b.addEventListener("click", function () {
        range.value = i;
        select(i);
      });
      strip.append(b);
    });
    range.max = versions.length;
    if (!selId) range.value = versions.length;

    const keep = compare.value;
    compare.textContent = "";
    const none = document.createElement("option");
    none.value = "";
    none.textContent = "none";
    compare.append(none);
    versions.forEach(function (v) {
      const o = document.createElement("option");
      o.value = v.id;
      o.textContent = "#" + v.n + " " + clock(v.time);
      compare.append(o);
    });
    compare.value = keep;
    if (!selId) info.textContent = versions.length ? versions.length + " versions saved. Drag the slider left to see the board in the past." : "No versions yet. Make a change and it appears here.";
  }

  async function refresh() {
    try {
      versions = (await api("/history")).versions;
      draw();
    } catch (e) {
      if (!versions.length) info.textContent = "History is kept on the server, and the server is not reachable right now.";
    }
  }

  async function select(i) {
    if (i >= versions.length) return exit();
    const v = versions[i];
    selId = v.id;
    try {
      const state = await loadState(v.id);
      const base = compare.value && compare.value !== v.id ? await loadState(compare.value) : null;
      hooks.showPast(state, base, v);
      $("tl-restore").hidden = false;
      $("tl-live").hidden = false;
      info.textContent = "Version #" + v.n + " at " + clock(v.time) + " by " + authorsText(v) + ": " + v.label + (base ? " (compared with #" + versions.find((x) => x.id === compare.value).n + ")" : "");
      strip.querySelectorAll(".tl-bar").forEach((b, n) => b.classList.toggle("on", n === i));
    } catch (e) {
      toast(["Could not load that version from the server."]);
    }
  }

  function exit() {
    selId = null;
    hooks.exitPast();
    $("tl-restore").hidden = true;
    $("tl-live").hidden = true;
    draw();
  }

  range.addEventListener("input", () => select(Number(range.value)));
  compare.addEventListener("change", function () {
    if (selId) select(versions.findIndex((v) => v.id === selId));
  });
  $("tl-live").addEventListener("click", exit);

  $("tl-restore").addEventListener("click", async function () {
    const v = versions.find((x) => x.id === selId);
    if (!v) return;
    if (!confirm("Restore the board to version #" + v.n + "?\nThis adds a NEW version. Nothing in the history is deleted.")) return;
    try {
      await api("/history/" + v.id + "/restore", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ by: me.name }) });
      exit();
      toast(["Restored the board to version #" + v.n + ". It is saved as a new version, and the old ones are kept."], me.color);
      setTimeout(refresh, 2500);
    } catch (e) {
      toast(["Restore failed. Is the server reachable?"]);
    }
  });

  // the History button opens and closes the bar (polling only while it is open)
  $("history-btn").addEventListener("click", function () {
    const opening = bar.hidden;
    bar.hidden = !opening;
    clearInterval(poll);
    if (opening) {
      refresh();
      poll = setInterval(refresh, 3000);
    } else if (selId) exit();
  });
}
