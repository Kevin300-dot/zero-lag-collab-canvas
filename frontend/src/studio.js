import { Application, Container, Graphics, Text } from "pixi.js";
import * as Y from "yjs";
import { WebsocketProvider } from "y-websocket";
import { IndexeddbPersistence } from "y-indexeddb";
import { seenFrom, findConflicts } from "./conflicts.js";
import { createHealth } from "./health.js";
import { WriteBatcher } from "./syncTools.js";

// =====================================================
// 0. Settings and small helpers
// =====================================================
const $ = (id) => document.getElementById(id);
const PALETTE = ["#1b1b1f", "#7c5cff", "#ff4d6d", "#22c55e", "#2f80ff", "#ffb020", "#ffd84d", "#ffffff"];
const USER_COLORS = ["#7c5cff", "#ff4d6d", "#22a06b", "#2f80ff", "#e08a00", "#c026d3", "#0e9aa7", "#d9480f"];
const SIZES = {
  note: { w: 170, h: 110 },
  text: { w: 180, h: 44 },
  rect: { w: 160, h: 100 },
  ellipse: { w: 160, h: 110 },
  diamond: { w: 170, h: 120 },
  triangle: { w: 170, h: 140 },
  star: { w: 150, h: 150 },
};
const SHAPE_TOOLS = ["note", "text", "rect", "ellipse", "diamond", "triangle", "star"];
const HINTS = {
  select: "",
  note: "Click on the board to place a sticky note",
  text: "Click on the board to place text",
  rect: "Click on the board to place a box",
  ellipse: "Click on the board to place a circle",
  diamond: "Click on the board to place a diamond",
  triangle: "Click on the board to place a triangle",
  star: "Click on the board to place a star",
  connect: "Click the FIRST shape, then click the SECOND shape",
  pen: "Drag on the board to draw",
  eraser: "Drag over a drawing or a connector line to erase it",
};

const hex = (s) => parseInt(s.slice(1), 16);

function uniqueId(prefix) {
  return prefix + "-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function tiltFor(id) {
  let sum = 0;
  for (let i = 0; i < id.length; i++) sum += id.charCodeAt(i);
  return ((sum % 7) - 3) * 0.015;
}

// black or white text, whichever is readable on this colour
function ink(c) {
  const r = (c >> 16) & 255, g = (c >> 8) & 255, b = c & 255;
  return (r * 299 + g * 587 + b * 114) / 1000 > 140 ? 0x1b1b1f : 0xffffff;
}

function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1, dy = y2 - y1;
  const len = dx * dx + dy * dy;
  let t = len ? ((px - x1) * dx + (py - y1) * dy) / len : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

// =====================================================
// 0b. Join screen: the user types a nickname and picks a colour
// =====================================================
function askProfile(prefill) {
  return new Promise(function (resolve) {
    const overlay = $("join");
    const input = $("nick");
    const box = $("join-colors");
    let color = localStorage.getItem("syncspace-color") || USER_COLORS[Math.floor(Math.random() * USER_COLORS.length)];
    input.value = prefill || "";
    input.classList.remove("bad");

    function paint() {
      box.innerHTML = "";
      USER_COLORS.forEach(function (c) {
        const b = document.createElement("button");
        b.className = "swatch" + (c === color ? " active" : "");
        b.style.background = c;
        b.addEventListener("click", function () {
          color = c;
          paint();
        });
        box.appendChild(b);
      });
    }
    paint();

    function go() {
      const name = input.value.trim().slice(0, 20);
      if (!name) {
        input.classList.add("bad");
        input.focus();
        return;
      }
      localStorage.setItem("syncspace-name", name);
      localStorage.setItem("syncspace-color", color);
      overlay.hidden = true;
      $("join-go").onclick = null;
      input.onkeydown = null;
      resolve({ name, color });
    }
    $("join-go").onclick = go;
    input.onkeydown = (e) => {
      if (e.key === "Enter") go();
    };
    overlay.hidden = false;
    input.focus();
  });
}

const me = await askProfile();

// =====================================================
// 1. Room, shared data, saving, and the real network
// =====================================================
const params = new URLSearchParams(location.search);
let room = params.get("room");
if (!room) {
  room = Math.random().toString(36).slice(2, 8);
  params.set("room", room);
  window.history.replaceState(null, "", "?" + params.toString());
}
$("room-id").textContent = room;
const workspaceId = `SYNC_${room.toUpperCase()}`;
const userStorageKey = `syncspace-user-id:${room}`;
let userId = localStorage.getItem(userStorageKey);
if (!userId) {
  userId = `SS_${globalThis.crypto?.randomUUID?.() || uniqueId("user")}`;
  localStorage.setItem(userStorageKey, userId);
}
let health = null;

const doc = new Y.Doc(); // normal garbage collection keeps the board small and fast
const sessionId = `YWS_${doc.clientID}`;
const items = doc.getMap("items");
const strokes = doc.getMap("strokes");
const conns = doc.getMap("connectors");
const log = doc.getArray("log"); // who changed what (never undone)
const settings = doc.getMap("settings"); // board colour

// Per-user Undo: only changes made by THIS user (origin LOCAL) are tracked
const LOCAL = {};
const undo = new Y.UndoManager([items, strokes, conns], {
  trackedOrigins: new Set([LOCAL]),
  captureTimeout: 100000, // we group actions ourselves with stopCapturing()
});

function updateUndoButtons() {
  $("undo").disabled = undo.undoStack.length === 0;
  $("redo").disabled = undo.redoStack.length === 0;
}
undo.on("stack-item-added", updateUndoButtons);
undo.on("stack-item-popped", updateUndoButtons);
undo.on("stack-cleared", updateUndoButtons);
updateUndoButtons();

// Automatic saving in this browser (works even when offline or after a refresh)
const idb = new IndexeddbPersistence("syncspace-" + room, doc);

const wsUrl = (location.protocol === "https:" ? "wss://" : "ws://") + (import.meta.env.DEV ? location.hostname + ":1234" : location.host);
// disableBc: tabs must sync through the server only, so "offline" is truly offline
const provider = new WebsocketProvider(wsUrl, room, doc, { disableBc: true });
const awareness = provider.awareness;

