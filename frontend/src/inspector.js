// Semantic Conflict Detector panel (the Inspector).
// Conflicts come from the server API. If the server cannot be reached, they are computed here.
import { enrichConflicts } from "./conflicts.js";

const $ = (id) => document.getElementById(id);
const FIELD = { position: "position", size: "size", color: "colour", text: "text", deleted: "existence" };

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text; // textContent: shared data is never run as HTML
  return node;
}

function show(field, value) {
  if (value === null || value === undefined) return "-";
  if (field === "position") return "(" + value[0] + ", " + value[1] + ")";
  if (field === "size") return value[0] + " x " + value[1];
  if (field === "color") return "#" + Number(value).toString(16).padStart(6, "0");
  return '"' + value + '"';
}

const clock = (t) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

function who(entry) {
  const row = el("div", "who");
  const dot = el("span", "dot");
  dot.style.background = entry.color;
  row.append(dot, el("b", "", entry.name), el("span", "tag " + (entry.offline ? "off" : "on"), entry.offline ? "offline" : "online"), el("span", "time", clock(entry.time)));
  return row;
}

export function createInspector({ doc, log, items, room, apiBase, me, toast, highlight, focus, localResolve }) {
  const panel = $("inspector");
  const list = $("inspector-list");
  const note = $("inspector-note");
  const button = $("inspect");
  const resMap = doc.getMap("resolutions");
  let tab = "conflicts";
  let open = false;
  let conflicts = [];
  let source = "local";
  let timer = null;

  function localCurrent(target, field) {
    const d = items.get(target);
    if (!d) return undefined;
    if (field === "position") return [d.get("x"), d.get("y")];
    if (field === "size") return [d.get("w"), d.get("h")];
    if (field === "color") return d.get("color");
    if (field === "text") return d.get("text").toString();
    return "exists";
  }
  const localList = () => enrichConflicts(log.toArray(), localCurrent, resMap.toJSON());

  function updateBadge() {
    const n = localList().filter((c) => c.status !== "resolved").length;
    button.textContent = "Inspector" + (n ? " (" + n + ")" : "");
    button.classList.toggle("alert", n > 0);
  }

  // ---------- actions ----------
  async function resolve(c, choice, value) {
    let res;
    try {
      res = await fetch(apiBase + "/api/rooms/" + encodeURIComponent(room) + "/conflicts/resolve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: c.id, choice, value, by: me.name }),
      });
    } catch (err) {
      // the server cannot be reached: apply it here, it syncs when we are online again
      localResolve(c, choice, value);
      toast(["Server not reachable. Applied on this laptop. It will sync when you are online."]);
      return load();
    }
    if (!res.ok) {
      let msg = "The server could not apply that.";
      try { msg = (await res.json()).error || msg; } catch (e) { /* keep default */ }
      toast([msg]);
    } else {
      toast(["Resolved through the server. Everyone now sees the same result."], me.color);
    }
    load();
  }

  function manual(c) {
    const cur = c.current;
    let value = null;
    if (c.field === "position" || c.field === "size") {
      const t = prompt("Enter the new " + FIELD[c.field] + " as two numbers, like 120, 200", Array.isArray(cur) ? cur.join(", ") : "");
      if (t === null) return;
      const n = t.split(/[ ,]+/).map(Number).filter((x) => !Number.isNaN(x));
      if (n.length !== 2) return toast(["Please type two numbers."]);
      value = n;
    } else if (c.field === "color") {
      const t = prompt("Enter a colour like #ff8800", show("color", cur));
      if (t === null) return;
      if (!/^#[0-9a-f]{6}$/i.test(t.trim())) return toast(["Please type a colour like #ff8800."]);
      value = parseInt(t.trim().slice(1), 16);
    } else {
      const t = prompt("Type the final text", typeof cur === "string" ? cur : "");
      if (t === null) return;
      value = t;
    }
    resolve(c, "manual", value);
  }

  // ---------- drawing the panel ----------
  function changeText(e) {
    if (e.field === "deleted") return "deleted it";
    return "Previous: " + show(e.field, e.from) + "   Updated: " + show(e.field, e.to);
  }

  function card(c) {
    const box = el("div", "ccard " + c.status);
    const head = el("div", "chead");
    head.append(el("span", "st " + c.status, c.status), el("h4", "", c.kind === "deleted" ? "Deleted while being edited" : "Both changed the " + FIELD[c.field]));
    box.append(head, el("div", "meta", "Object: " + c.label + "   |   Property: " + FIELD[c.field]));

    [c.a, c.b].forEach(function (e, i) {
      box.append(who(e), el("div", "val", (i === 0 ? "A: " : "B: ") + changeText(e)));
    });

    if (c.current === undefined) box.append(el("div", "result", "The object no longer exists on the board."));
    else if (c.kind !== "deleted") box.append(el("div", "result", "On the board now: " + show(c.field, c.current)));

    if (c.status === "resolved") {
      const r = c.resolution;
      box.append(el("div", "result ok", r ? "Resolved by " + r.by + " (" + r.choice + ") at " + clock(r.time) : "Settled: someone changed it again after seeing both versions."));
    }

    const row = el("div", "row");
    const add = (label, fn) => {
      const b = el("button", "ibtn", label);
      b.addEventListener("click", fn);
      row.append(b);
    };
    if (c.kind === "deleted") {
      const del = c.a.field === "deleted" ? c.a : c.b;
      if (c.current === undefined && del.snapshot) add("Restore item (with the edit)", () => resolve(c, "restore"));
      add("Keep it deleted", () => resolve(c, "keep-deleted"));
    } else if (c.current !== undefined) {
      add("Keep " + c.a.name + "'s change", () => resolve(c, "a"));
      add("Keep " + c.b.name + "'s change", () => resolve(c, "b"));
      add("Resolve manually", () => manual(c));
    }
    if (c.current !== undefined) add("Show on board", () => focus(c.target));
    box.append(row);
    box.addEventListener("mouseenter", () => c.current !== undefined && highlight(c.target));
    return box;
  }

  function activityRow(e) {
    const box = el("div", "ccard");
    const what =
      e.field === "created" ? "added " + e.label :
      e.field === "deleted" ? "deleted " + e.label :
      "changed the " + FIELD[e.field] + " of " + e.label;
    box.append(who(e), el("div", "val", (e.undo ? e.undo + ": " : "") + what));
    if (e.field !== "created" && e.field !== "deleted") box.append(el("div", "val", "Previous: " + show(e.field, e.from) + "   Updated: " + show(e.field, e.to)));
    return box;
  }

  function render() {
    document.querySelectorAll("#inspector .tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === tab));
    list.textContent = "";
    if (tab === "conflicts") {
      note.textContent = source === "server" ? "Live from the server conflict API." : "Server not reachable. Computed on this laptop.";
      if (!conflicts.length) list.append(el("p", "empty", "No conflicts yet. Go offline in two browsers and change the same object."));
      conflicts.forEach((c) => list.append(card(c)));
    } else {
      note.textContent = "Every change made in this room (latest 100).";
      const entries = log.toArray().slice().sort((a, b) => b.time - a.time).slice(0, 100);
      if (!entries.length) list.append(el("p", "empty", "No changes yet."));
      entries.forEach((e) => list.append(activityRow(e)));
    }
  }

  async function load() {
    if (tab === "conflicts") {
      try {
        const r = await fetch(apiBase + "/api/rooms/" + encodeURIComponent(room) + "/conflicts", { cache: "no-store" });
        if (!r.ok) throw new Error("bad");
        conflicts = (await r.json()).conflicts;
        source = "server";
      } catch (e) {
        conflicts = localList();
        source = "local";
      }
    }
    render();
  }

  // update by itself when new conflicts appear
  function schedule() {
    if (timer) return;
    timer = setTimeout(function () {
      timer = null;
      updateBadge();
      if (open) load();
    }, 500);
  }
  log.observe(schedule);
  resMap.observe(schedule);
  items.observeDeep(() => open && schedule());

  button.addEventListener("click", function () {
    open = !open;
    panel.classList.toggle("open", open);
    if (open) load();
  });
  $("inspector-close").addEventListener("click", function () {
    open = false;
    panel.classList.remove("open");
  });
  document.querySelectorAll("#inspector .tab").forEach((t) =>
    t.addEventListener("click", function () {
      tab = t.dataset.tab;
      load();
    })
  );
  updateBadge();
}