async function ensureBackendMembership() {
  const response = await fetch("/api/workspaces/join", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ workspaceId, userId, displayName: me.name, role: "editor" }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Workspace registration failed (${response.status})`);
  return data;
}

awareness.setLocalStateField("user", { id: userId, name: me.name, color: me.color });

$("rename").addEventListener("click", async function () {
  const p = await askProfile(me.name);
  me.name = p.name;
  me.color = p.color;
  awareness.setLocalStateField("user", { id: userId, name: me.name, color: me.color });
});

// =====================================================
// 2. Connection status: Online / Offline / Reconnecting / Syncing
// =====================================================
let manualOffline = false;
let wasOffline = false;
let mergeUntil = 0;
let flashCount = 0;
const flashes = new Map(); // item id -> time it was merged in
function flash(id) {
  if (!flashes.has(id)) flashCount++;
  flashes.set(id, performance.now());
}

function connectionState() {
  if (manualOffline || !navigator.onLine) return "offline";
  if (provider.wsconnected) return provider.synced ? "online" : "syncing";
  return "reconnecting";
}

function showStatus() {
  const state = connectionState();
  if (state === "offline") wasOffline = true;
  const words = { online: "Online", offline: "Offline", syncing: "Syncing...", reconnecting: "Reconnecting..." };
  $("status").textContent = words[state];
  $("status").className = "pill badge " + state;
  $("toggle-net").textContent = manualOffline ? "Go online" : "Go offline";
}

provider.on("status", showStatus);
provider.on("sync", showStatus);
provider.on("sync", function (isSynced) {
  if (!isSynced || !wasOffline) return;
  wasOffline = false;
  mergeUntil = performance.now() + 3000;
  flashCount = 0;
  setTimeout(function () {
    toast(["Back online. ", { b: flashCount + " item(s)" }, " changed by teammates while you were away were merged in (green glow)."]);
  }, 1500);
});
window.addEventListener("online", function () {
  if (!manualOffline) provider.connect();
  showStatus();
});
window.addEventListener("offline", function () {
  provider.disconnect();
  showStatus();
});
setInterval(showStatus, 700);

$("toggle-net").addEventListener("click", function () {
  manualOffline = !manualOffline;
  if (manualOffline) provider.disconnect();
  else provider.connect();
  showStatus();
});

function copyFallback(text) {
  const t = document.createElement("textarea");
  t.value = text;
  t.style.position = "fixed";
  t.style.opacity = "0";
  document.body.appendChild(t);
  t.focus();
  t.select();
  let ok = false;
  try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
  t.remove();
  return ok;
}

$("copy").addEventListener("click", async function () {
  let ok = false;
  if (navigator.clipboard && window.isSecureContext) {
    try { await navigator.clipboard.writeText(location.href); ok = true; } catch (e) { ok = false; }
  }
  if (!ok) ok = copyFallback(location.href);
  if (ok) {
    $("copy").textContent = "Copied!";
    setTimeout(() => ($("copy").textContent = "Copy link"), 1200);
  } else {
    prompt("Copy this link (Ctrl + C):", location.href);
  }
});

// =====================================================
// 3. Toasts (small popups)
// =====================================================
function toast(parts, color) {
  const box = document.createElement("div");
  box.className = "toast";
  if (color) box.style.borderLeftColor = color;
  parts.forEach(function (p) {
    if (typeof p === "string") box.append(document.createTextNode(p));
    else {
      const b = document.createElement("b");
      b.textContent = p.b;
      box.append(b);
    }
  });
  $("toasts").appendChild(box);
  setTimeout(() => box.remove(), 7000);
}

// =====================================================
// 4. Data helpers
// =====================================================
function run(fn) {
  undo.stopCapturing();
  doc.transact(fn, LOCAL);
  undo.stopCapturing();
}

function snapshotOf(id) {
  const d = items.get(id);
  if (!d || !d.get("type")) return null;
  return {
    type: d.get("type"),
    position: [d.get("x"), d.get("y")],
    size: [d.get("w"), d.get("h")],
    color: d.get("color"),
    text: d.get("text").toString(),
    links: [...conns.entries()].filter(([, l]) => l.get("from") === id || l.get("to") === id).map(([k, l]) => [k, l.get("from"), l.get("to")]),
  };
}

const labelOf = (s) => s.type + (s.text ? ' "' + s.text.slice(0, 24) + '"' : "");

function describe(e) {
  if (e.field === "created") return "added " + e.label;
  if (e.field === "deleted") return "deleted " + e.label;
  if (e.field === "position") return "moved " + e.label;
  if (e.field === "size") return "resized " + e.label;
  if (e.field === "color") return "recoloured " + e.label;
  return "edited the text of " + e.label;
}

function beginChange(ids) {
  return {
    seen: seenFrom(log.toArray()),
    offline: connectionState() !== "online",
    before: new Map(ids.map((id) => [id, snapshotOf(id)])),
  };
}

function endChange(change, undoWord) {
  const entries = [];
  let n = seenFrom(log.toArray())[doc.clientID] || 0;
  change.before.forEach(function (old, id) {
    const now = snapshotOf(id);
    const add = (field, from, to, extra) =>
      entries.push({
        id: uniqueId("log"), client: doc.clientID, n: ++n, seen: change.seen,
        name: me.name, color: me.color, offline: change.offline || connectionState() !== "online",
        time: Date.now(), target: id, label: labelOf(now || old), field, from, to,
        undo: undoWord || null, ...extra,
      });
    if (!old && now) add("created", null, null);
    else if (old && !now) add("deleted", null, null, { snapshot: old });
    else if (old && now) {
      for (const field of ["position", "size", "color", "text"]) {
        if (JSON.stringify(old[field]) !== JSON.stringify(now[field])) add(field, old[field], now[field]);
      }
    }
  });
  if (entries.length) {
    log.push(entries);
    // keep the log short, so conflict checking stays fast
    if (log.length > 200) log.delete(0, log.length - 200);
  }
  return entries;
}

function logged(ids, fn) {
  const change = beginChange(ids);
  run(fn);
  endChange(change);
}

// Undo / Redo: only this user's own edits
let viewing = null; // Time-Travel: index being viewed, or null when live

function doHistory(word) {
  if (viewing !== null) return;
  if ((word === "Undo" ? undo.undoStack.length : undo.redoStack.length) === 0) {
    toast(["Nothing to " + word.toLowerCase() + ". " + word + " only affects your own changes."]);
    return;
  }
  const change = beginChange([...new Set([...items.keys(), ...log.toArray().map((e) => e.target)])]);
  undo.stopCapturing();
  word === "Undo" ? undo.undo() : undo.redo();
  const entries = endChange(change, word);
  toast(entries.length ? [word === "Undo" ? "Undid: " : "Redid: ", { b: describe(entries[0]) }] : [word === "Undo" ? "Undid your last change." : "Redid your last change."]);
}

function addItem(id, type, x, y, w, h, color, text) {
  const item = new Y.Map();
  const ytext = new Y.Text();
  item.set("type", type);
  item.set("x", x);
  item.set("y", y);
  item.set("w", w);
  item.set("h", h);
  item.set("color", color);
  item.set("text", ytext);
  items.set(id, item);
  ytext.insert(0, text);
}

function addStroke(id, color, width, pts) {
  const stroke = new Y.Map();
  const points = new Y.Array();
  stroke.set("color", color);
  stroke.set("width", width);
  stroke.set("points", points);
  strokes.set(id, stroke);
  points.push(pts);
  return points;
}

function addConn(id, from, to) {
  const link = new Y.Map();
  link.set("from", from);
  link.set("to", to);
  conns.set(id, link);
}

function applyTextDiff(ytext, newText) {
  const oldText = ytext.toString();
  let start = 0;
  while (start < oldText.length && start < newText.length && oldText[start] === newText[start]) start++;
  let oldEnd = oldText.length, newEnd = newText.length;
  while (oldEnd > start && newEnd > start && oldText[oldEnd - 1] === newText[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  if (oldEnd > start) ytext.delete(start, oldEnd - start);
  if (newEnd > start) ytext.insert(start, newText.slice(start, newEnd));
}

function drawStroke(g, color, width, pts) {
  g.clear();
  if (pts.length < 2) return;
  if (pts.length === 2) {
    g.circle(pts[0], pts[1], width / 2);
    g.fill(color);
    return;
  }
  g.moveTo(pts[0], pts[1]);
  for (let i = 2; i < pts.length; i += 2) g.lineTo(pts[i], pts[i + 1]);
  g.stroke({ width: width, color: color, cap: "round", join: "round" });
}

function shapePath(g, type, w, h, d) {
  if (type === "ellipse") g.ellipse(d + w / 2, d + h / 2, w / 2, h / 2);
  else if (type === "diamond") g.poly([d + w / 2, d, d + w, d + h / 2, d + w / 2, d + h, d, d + h / 2]);
  else if (type === "triangle") g.poly([d + w / 2, d, d + w, d + h, d, d + h]);
  else if (type === "star") {
    const pts = [];
    for (let i = 0; i < 10; i++) {
      const a = -Math.PI / 2 + (i * Math.PI) / 5, r = i % 2 ? 0.45 : 1;
      pts.push(d + w / 2 + (w / 2) * r * Math.cos(a), d + h / 2 + (h / 2) * r * Math.sin(a));
    }
    g.poly(pts);
  }
  else g.roundRect(d, d, w, h, type === "text" ? 4 : 8);
}

function edgePoint(cx, cy, halfW, halfH, tx, ty) {
  const dx = tx - cx, dy = ty - cy;
  if (dx === 0 && dy === 0) return { x: cx, y: cy };
  const scale = 1 / Math.max(Math.abs(dx) / halfW, Math.abs(dy) / halfH);
  return { x: cx + dx * scale, y: cy + dy * scale };
}

// Draw all connectors of a board (live board or a past snapshot) into one Graphics
function renderConnectors(g, itemsMap, connsMap) {
  g.clear();
  connsMap.forEach(function (link) {
    const a = itemsMap.get(link.get("from"));
    const b = itemsMap.get(link.get("to"));
    if (!a || !b || !a.get("type") || !b.get("type")) return;
    const acx = a.get("x") + a.get("w") / 2, acy = a.get("y") + a.get("h") / 2;
    const bcx = b.get("x") + b.get("w") / 2, bcy = b.get("y") + b.get("h") / 2;
    const p1 = edgePoint(acx, acy, a.get("w") / 2 + 4, a.get("h") / 2 + 4, bcx, bcy);
    const p2 = edgePoint(bcx, bcy, b.get("w") / 2 + 6, b.get("h") / 2 + 6, acx, acy);
    const angle = Math.atan2(p2.y - p1.y, p2.x - p1.x);
    const head = 16;
    g.moveTo(p1.x, p1.y);
    g.lineTo(p2.x, p2.y);
    g.moveTo(p2.x, p2.y);
    g.lineTo(p2.x - head * Math.cos(angle - 0.5), p2.y - head * Math.sin(angle - 0.5));
    g.moveTo(p2.x, p2.y);
    g.lineTo(p2.x - head * Math.cos(angle + 0.5), p2.y - head * Math.sin(angle + 0.5));
    g.stroke({ width: 3, color: 0x1b1b1f, cap: "round", join: "round" });
  });
}

// =====================================================
// 5. Merge toasts: the app tells you when two people disagreed
// =====================================================
const toasted = new Set();
let conflictsReady = false;
const loadedFromServer = { done: false };

function seedConflicts() {
  findConflicts(log.toArray()).forEach((c) => toasted.add(c.id));
}
idb.whenSynced.then(seedConflicts);
provider.on("sync", function (isSynced) {
  if (isSynced && !loadedFromServer.done) {
    loadedFromServer.done = true;
    seedConflicts();
    conflictsReady = true;
  }
});

const FIELD_WORD = { position: "position", size: "size", color: "colour", text: "text" };

function currentValue(target, field) {
  const d = items.get(target);
  if (!d) return undefined;
  if (field === "position") return [d.get("x"), d.get("y")];
  if (field === "size") return [d.get("w"), d.get("h")];
  return d.get(field);
}

log.observe(function (event, tr) {
  if (tr.local || !conflictsReady) return;
  for (const c of findConflicts(log.toArray())) {
    if (c.settled || toasted.has(c.id)) continue;
    toasted.add(c.id);
    const label = c.a.label || c.b.label;
    if (c.kind === "deleted") {
      const del = c.a.field === "deleted" ? c.a : c.b;
      const edit = del === c.a ? c.b : c.a;
      toast([{ b: del.name }, " deleted ", { b: label }, " while ", { b: edit.name }, " was editing it. Delete won. Use Time-Travel to bring it back."], del.color);
    } else if (c.kind === "text") {
      toast([{ b: c.a.name }, " and ", { b: c.b.name }, " both edited the text of ", { b: label }, ". Both edits merged, nothing lost."], c.b.color);
    } else {
      const now = JSON.stringify(currentValue(c.target, c.field));
      const win = [c.a, c.b].find((e) => JSON.stringify(e.to) === now);
      toast([{ b: c.a.name }, " and ", { b: c.b.name }, " both changed the " + FIELD_WORD[c.field] + " of ", { b: label }, ". " + (win ? win.name + "'s version was kept" : "A newer value was kept") + ", the same on every screen."], (win || c.b).color);
    }
  }
});

// =====================================================
// 6. The canvas
// =====================================================
async function createBoard() {
  const holder = $("holder");
  const app = new Application();
  await app.init({ resizeTo: holder, backgroundAlpha: 0, antialias: true });
  holder.insertBefore(app.canvas, holder.firstChild);

  app.stage.eventMode = "static";
  app.stage.hitArea = app.screen;

  const world = new Container();
  const strokeLayer = new Container();
  const connLayer = new Graphics();
  const itemLayer = new Container();
  const presenceLayer = new Graphics();
  world.addChild(strokeLayer, connLayer, itemLayer, presenceLayer);
  const cursorLayer = new Container();
  app.stage.addChild(world, cursorLayer);
  cursorLayer.eventMode = "none";
  presenceLayer.eventMode = "none";

  const views = new Map();
  const strokeViews = new Map();

  let tool = "select";
  let fillColor = "#ffd84d";
  let penColor = "#1b1b1f";
  let penWidth = 4;
  let selectedId = null;
  let connectFrom = null;
  let draggingId = null;
  let resizingId = null;
  let offsetX = 0, offsetY = 0;
  let currentPoints = null;
  // Pen points are combined into one Yjs transaction per interval instead of one per pointer event.
  const penBatcher = new WriteBatcher(function (pts) {
    if (!currentPoints) return;
    doc.transact(() => currentPoints.push(pts.flat()), LOCAL);
  });
  let erasing = false;
  let erasedAny = false;
  let lastX = 0, lastY = 0;
  let panning = false;
  let lastGX = 0, lastGY = 0;
  let hitItem = false;
  let gesture = null;
  let lastSent = 0;
  let following = null;

  health = createHealth({
    doc,
    provider,
    awareness,
    idb,
    apiBase: "",
    workspaceId,
    userId,
    sessionId,
    ensureMembership: ensureBackendMembership,
    getCanvasMetrics: () => ({
      objectCount: items.size + strokes.size + conns.size,
      concurrentUsers: Math.max(1, awareness.getStates().size),
    }),
    toast,
    isOnline: () => connectionState() === "online",
    isManualOffline: () => manualOffline,
  });
  health.setFpsSource(() => app.ticker.FPS);
  health.setBusySource(() => Boolean(draggingId || resizingId || currentPoints || erasing || panning));
  // Reduced/Survival mode: stop drawing items that are off-screen (cheap, local, instant).
  let wasCulling = false, cullFrame = 0;
  function cullViews(on) {
    if (!on) {
      if (wasCulling) { views.forEach((v) => { v.visible = true; }); wasCulling = false; }
      return;
    }
    wasCulling = true;
    const s = world.scale.x, pad = 240;
    const left = -world.x / s - pad, top = -world.y / s - pad;
    const right = (app.screen.width - world.x) / s + pad, bottom = (app.screen.height - world.y) / s + pad;
    views.forEach(function (v, id) {
      const d = items.get(id);
      const w = d ? d.get("w") : 300, h = d ? d.get("h") : 300;
      v.visible = !(v.x + w < left || v.x > right || v.y + h < top || v.y > bottom) || id === draggingId || id === selectedId;
    });
  }
  app.ticker.add(function () {
    if (++cullFrame % 8) return;
    cullViews(health.perf.optimiser && health.perf.level >= 1);
  });
  health.setOnLevel((level) => {
    document.body.dataset.performanceMode = ["normal", "reduced", "survival"][level] || "normal";
  });
  health.setOnPolicy((directives, policy) => {
    document.body.dataset.performanceMode = String(policy.mode || "balanced").toLowerCase().replaceAll("_", "-");
    document.body.classList.toggle("reduce-effects", Boolean(directives.reduce_expensive_canvas_effects || directives.reduce_nonessential_animations));
    health?.paint();
  });

  const pt = (event) => world.toLocal(event.global);
  const setHint = (t) => {
    $("hint").textContent = t;
    $("hint").hidden = !t;
  };

  // ---------- Properties bar ----------
  const swatchBox = $("swatches");
  PALETTE.forEach(function (c) {
    const s = document.createElement("button");
    s.className = "swatch";
    s.style.background = c;
    s.dataset.color = c;
    s.addEventListener("click", function () {
      if (tool === "pen") {
        penColor = c;
      } else {
        fillColor = c;
        if (viewing === null && selectedId && items.has(selectedId)) {
          logged([selectedId], () => items.get(selectedId).set("color", hex(c)));
        }
      }
      showProps();
    });
    swatchBox.appendChild(s);
  });

  document.querySelectorAll(".width").forEach(function (b) {
    b.addEventListener("click", function () {
      penWidth = Number(b.dataset.w);
      showProps();
    });
  });

  function showProps() {
    const current = tool === "pen" ? penColor : fillColor;
    swatchBox.querySelectorAll(".swatch").forEach((s) => s.classList.toggle("active", s.dataset.color === current));
    $("props-label").textContent = tool === "pen" ? "Pen colour" : "Fill / text colour";
    $("widths").style.display = tool === "pen" ? "flex" : "none";
    document.querySelectorAll(".width").forEach((b) => b.classList.toggle("active", Number(b.dataset.w) === penWidth));
  }

  // ---------- Tools ----------
  function setTool(name) {
    tool = name;
    document.querySelectorAll(".tool").forEach((b) => b.classList.toggle("active", b.dataset.tool === name));
    itemLayer.interactiveChildren = name === "select" || name === "connect";
    app.stage.cursor = name === "select" ? "default" : "crosshair";
    connectFrom = null;
    setHint(HINTS[name] || "");
    showProps();
    renderSelection();
  }
  document.querySelectorAll(".tool").forEach((b) => b.addEventListener("click", () => setTool(b.dataset.tool)));

  function select(id) {
    selectedId = id;
    $("delete").disabled = !id;
    $("dup").disabled = !id;
    if (health) health.queuePresence("selected", id);
    else awareness.setLocalStateField("selected", id);
    renderSelection();
  }

  function deleteSelected() {
    if (!selectedId || viewing !== null) return;
    const id = selectedId;
    const lbl = labelOf(snapshotOf(id) || { type: "item", text: "" });
    logged([id], function () {
      const doomed = [];
      conns.forEach(function (link, linkId) {
        if (link.get("from") === id || link.get("to") === id) doomed.push(linkId);
      });
      doomed.forEach((linkId) => conns.delete(linkId));
      items.delete(id);
    });
    select(null);
    toast(["Deleted ", { b: lbl }, ". Press Undo to bring it back."]);
  }

  // ---------- Zoom and view ----------
  function setZoom(s, cx, cy) {
    s = Math.min(3, Math.max(0.1, s));
    const before = world.toLocal({ x: cx, y: cy });
    world.scale.set(s);
    world.x = cx - before.x * s;
    world.y = cy - before.y * s;
    $("zoom").textContent = Math.round(s * 100) + "%";
  }
  const centre = () => ({ x: holder.clientWidth / 2, y: holder.clientHeight / 2 });

  holder.addEventListener(
    "wheel",
    function (event) {
      event.preventDefault();
      const rect = holder.getBoundingClientRect();
      setZoom(world.scale.x * (event.deltaY < 0 ? 1.1 : 1 / 1.1), event.clientX - rect.left, event.clientY - rect.top);
    },
    { passive: false }
  );
  $("zoom-in").addEventListener("click", () => setZoom(world.scale.x * 1.2, centre().x, centre().y));
  $("zoom-out").addEventListener("click", () => setZoom(world.scale.x / 1.2, centre().x, centre().y));

  // Reset view: fit everything on the board into the window
  function fitContent() {
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    items.forEach(function (d) {
      if (!d.get("type")) return;
      x1 = Math.min(x1, d.get("x")); y1 = Math.min(y1, d.get("y"));
      x2 = Math.max(x2, d.get("x") + d.get("w")); y2 = Math.max(y2, d.get("y") + d.get("h"));
    });
    strokes.forEach(function (d) {
      const a = d.get("points");
      if (!a) return;
      const p = a.toArray();
      for (let i = 0; i + 1 < p.length; i += 2) {
        x1 = Math.min(x1, p[i]); y1 = Math.min(y1, p[i + 1]);
        x2 = Math.max(x2, p[i]); y2 = Math.max(y2, p[i + 1]);
      }
    });
    const w = holder.clientWidth, h = holder.clientHeight;
    if (x1 === Infinity) {
      world.scale.set(1);
      world.position.set(0, 0);
    } else {
      const pad = 90;
      const s = Math.min(1.5, Math.max(0.1, Math.min((w - 2 * pad) / Math.max(1, x2 - x1), (h - 2 * pad) / Math.max(1, y2 - y1))));
      world.scale.set(s);
      world.position.set(w / 2 - ((x1 + x2) / 2) * s, h / 2 - ((y1 + y2) / 2) * s);
    }
    $("zoom").textContent = Math.round(world.scale.x * 100) + "%";
  }
  $("fit").addEventListener("click", fitContent);

  // ---------- Undo, Redo, Delete, keyboard ----------
  $("undo").addEventListener("click", () => doHistory("Undo"));
  $("redo").addEventListener("click", () => doHistory("Redo"));
  $("delete").addEventListener("click", deleteSelected);

  // Reset board: clears everything for everyone (Undo or Time-Travel can bring it back)
  $("reset-all").addEventListener("click", function () {
    if (viewing !== null) return;
    if (!confirm("Clear the whole board for EVERYONE in this room?\n(You can bring it back with Undo or Time-Travel.)")) return;
    run(function () {
      items.clear();
      strokes.clear();
      conns.clear();
    });
    select(null);
    setTool("select");
    fitContent();
    toast([{ b: me.name }, " cleared the board."], me.color);
  });

  window.addEventListener("keydown", function (event) {
    if (event.target.tagName === "TEXTAREA" || event.target.tagName === "INPUT") return;
    const key = event.key.toLowerCase();
    if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      deleteSelected();
    } else if ((event.ctrlKey || event.metaKey) && key === "z") {
      event.preventDefault();
      doHistory(event.shiftKey ? "Redo" : "Undo");
    } else if ((event.ctrlKey || event.metaKey) && key === "y") {
      event.preventDefault();
      doHistory("Redo");
    } else if ((event.ctrlKey || event.metaKey) && key === "d") {
      event.preventDefault();
      duplicateSelected();
    } else if (event.key === "Escape") {
      setTool("select");
    }
  });

  // ---------- Double-click to edit text ----------
  function startEditing(id) {
    const data = items.get(id);
    const view = views.get(id);
    if (!data || !view) return;
    const ytext = data.get("text");
    const scale = world.scale.x;
    const g = world.toGlobal({ x: view.x, y: view.y });
    const editor = document.createElement("textarea");
    editor.className = "note-editor";
    editor.value = ytext.toString();
    editor.style.left = g.x + "px";
    editor.style.top = g.y + "px";
    editor.style.width = data.get("w") * scale + "px";
    editor.style.height = data.get("h") * scale + "px";
    editor.style.fontSize = (data.get("fs") || (data.get("type") === "text" ? 22 : 18)) * scale + "px";
    holder.appendChild(editor);
    editor.focus();
    editor.select();

    const change = beginChange([id]);
    const original = ytext.toString();
    let mine = false;
    undo.stopCapturing();

    function onRemote(event, transaction) {
      if (transaction.origin === LOCAL) return;
      const from = editor.selectionStart, to = editor.selectionEnd;
      const old = editor.value, now = ytext.toString();
      let same = 0;
      while (same < old.length && same < now.length && old[same] === now[same]) same++;
      const move = (p) => (p <= same ? p : Math.max(same, p + now.length - old.length));
      editor.value = now;
      editor.setSelectionRange(move(from), move(to));
    }
    ytext.observe(onRemote);
    editor.addEventListener("input", function () {
      mine = true;
      if (items.has(id)) doc.transact(() => applyTextDiff(ytext, editor.value), LOCAL);
    });

    let finished = false;
    function finish(cancel) {
      if (finished) return;
      finished = true;
      ytext.unobserve(onRemote);
      undo.stopCapturing();
      if (cancel && mine) undo.undo();
      if (mine && !cancel && items.has(id) && ytext.toString() !== original) {
        const now = snapshotOf(id);
        const old = change.before.get(id);
        change.before.set(id, { ...now, text: old.text });
        endChange(change);
      }
      editor.remove();
    }
    editor.addEventListener("keydown", function (event) {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        finish(false);
      }
      if (event.key === "Escape") finish(true);
    });
    editor.addEventListener("blur", () => finish(false));
  }

  // ---------- Connector tool ----------
  function handleConnect(id) {
    if (!connectFrom) {
      connectFrom = id;
      setHint("Now click the SECOND shape");
    } else if (connectFrom !== id) {
      const from = connectFrom;
      run(() => addConn(uniqueId("conn"), from, id));
      connectFrom = null;
      setHint("Connected! Click another FIRST shape to add more, or press Esc");
    } else {
      connectFrom = null;
      setHint(HINTS.connect);
    }
    renderSelection();
  }

  // ---------- Build one item ----------
  function buildItem(id, type) {
    const c = new Container();
    const shadow = new Graphics();
    const body = new Graphics();
    const sel = new Graphics();
    const handle = new Graphics();
    const text = new Text({
      text: "",
      style: { fontSize: type === "text" ? 22 : 18, fontWeight: "bold", fill: 0x1b1b1f, fontFamily: "Segoe UI", wordWrap: true, wordWrapWidth: 140, align: "left" },
    });
    c.addChild(shadow, body, text, sel, handle);
    c.parts = { shadow, body, text, sel, handle };
    c.sig = "";
    c.rotation = type === "note" ? tiltFor(id) : 0;
    sel.visible = false;
    handle.visible = false;
    c.eventMode = "static";
    c.cursor = "grab";

    handle.eventMode = "static";
    handle.cursor = "nwse-resize";
    handle.on("pointerdown", function () {
      resizingId = id;
      gesture = { field: "size", id, change: beginChange([id]) };
      undo.stopCapturing();
    });

    let lastTap = 0;
    c.on("pointertap", function () {
      if (tool !== "select") return;
      const now = Date.now();
      if (now - lastTap < 350) startEditing(id);
      lastTap = now;
    });

    c.on("pointerdown", function (event) {
      hitItem = true;
      if (resizingId) return;
      if (tool === "connect") return handleConnect(id);
      if (tool !== "select") return;
      select(id);
      const p = pt(event);
      draggingId = id;
      c.mine = true; // my own screen moves instantly, the network follows
      gesture = { field: "position", id, change: beginChange([id]) };
      offsetX = p.x - c.x;
      offsetY = p.y - c.y;
      undo.stopCapturing();
      itemLayer.addChild(c);
    });
    return c;
  }

  function updateItem(view, data) {
    const type = data.get("type");
    const w = data.get("w"), h = data.get("h"), color = data.get("color");
    const p = view.parts;
    const fs = data.get("fs") || (type === "text" ? 22 : 18);
    const sig = type + "|" + w + "|" + h + "|" + color + "|" + fs;

    if (view.sig !== sig) {
      view.sig = sig;
      p.shadow.clear();
      p.body.clear();
      if (type === "text") {
        shapePath(p.body, type, w, h, 0);
        p.body.fill({ color: 0xffffff, alpha: 0.01 });
      } else {
        shapePath(p.shadow, type, w, h, 6);
        p.shadow.fill(0x1b1b1f);
        shapePath(p.body, type, w, h, 0);
        p.body.fill(color);
        p.body.stroke({ width: 3, color: 0x1b1b1f });
      }
      p.sel.clear();
      p.sel.roundRect(-7, -7, w + 14, h + 14, 12);
      p.sel.stroke({ width: 3, color: 0x7c5cff });
      p.handle.clear();
      p.handle.roundRect(w - 10, h - 10, 20, 20, 5);
      p.handle.fill(0x7c5cff);
      p.handle.stroke({ width: 3, color: 0x1b1b1f });

      p.text.style.fill = type === "text" ? color : ink(color);
      p.text.style.fontSize = fs;
      if (type === "note" || type === "text") {
        p.text.anchor.set(0, 0);
        p.text.x = type === "text" ? 6 : 14;
        p.text.y = type === "text" ? 6 : 14;
        p.text.style.wordWrapWidth = w - 28;
        p.text.style.align = "left";
      } else {
        p.text.anchor.set(0.5);
        p.text.x = w / 2;
        p.text.y = h / 2;
        p.text.style.wordWrapWidth = type === "rect" ? w - 28 : w * 0.6;
        p.text.style.align = "center";
      }
    }
    if (!view.mine) {
      view.x = data.get("x");
      view.y = data.get("y");
    }
    const words = data.get("text").toString();
    if (p.text.text !== words) p.text.text = words;
  }

  function renderSelection() {
    views.forEach(function (view, id) {
      view.parts.sel.visible = id === selectedId || id === connectFrom;
      view.parts.handle.visible = id === selectedId && tool === "select" && view.parts.body.visible;
    });
  }

  // ---------- Drawing from shared data (only what changed) ----------
  const dirtyItems = new Set();
  const dirtyStrokes = new Set();
  let connDirty = true;
  let scheduled = false;

  function schedule() {
    if (!scheduled) {
      scheduled = true;
      requestAnimationFrame(flush);
    }
  }

  function flush() {
    scheduled = false;
    dirtyItems.forEach(function (id) {
      const data = items.get(id);
      let view = views.get(id);
      if (!data || !data.get("type")) {
        if (view) {
          view.destroy({ children: true });
          views.delete(id);
        }
        if (selectedId === id) select(null);
        if (connectFrom === id) connectFrom = null;
        if (draggingId === id) draggingId = null;
        if (resizingId === id) resizingId = null;
        return;
      }
      if (!view) {
        view = buildItem(id, data.get("type"));
        views.set(id, view);
        itemLayer.addChild(view);
      }
      updateItem(view, data);
    });
    dirtyItems.clear();

    dirtyStrokes.forEach(function (id) {
      const data = strokes.get(id);
      let view = strokeViews.get(id);
      if (!data || !data.get("points")) {
        if (view) {
          view.g.destroy();
          strokeViews.delete(id);
        }
        return;
      }
      if (!view) {
        view = { g: new Graphics(), len: -1 };
        strokeViews.set(id, view);
        strokeLayer.addChild(view.g);
      }
      const arr = data.get("points");
      if (view.len !== arr.length) {
        drawStroke(view.g, hex(data.get("color")), data.get("width"), arr.toArray());
        view.len = arr.length;
      }
    });
    dirtyStrokes.clear();

    if (connDirty) {
      renderConnectors(connLayer, items, conns);
      connDirty = false;
    }
    renderSelection();
  }

  function track(map, dirty) {
    map.observeDeep(function (events, tr) {
      const glow = dirty === dirtyItems && tr && !tr.local && performance.now() < mergeUntil;
      for (const e of events) {
        if (e.path.length === 0) e.keys.forEach((_, key) => { dirty.add(key); if (glow) flash(key); });
        else { dirty.add(e.path[0]); if (glow) flash(e.path[0]); }
      }
      if (dirty === dirtyItems) connDirty = true;
      schedule();
    });
  }
  track(items, dirtyItems);
  track(strokes, dirtyStrokes);
  conns.observeDeep(function () {
    connDirty = true;
    schedule();
  });

  // ---------- Eraser: removes drawings (and connector lines) under the pointer ----------
  function eraseAt(p) {
    const r = 14 / world.scale.x;
    const dead = [];
    const born = [];
    strokes.forEach(function (d, id) {
      const a = d.get("points");
      if (!a) return;
      const pts = a.toArray();
      const reach = d.get("width") / 2 + r;
      // does the eraser touch this line at all?
      let touched = pts.length === 2 && Math.hypot(p.x - pts[0], p.y - pts[1]) <= reach;
      for (let i = 0; !touched && i + 3 < pts.length; i += 2) {
        if (distToSegment(p.x, p.y, pts[i], pts[i + 1], pts[i + 2], pts[i + 3]) <= reach) touched = true;
      }
      if (!touched) return;
      // add points along long segments, so the cut is smooth
      const dense = [pts[0], pts[1]];
      for (let i = 2; i + 1 < pts.length; i += 2) {
        const x0 = pts[i - 2], y0 = pts[i - 1], x1 = pts[i], y1 = pts[i + 1];
        const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / 4));
        for (let k = 1; k <= steps; k++) dense.push(x0 + ((x1 - x0) * k) / steps, y0 + ((y1 - y0) * k) / steps);
      }
      // keep the pieces that are outside the eraser, drop the rest
      const runs = [];
      let cur = [];
      for (let i = 0; i < dense.length; i += 2) {
        if (Math.hypot(dense[i] - p.x, dense[i + 1] - p.y) <= reach) {
          if (cur.length) runs.push(cur);
          cur = [];
        } else cur.push(Math.round(dense[i] * 10) / 10, Math.round(dense[i + 1] * 10) / 10);
      }
      if (cur.length) runs.push(cur);
      dead.push(() => strokes.delete(id));
      runs.forEach((run) => run.length >= 4 && born.push([d.get("color"), d.get("width"), run]));
    });
    // connector lines are removed whole
    conns.forEach(function (link, id) {
      const a = items.get(link.get("from")), b = items.get(link.get("to"));
      if (!a || !b || !a.get("type") || !b.get("type")) return;
      const d = distToSegment(p.x, p.y, a.get("x") + a.get("w") / 2, a.get("y") + a.get("h") / 2, b.get("x") + b.get("w") / 2, b.get("y") + b.get("h") / 2);
      if (d <= r + 4) dead.push(() => conns.delete(id));
    });
    if (dead.length) {
      doc.transact(function () {
        dead.forEach((f) => f());
        born.forEach(([c, w, run]) => addStroke(uniqueId("stroke"), c, w, run));
      }, LOCAL);
      erasedAny = true;
    }
  }

  // ---------- Mouse ----------
  // A cursor is shared ONLY while this person is doing something (dragging, drawing, erasing)
  function sendCursor(p) {
    const now = performance.now();
    const interval = health ? health.cursorMs() : 30;
    if (p && now - lastSent < interval) return;
    lastSent = now;
    const value = p ? { x: p.x, y: p.y } : null;
    if (health) health.queuePresence("cursor", value, true);
    else awareness.setLocalStateField("cursor", value);
  }
  holder.addEventListener("pointerleave", () => sendCursor(null));

  app.stage.on("pointerdown", function (event) {
    following = null;
    if (viewing !== null) {
      panning = true;
      lastGX = event.global.x;
      lastGY = event.global.y;
      return;
    }
    if (hitItem) {
      hitItem = false;
      return;
    }
    const p = pt(event);

    if (tool === "pen") {
      const id = uniqueId("stroke");
      lastX = p.x;
      lastY = p.y;
      undo.stopCapturing();
      doc.transact(function () {
        currentPoints = addStroke(id, penColor, penWidth, [lastX, lastY]);
      }, LOCAL);
      sendCursor(p);
    } else if (tool === "eraser") {
      undo.stopCapturing();
      erasing = true;
      erasedAny = false;
      eraseAt(p);
      sendCursor(p);
    } else if (SHAPE_TOOLS.includes(tool)) {
      const size = SIZES[tool];
      const id = uniqueId("item");
      const color = hex(fillColor);
      const type = tool;
      logged([id], () => addItem(id, type, Math.round(p.x - size.w / 2), Math.round(p.y - size.h / 2), size.w, size.h, color, type === "note" ? "New note" : type === "text" ? "Text" : "Label"));
      setTool("select");
      select(id);
    } else if (tool === "select") {
      select(null);
      panning = true;
      lastGX = event.global.x;
      lastGY = event.global.y;
    } else if (tool === "connect") {
      connectFrom = null;
      setHint(HINTS.connect);
      renderSelection();
    }
  });

  app.stage.on("pointermove", function (event) {
    const p = pt(event);

    if (panning) {
      world.x += event.global.x - lastGX;
      world.y += event.global.y - lastGY;
      lastGX = event.global.x;
      lastGY = event.global.y;
      return;
    }
    if (viewing !== null) return;

    if (draggingId || resizingId || currentPoints || erasing) sendCursor(p);

    if (erasing) {
      eraseAt(p);
      return;
    }
    if (tool === "pen" && currentPoints) {
      if (Math.abs(p.x - lastX) + Math.abs(p.y - lastY) < 2) return;
      lastX = p.x;
      lastY = p.y;
      penBatcher.push([p.x, p.y], health ? health.dragMs() : 30);
      return;
    }
    if (resizingId) {
      const view = views.get(resizingId);
      if (view) {
        const local = view.toLocal(event.global);
        pending = { kind: "size", id: resizingId, a: Math.max(70, Math.round(local.x)), b: Math.max(40, Math.round(local.y)) };
        writePending(false);
      }
      return;
    }
    if (draggingId) {
      pending = { kind: "pos", id: draggingId, a: Math.round(p.x - offsetX), b: Math.round(p.y - offsetY) };
      const mv = views.get(draggingId);
      if (mv) {
        mv.x = pending.a;
        mv.y = pending.b;
      }
      writePending(false);
    }
  });

  // Send position changes at most every 40 ms, and always send the final one
  let pending = null;
  let lastWrite = 0;
  function writePending(force) {
    if (!pending) return;
    const now = performance.now();
    if (!force && now - lastWrite < (health ? Math.max(40, health.dragMs()) : 40)) return;
    lastWrite = now;
    const pd = pending;
    pending = null;
    const d = items.get(pd.id);
    if (!d) return;
    doc.transact(function () {
      const k1 = pd.kind === "pos" ? "x" : "w", k2 = pd.kind === "pos" ? "y" : "h";
      if (d.get(k1) !== pd.a) d.set(k1, pd.a);
      if (d.get(k2) !== pd.b) d.set(k2, pd.b);
    }, LOCAL);
  }

  function stopAll() {
    penBatcher.flush(); // never lose the tail of a stroke
    writePending(true);
    if (gesture) {
      const now = snapshotOf(gesture.id);
      const old = gesture.change.before.get(gesture.id);
      if (now && old) {
        gesture.change.before.set(gesture.id, { ...now, [gesture.field]: old[gesture.field] });
        endChange(gesture.change);
      }
      gesture = null;
    }
    currentPoints = null;
    erasing = false;
    erasedAny = false;
    panning = false;
    if (draggingId && views.get(draggingId)) views.get(draggingId).mine = false;
    draggingId = null;
    resizingId = null;
    hitItem = false;
    undo.stopCapturing();
    sendCursor(null); // the action is over, so the cursor disappears for others
  }
  app.stage.on("pointerup", stopAll);
  app.stage.on("pointerupoutside", stopAll);

  // ---------- Presence ----------
  const cursorViews = new Map();

  function makeCursor(user) {
    const c = new Container();
    const color = hex(user.color);
    const arrow = new Graphics();
    arrow.poly([0, 0, 0, 20, 5, 15, 9, 24, 13, 22, 9, 14, 16, 14]);
    arrow.fill(color);
    arrow.stroke({ width: 2, color: 0x1b1b1f });
    const label = new Text({ text: user.name, style: { fontSize: 12, fontWeight: "bold", fill: ink(color), fontFamily: "Segoe UI" } });
    label.x = 20;
    label.y = 18;
    const tag = new Graphics();
    tag.roundRect(16, 16, label.width + 10, 20, 6);
    tag.fill(color);
    tag.stroke({ width: 2, color: 0x1b1b1f });
    c.addChild(arrow, tag, label);
    c.sig = user.name + user.color;
    return c;
  }

  app.ticker.add(function () {
    presenceLayer.clear();
    const nowT = performance.now();
    flashes.forEach(function (t, id) {
      const d = items.get(id);
      if (nowT - t > 1800 || !d || !d.get("type")) {
        flashes.delete(id);
        return;
      }
      presenceLayer.roundRect(d.get("x") - 8, d.get("y") - 8, d.get("w") + 16, d.get("h") + 16, 12);
      presenceLayer.stroke({ width: 6, color: 0x22c55e, alpha: 1 - (nowT - t) / 1800 });
    });
    const seen = new Set();
    awareness.getStates().forEach(function (state, clientId) {
      if (clientId === doc.clientID || !state.user) return;
      seen.add(clientId);
      let v = cursorViews.get(clientId);
      if (v && v.sig !== state.user.name + state.user.color) {
        v.destroy({ children: true });
        v = null;
      }
      if (!v) {
        v = makeCursor(state.user);
        cursorViews.set(clientId, v);
        cursorLayer.addChild(v);
      }
      if (state.cursor && (!health || health.showCursors())) {
        const g = world.toGlobal(state.cursor);
        v.position.set(g.x, g.y);
        v.visible = true;
      } else {
        v.visible = false;
      }
      const data = state.selected ? items.get(state.selected) : null;
      if (data && data.get("type")) {
        presenceLayer.roundRect(data.get("x") - 10, data.get("y") - 10, data.get("w") + 20, data.get("h") + 20, 12);
        presenceLayer.stroke({ width: 3, color: hex(state.user.color) });
      }
    });
    cursorViews.forEach(function (v, clientId) {
      if (!seen.has(clientId)) {
        v.destroy({ children: true });
        cursorViews.delete(clientId);
      }
    });
  });

  setInterval(function () {
    const peers = awareness.getStates().size - 1;
    $("stats").textContent = "Items: " + items.size + " | FPS: " + Math.round(app.ticker.FPS) + " | Others: " + Math.max(0, peers);
  }, 500);

  function showPeople() {
    const box = $("people");
    box.innerHTML = "";
    awareness.getStates().forEach(function (state, clientId) {
      if (!state.user) return;
      const a = document.createElement("div");
      a.className = "avatar";
      a.style.background = state.user.color;
      a.style.color = ink(hex(state.user.color));
      a.textContent = state.user.name.slice(0, 2).toUpperCase();
      a.title = state.user.name + (clientId === doc.clientID ? " (you)" : " (click to follow their view)");
      if (clientId !== doc.clientID) {
        a.classList.add("clickable");
        a.addEventListener("click", function () {
          following = following === clientId ? null : clientId;
          toast([following ? "Following " : "Stopped following ", { b: state.user.name }, following ? ". Click the board to stop." : "."], state.user.color);
          showPeople();
        });
      }
      if (clientId === following) a.classList.add("follow");
      box.appendChild(a);
    });
  }
  awareness.on("change", showPeople);
  showPeople();

  // =====================================================
  // Extra features: font size, duplicate, board colour, reactions, follow, export
  // =====================================================
  function changeFont(dir) {
    if (!selectedId) return;
    const d = items.get(selectedId);
    if (!d) return;
    const base = d.get("type") === "text" ? 22 : 18;
    const next = Math.min(60, Math.max(10, (d.get("fs") || base) + 2 * dir));
    run(() => d.set("fs", next));
  }
  $("fs-down").addEventListener("click", () => changeFont(-1));
  $("fs-up").addEventListener("click", () => changeFont(1));

  function duplicateSelected() {
    if (!selectedId) return;
    const d = items.get(selectedId);
    if (!d) return;
    const id = uniqueId("item");
    const src = { type: d.get("type"), x: d.get("x") + 30, y: d.get("y") + 30, w: d.get("w"), h: d.get("h"), color: d.get("color"), text: d.get("text").toString(), fs: d.get("fs") };
    logged([id], function () {
      addItem(id, src.type, src.x, src.y, src.w, src.h, src.color, src.text);
      if (src.fs) items.get(id).set("fs", src.fs);
    });
    select(id);
  }
  $("dup").addEventListener("click", duplicateSelected);

  // Board colour is shared, so everyone sees the same background
  const BGS = ["#fdfbf5", "#ffffff", "#e8f1ff", "#ffeef2", "#e8f8ea", "#fff6d6"];
  function applyBg() {
    const c = settings.get("bg") || BGS[0];
    holder.style.backgroundColor = c;
    document.querySelectorAll(".bgdot").forEach((b) => b.classList.toggle("active", b.dataset.c === c));
  }
  BGS.forEach(function (c) {
    const b = document.createElement("button");
    b.className = "bgdot";
    b.style.background = c;
    b.dataset.c = c;
    b.title = "Board colour";
    b.addEventListener("click", () => doc.transact(() => settings.set("bg", c)));
    $("bgs").appendChild(b);
  });
  settings.observe(applyBg);
  applyBg();

  // Emoji reactions that float up on everyone's screen
  const reactSeen = new Map();
  let reactCount = 0;
  function floatEmoji(e, name) {
    const f = document.createElement("div");
    f.className = "floaty";
    f.style.left = 10 + Math.random() * 75 + "%";
    f.textContent = e;
    const small = document.createElement("small");
    small.textContent = name;
    f.appendChild(small);
    holder.appendChild(f);
    setTimeout(() => f.remove(), 2300);
  }
  document.querySelectorAll(".react").forEach(function (b) {
    b.addEventListener("click", function () {
      floatEmoji(b.dataset.e, "You");
      awareness.setLocalStateField("reaction", { e: b.dataset.e, n: ++reactCount });
    });
  });
  awareness.on("change", function () {
    awareness.getStates().forEach(function (st, id) {
      if (id === doc.clientID || !st.user) return;
      const r = st.reaction;
      if (!reactSeen.has(id)) {
        reactSeen.set(id, r ? r.n : 0);
        return;
      }
      if (r && r.n !== reactSeen.get(id)) {
        reactSeen.set(id, r.n);
        floatEmoji(r.e, st.user.name);
      }
    });
  });

  // Follow mode: share my view, and copy the view of the person I follow
  let lastView = "";
  let lastViewAt = 0;
  app.ticker.add(function () {
    const now = performance.now();
    if (following) {
      const st = awareness.getStates().get(following);
      if (!st) following = null;
      else if (st.view) {
        const s = st.view.s;
        world.scale.set(s);
        world.position.set(holder.clientWidth / 2 - st.view.cx * s, holder.clientHeight / 2 - st.view.cy * s);
        $("zoom").textContent = Math.round(s * 100) + "%";
      }
    }
    if (!following && now - lastViewAt > 150) {
      lastViewAt = now;
      const s = world.scale.x;
      const v = { cx: Math.round((holder.clientWidth / 2 - world.x) / s), cy: Math.round((holder.clientHeight / 2 - world.y) / s), s: Math.round(s * 100) / 100 };
      const key = v.cx + "," + v.cy + "," + v.s;
      if (key !== lastView) {
        lastView = key;
        if (health) health.queuePresence("view", v);
        else awareness.setLocalStateField("view", v);
      }
    }
  });

  // Export the board as a PNG picture
  $("export").addEventListener("click", function () {
    cullViews(false); // export must include off-screen items
    const keep = { x: world.x, y: world.y, s: world.scale.x };
    world.position.set(0, 0);
    world.scale.set(1);
    presenceLayer.visible = false;
    try {
      app.renderer.extract.download({ target: world, filename: "syncspace-board.png", clearColor: "#fdfbf5" });
      toast(["Board saved as a PNG picture."]);
    } catch (err) {
      console.error(err);
      toast(["Export did not work. Is the board empty?"]);
    } finally {
      world.position.set(keep.x, keep.y);
      world.scale.set(keep.s);
      presenceLayer.visible = true;
    }
  });

  // Draw whatever was already loaded
  items.forEach((_, id) => dirtyItems.add(id));
  strokes.forEach((_, id) => dirtyStrokes.add(id));
  setTool("select");
  $("delete").disabled = true;
  $("dup").disabled = true;
  schedule();
}

// =====================================================
// Latency: my ping goes to the server, to each teammate, and back.
// =====================================================
let ping = null;
let pingCount = 0;
const delays = new Map();

function sendPing() {
  delays.forEach((_, id) => { if (!awareness.getStates().has(id)) delays.delete(id); });
  if (connectionState() !== "online" || awareness.getStates().size < 2) {
    delays.clear();
    $("latency").textContent = "Latency: -";
    health?.setPeerRtt(null);
    return;
  }
  ping = { n: ++pingCount, at: performance.now() };
  awareness.setLocalStateField("ping", ping.n);
}

awareness.on("change", function ({ added, updated }) {
  const echo = { ...(awareness.getLocalState()?.echo || {}) };
  let reply = false;
  for (const id of [...added, ...updated]) {
    if (id === doc.clientID) continue;
    const state = awareness.getStates().get(id);
    if (!state) continue;
    if (state.ping && echo[id] !== state.ping) {
      echo[id] = state.ping;
      reply = true;
    }
    if (ping && state.echo?.[doc.clientID] === ping.n && delays.get(id)?.n !== ping.n) {
      delays.set(id, { n: ping.n, ms: performance.now() - ping.at });
      const worst = Math.max(...[...delays.values()].map((d) => d.ms));
      $("latency").textContent = "Latency: " + Math.round(worst) + " ms round trip";
      health?.setPeerRtt(worst);
    }
  }
  if (reply) awareness.setLocalStateField("echo", echo);
});
setInterval(sendPing, 2000);

createBoard();
showStatus();
