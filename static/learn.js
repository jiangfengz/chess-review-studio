"use strict";
// 开局库：按线路一步步学讲解（学习），或者凭记忆走出自己一方的着法（练习）。
// 课程内容在 opening_courses.py，服务器校验后发过来，每一步都带好了 FEN、SAN 和讲解。
// 学习时可以随时在棋盘上走别的着法：走到其他线路讲过的局面会提示跳过去，否则进入“推演”，用 Stockfish 评估。

const FILES = "abcdefgh";
const GLYPH = { k: "♚", q: "♛", r: "♜", b: "♝", n: "♞", p: "♟" };
const START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
const KIND = { main: ["主线", "k-main"], side: ["支线", "k-side"], trap: ["陷阱", "k-trap"] };
const SIDE_CN = { w: "白方", b: "黑方" };
const ARROW = { green: "#5fae3e", red: "#d6403a", blue: "#3d8bd8", yellow: "#e0b52a", orange: "#e39b2d" };

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function store(k, v) { try { localStorage.setItem(k, v); } catch { /* 忽略 */ } }
function recall(k) { try { return localStorage.getItem(k); } catch { return null; } }
const epd = (fen) => fen.split(" ").slice(0, 4).join(" ");
const turnOf = (fen) => fen.split(" ")[1];

async function api(path, body) {
  const opt = body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
  const r = await fetch(path, opt);
  let data;
  try { data = await r.json(); } catch { data = { error: `服务器返回了无法解析的内容（${r.status}）` }; }
  if (!r.ok || (data && data.error)) throw new Error((data && data.error) || `请求失败（${r.status}）`);
  return data;
}

const S = {
  courses: [], course: null, chapter: null, line: null,
  mode: "learn", pos: 0,
  explore: null,   // 学习时离开线路：{ base, moves: [{uci, san, label, from, to, fen}], note }
  practice: null,  // { side, pos, errors, wrongAt: Set, hint, msg, done, token }
  side: "w", flipped: false, pieceStyle: "classic",
  legal: new Map(), evals: new Map(), evalWait: new Set(),
  selected: null, flash: null, playTimer: null,
  index: new Map(), // 课程里所有线路经过的局面：EPD → [{chapter, line, idx}]
  progress: {},
};

function loadProgress() { try { S.progress = JSON.parse(recall("learnProgress") || "{}"); } catch { S.progress = {}; } }
function saveProgress() { store("learnProgress", JSON.stringify(S.progress)); }
const keyOf = (line) => `${S.course.id}/${line.id}`;
function prog(line) { return S.progress[keyOf(line)] || {}; }
function setProg(line, patch) { S.progress[keyOf(line)] = { ...prog(line), ...patch }; saveProgress(); renderTree(); }

// ---------------------------------------------------------------- 局面
function steps() { return S.line ? S.line.steps : []; }
function fenAt(i) { return i > 0 ? steps()[i - 1].fen : START_FEN; }
function linePos() { return S.mode === "practice" ? S.practice.pos : S.pos; }
function currentFen() {
  if (S.mode === "learn" && S.explore) {
    const m = S.explore.moves;
    return m.length ? m[m.length - 1].fen : fenAt(S.explore.base);
  }
  return fenAt(linePos());
}
function lastMove() {
  if (S.mode === "learn" && S.explore && S.explore.moves.length) return S.explore.moves[S.explore.moves.length - 1];
  const p = linePos();
  return p > 0 ? steps()[p - 1] : null;
}

function parseFen(fen) {
  const [placement, turn] = fen.split(" ");
  const pieces = {};
  placement.split("/").forEach((row, r) => {
    let f = 0;
    for (const ch of row) {
      if (/\d/.test(ch)) { f += +ch; continue; }
      pieces[FILES[f] + (8 - r)] = { color: ch === ch.toUpperCase() ? "w" : "b", type: ch.toLowerCase() };
      f++;
    }
  });
  return { pieces, turn };
}

function pieceHtml(p) {
  if (S.pieceStyle === "glyph") return `<span class="piece ${p.color}">${GLYPH[p.type]}&#xFE0E;</span>`;
  if (S.pieceStyle === "svg") return pieceSVG(p.color, p.type);
  return classicSVG(p.color, p.type);
}

async function legalFor(fen) {
  if (S.legal.has(fen)) return S.legal.get(fen);
  const r = await api("/api/position", { fen });
  S.legal.set(fen, r);
  return r;
}

function buildIndex() {
  S.index = new Map();
  for (const ch of S.course.chapters) {
    for (const line of ch.lines) {
      line.chapter = ch;
      line.steps.forEach((s, i) => {
        const k = epd(s.fen);
        if (!S.index.has(k)) S.index.set(k, []);
        S.index.get(k).push({ line, idx: i + 1 });
      });
    }
  }
}

// 其他线路里讲到这个局面的地方（排除当前线路；同一条线只取一次）
function otherLinesAt(fen) {
  const hits = (S.index.get(epd(fen)) || []).filter((h) => h.line !== S.line);
  const seen = new Set();
  return hits.filter((h) => !seen.has(h.line) && seen.add(h.line));
}

// ---------------------------------------------------------------- 棋盘
function buildBoard() {
  const box = $("squares");
  box.innerHTML = "";
  for (let i = 0; i < 64; i++) {
    const d = document.createElement("div");
    d.className = "sq";
    box.appendChild(d);
  }
  initDrag();
}

function sqAt(row, col) {
  const file = S.flipped ? 7 - col : col;
  const rank = S.flipped ? row + 1 : 8 - row;
  return FILES[file] + rank;
}

function sqXY(sq) {
  const file = FILES.indexOf(sq[0]), rank = +sq[1];
  const col = S.flipped ? 7 - file : file;
  const row = S.flipped ? rank - 1 : 8 - rank;
  return [col * 100 + 50, row * 100 + 50];
}

// 当前要画的格子标记和箭头
function marks() {
  const out = { squares: [], arrows: [] };
  if (!S.line) return out;
  const p = linePos();
  if (S.mode === "learn" && S.explore) {
    const ev = $("optEval").checked && S.evals.get(currentFen());
    if (ev && ev.lines && ev.lines[0]) out.arrows.push({ uci: ev.lines[0].uci, color: "blue" });
    return out;
  }
  const src = p > 0 ? steps()[p - 1] : { squares: S.line.intro_squares, arrows: S.line.intro_arrows };
  const showNotes = S.mode === "learn" || S.practice.done || $("optNotes").checked;
  if (showNotes) { out.squares.push(...(src.squares || [])); out.arrows.push(...(src.arrows || [])); }
  if (S.mode === "learn" && $("optNext").checked && p < steps().length) out.arrows.push({ uci: steps()[p].uci, color: "orange" });
  if (S.mode === "practice" && S.practice.hint >= 2 && p < steps().length) out.arrows.push({ uci: steps()[p].uci, color: "green" });
  return out;
}

function renderBoard() {
  const fen = currentFen();
  const { pieces, turn } = parseFen(fen);
  const last = lastMove();
  const lg = S.legal.get(fen);
  const targets = new Map();
  if (S.selected && lg) lg.legal.filter((m) => m.from === S.selected).forEach((m) => targets.set(m.to, m));
  const mk = marks();
  const sqMark = new Map(mk.squares.map((m) => [m.sq, m.color]));
  const hintSq = S.mode === "practice" && S.practice.hint >= 1 && !S.practice.done && S.practice.pos < steps().length
    ? steps()[S.practice.pos].from : null;
  const cells = $("squares").children;
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const sq = sqAt(r, c);
      const el = cells[r * 8 + c];
      el.dataset.sq = sq;
      const isLight = (FILES.indexOf(sq[0]) + +sq[1]) % 2 === 1;
      const cl = ["sq", isLight ? "light" : "dark"];
      if (last && (sq === last.from || sq === last.to)) cl.push("last");
      if (sq === S.selected) cl.push("selected");
      if (drag && drag.started && sq === drag.from) cl.push("drag-from");
      if (sqMark.has(sq)) cl.push("mk-" + sqMark.get(sq));
      if (sq === hintSq) cl.push("hint");
      if (S.flash && S.flash.sq === sq) cl.push("flash-" + S.flash.kind);
      const p = pieces[sq];
      if (p && p.type === "k" && p.color === turn && lg && lg.check) cl.push("check");
      el.className = cl.join(" ");
      let html = "";
      if (r === 7) html += `<span class="coord file">${sq[0]}</span>`;
      if (c === 0) html += `<span class="coord rank">${sq[1]}</span>`;
      if (p) html += pieceHtml(p);
      if (targets.has(sq)) html += p ? `<span class="ring"></span>` : `<span class="dot"></span>`;
      el.innerHTML = html;
    }
  }
  $("arrowLayer").innerHTML = mk.arrows.map((a) => arrowSvg(a.uci, a.color)).join("");
  $("board").classList.toggle("locked", !canMove());
}

function arrowSvg(uci, color) {
  if (!uci || uci.length < 4) return "";
  const [x1, y1] = sqXY(uci.slice(0, 2));
  const [x2, y2] = sqXY(uci.slice(2, 4));
  const dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy);
  const ex = x2 - (dx / len) * 28, ey = y2 - (dy / len) * 28;
  return `<line x1="${x1}" y1="${y1}" x2="${ex}" y2="${ey}" stroke="${ARROW[color] || ARROW.green}" stroke-width="16" stroke-linecap="round" opacity=".82" marker-end="url(#hd-${ARROW[color] ? color : "green"})"/>`;
}

function canMove() {
  if (!S.line) return false;
  if (S.mode === "learn") return true;
  const P = S.practice;
  return !P.done && !P.waiting && P.pos < steps().length && turnOf(currentFen()) === P.side;
}

function onSquare(sq) {
  if (!canMove()) return;
  const fen = currentFen();
  const lg = S.legal.get(fen);
  if (!lg) { legalFor(fen).then(() => renderBoard()); return; }
  if (S.selected && tryMove(S.selected, sq)) return;
  const p = parseFen(fen).pieces[sq];
  S.selected = p && p.color === turnOf(fen) && sq !== S.selected ? sq : null;
  renderBoard();
}

function tryMove(from, to) {
  const lg = S.legal.get(currentFen());
  if (!canMove() || !lg) return false;
  const cands = lg.legal.filter((m) => m.from === from && m.to === to);
  if (!cands.length) return false;
  S.selected = null;
  if (cands.length > 1) { askPromotion(cands); return true; }
  userMove(cands[0]);
  return true;
}

function askPromotion(cands) {
  const color = turnOf(currentFen());
  const box = $("promoChoices");
  box.innerHTML = ["q", "r", "b", "n"].map((t) => {
    const mv = cands.find((m) => m.uci.endsWith(t));
    return mv ? `<button data-uci="${mv.uci}" title="${mv.san}">${pieceHtml({ color, type: t })}</button>` : "";
  }).join("");
  $("promoModal").classList.remove("hidden");
  box.querySelectorAll("button").forEach((b) => b.onclick = () => {
    $("promoModal").classList.add("hidden");
    userMove(cands.find((m) => m.uci === b.dataset.uci));
  });
  $("promoCancel").onclick = () => { $("promoModal").classList.add("hidden"); renderBoard(); };
}

let drag = null;
function initDrag() {
  const board = $("board");
  const sqUnder = (x, y) => {
    const el = document.elementFromPoint(x, y);
    const sq = el && el.closest && el.closest(".sq");
    return sq && board.contains(sq) ? sq.dataset.sq : null;
  };
  board.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || !S.line) return;
    const sqEl = e.target.closest(".sq");
    if (!sqEl) return;
    const sq = sqEl.dataset.sq;
    const fen = currentFen();
    const p = parseFen(fen).pieces[sq];
    if (!S.legal.has(fen)) legalFor(fen).catch(() => {});
    drag = { from: sq, x: e.clientX, y: e.clientY, started: false, ghost: null,
             piece: canMove() && p && p.color === turnOf(fen) ? p : null };
    board.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  board.addEventListener("pointermove", (e) => {
    if (!drag || !drag.piece) return;
    if (!drag.started) {
      if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 5) return;
      drag.started = true;
      S.selected = drag.from;
      const size = board.clientWidth / 8;
      const g = document.createElement("div");
      g.className = "drag-ghost";
      g.style.width = g.style.height = size + "px";
      g.innerHTML = pieceHtml(drag.piece);
      document.body.appendChild(g);
      drag.ghost = g;
      renderBoard();
    }
    const s = drag.ghost.offsetWidth / 2;
    drag.ghost.style.transform = `translate(${e.clientX - s}px, ${e.clientY - s}px)`;
  });
  const finish = (e, cancelled) => {
    if (!drag) return;
    const d = drag;
    drag = null;
    if (d.ghost) d.ghost.remove();
    if (!d.started) { if (!cancelled) onSquare(d.from); return; }
    const to = cancelled ? null : sqUnder(e.clientX, e.clientY);
    if (to && to !== d.from && tryMove(d.from, to)) return;
    if (to !== d.from) S.selected = null;
    renderBoard();
  };
  board.addEventListener("pointerup", (e) => finish(e, false));
  board.addEventListener("pointercancel", (e) => finish(e, true));
}

function flash(sq, kind) {
  S.flash = { sq, kind };
  renderBoard();
  setTimeout(() => { if (S.flash && S.flash.sq === sq) { S.flash = null; renderBoard(); } }, 650);
}

// ---------------------------------------------------------------- 走棋
function userMove(mv) {
  if (S.mode === "practice") { practiceMove(mv); return; }
  stopPlay();
  if (!S.explore && S.pos < steps().length && mv.uci === steps()[S.pos].uci) { goto(S.pos + 1); return; }
  // 离开线路：进入推演
  if (!S.explore) S.explore = { base: S.pos, moves: [] };
  S.explore.moves.push(mv);
  const others = otherLinesAt(mv.fen);
  S.explore.note = others.length ? others : null;
  afterMove();
}

function goto(i) {
  if (!S.line) return;
  S.explore = null;
  S.pos = Math.max(0, Math.min(steps().length, i));
  S.selected = null;
  if (S.pos === steps().length && S.pos > 0) {
    if (!prog(S.line).seen) setProg(S.line, { seen: true });
  }
  afterMove();
}

function backToLine() { if (S.explore) goto(S.explore.base); }

function afterMove() {
  renderAll();
  const fen = currentFen();
  legalFor(fen).then(() => { if (currentFen() === fen) renderBoard(); }).catch(() => {});
  if (S.mode === "learn") loadEval(fen);
}

function step(d) {
  if (S.mode !== "learn" || !S.line) return;
  if (S.explore) {
    if (d < 0) {
      S.explore.moves.pop();
      if (!S.explore.moves.length) { goto(S.explore.base); return; }
      const last = S.explore.moves[S.explore.moves.length - 1];
      S.explore.note = otherLinesAt(last.fen);
      if (!S.explore.note.length) S.explore.note = null;
      afterMove();
    }
    return;
  }
  goto(S.pos + d);
}

function togglePlay() {
  if (S.playTimer) { stopPlay(); return; }
  if (S.mode !== "learn" || !S.line) return;
  if (S.explore) backToLine();
  if (S.pos >= steps().length) goto(0);
  S.playTimer = setInterval(() => {
    if (S.pos >= steps().length || S.explore || S.mode !== "learn") { stopPlay(); return; }
    goto(S.pos + 1);
  }, 1800);
  renderNav();
}
function stopPlay() { if (S.playTimer) { clearInterval(S.playTimer); S.playTimer = null; renderNav(); } }

// ---------------------------------------------------------------- 引擎
let evalTimer = null;
// 快速翻步时只评估停下来的那个局面
function loadEval(fen) {
  clearTimeout(evalTimer);
  if (!$("optEval").checked || S.evals.has(fen) || S.evalWait.has(fen)) { renderEngine(); return; }
  renderEngine();
  evalTimer = setTimeout(() => fetchEval(fen), 250);
}

async function fetchEval(fen) {
  if (S.evals.has(fen) || S.evalWait.has(fen)) return;
  S.evalWait.add(fen);
  try {
    S.evals.set(fen, await api("/api/eval", { fen }));
  } catch (e) {
    S.evals.set(fen, { error: e.message });
  } finally {
    S.evalWait.delete(fen);
  }
  if (currentFen() === fen) { renderEngine(); renderBoard(); }
  else if (S.mode === "practice") renderComment();
}

function evalWords(ev) {
  if (!ev || ev.cp == null) return "";
  const cp = ev.cp;
  if (Math.abs(cp) >= 9000) return cp > 0 ? "白方有杀棋" : "黑方有杀棋";
  const a = Math.abs(cp), who = cp > 0 ? "白方" : "黑方";
  if (a < 40) return "大致均势";
  if (a < 100) return `${who}稍好`;
  if (a < 250) return `${who}占优`;
  return `${who}大优`;
}

function renderEngine() {
  const box = $("engineLine");
  if (S.mode !== "learn" || !S.line || !$("optEval").checked) { box.classList.add("hidden"); return; }
  box.classList.remove("hidden");
  const fen = currentFen();
  const ev = S.evals.get(fen);
  if (!ev) { box.innerHTML = `<span class="muted small">Stockfish 计算中…</span>`; return; }
  if (ev.error) { box.innerHTML = `<span class="muted small">引擎评估失败：${esc(ev.error)}</span>`; return; }
  const best = ev.lines && ev.lines[0];
  box.innerHTML = `<span class="ev ${ev.cp > 40 ? "w" : ev.cp < -40 ? "b" : ""}">${esc(ev.text)}</span>` +
    `<span>${esc(evalWords(ev))}</span>` +
    (best ? `<span class="muted small">引擎首选 <b>${esc(best.san)}</b>${best.line ? `：${esc(best.line)}` : ""}</span>` : "");
}

// ---------------------------------------------------------------- 练习
function startPractice() {
  stopPlay();
  S.mode = "practice";
  S.explore = null;
  S.practice = { side: S.side, pos: 0, errors: 0, wrongAt: new Set(), hint: 0, msg: null, done: false, waiting: false, token: 0 };
  S.flipped = S.side === "b";
  S.selected = null;
  renderAll();
  practiceAdvance();
}

function practiceAdvance() {
  const P = S.practice;
  const fen = currentFen();
  legalFor(fen).then(() => { if (currentFen() === fen) renderBoard(); }).catch(() => {});
  if (P.pos >= steps().length) { finishPractice(); return; }
  if (steps()[P.pos].color !== P.side) {
    P.waiting = true;
    const token = ++P.token;
    renderAll();
    setTimeout(() => {
      if (S.mode !== "practice" || S.practice !== P || P.token !== token) return;
      P.waiting = false;
      P.pos++;
      practiceAdvance();
    }, P.pos === 0 ? 500 : 750);
    return;
  }
  renderAll();
}

function practiceMove(mv) {
  const P = S.practice;
  const want = steps()[P.pos];
  if (mv.uci === want.uci) {
    P.pos++;
    P.hint = 0;
    P.msg = { kind: "ok", text: P.wrongAt.has(P.pos - 1) ? "对了。" : pick(["正确！", "对！", "没错。", "很好。"]) };
    flash(want.to, "ok");
    practiceAdvance();
    return;
  }
  if (!P.wrongAt.has(P.pos)) { P.wrongAt.add(P.pos); P.errors++; }
  const others = otherLinesAt(mv.fen);
  P.msg = {
    kind: "bad", san: mv.label, fen: mv.fen,
    text: others.length
      ? `${mv.label} 在「${others[0].line.title}」里讲到，也是一种走法；但这条线练的是另一步，再想想。`
      : `${mv.label} 不是这条线的着法，再试一次。`,
  };
  flash(mv.to, "bad");
  if ($("optEval").checked) loadEval(mv.fen);
  renderAll();
}

function pick(a) { return a[Math.floor(Math.random() * a.length)]; }

function practiceHint() {
  const P = S.practice;
  if (P.done || P.waiting) return;
  if (!P.wrongAt.has(P.pos)) { P.wrongAt.add(P.pos); P.errors++; }
  P.hint = Math.min(2, P.hint + 1);
  P.msg = { kind: "hint", text: P.hint === 1 ? "提示：该动亮起来的那个子。" : `答案是 ${steps()[P.pos].label}（绿色箭头）。` };
  renderAll();
}

function finishPractice() {
  const P = S.practice;
  P.done = true;
  const mine = steps().filter((s) => s.color === P.side).length;
  const old = prog(S.line);
  const perfect = P.errors === 0;
  setProg(S.line, { seen: true, practiced: (old.practiced || 0) + 1, perfect: old.perfect || perfect,
                    last: `${mine - P.errors}/${mine}` });
  P.msg = { kind: perfect ? "done" : "done-err",
            text: perfect ? `完成！你这一方的 ${mine} 步全部走对。` : `走完了。你这一方共 ${mine} 步，有 ${P.errors} 步走错或看了提示，再练一次试试。` };
  renderAll();
}

function nextLine() {
  const all = S.course.chapters.flatMap((c) => c.lines);
  const i = all.indexOf(S.line);
  return all[i + 1] || null;
}

// ---------------------------------------------------------------- 面板
function renderAll() {
  renderBoard();
  renderTags();
  renderHead();
  renderComment();
  renderEngine();
  renderBook();
  renderNav();
}

function renderTags() {
  if (!S.line) { $("tagTop").innerHTML = ""; $("tagBottom").innerHTML = ""; return; }
  const me = S.mode === "practice" ? S.practice.side : S.line.side;
  const tag = (c) => `<span>${c === "w" ? "♔&#xFE0E; 白方" : "♚&#xFE0E; 黑方"}</span>` +
    (c === me ? `<span class="you">${S.mode === "practice" ? "你" : "学习方"}</span>` : "") +
    (S.mode === "practice" && c !== me && S.practice.waiting ? `<span class="muted small">走棋中…</span>` : "");
  const top = S.flipped ? "w" : "b";
  $("tagTop").innerHTML = tag(top);
  $("tagBottom").innerHTML = tag(top === "w" ? "b" : "w");
}

function currentOpening() {
  const p = S.mode === "learn" && S.explore ? S.explore.base : linePos();
  for (let i = p - 1; i >= 0; i--) if (steps()[i].opening) return steps()[i].opening;
  return null;
}

function renderHead() {
  if (!S.line) return;
  const [kName, kCls] = KIND[S.line.kind] || KIND.main;
  $("lineKind").textContent = kName;
  $("lineKind").className = "kind " + kCls;
  $("lineTitle").textContent = S.line.title;
  const op = currentOpening();
  $("openingName").textContent = `${S.line.chapter.title} · 学习方：${SIDE_CN[S.line.side]}` + (op ? ` · ${op.eco} ${op.cn}` : "");
  $("pageTitle").textContent = `${S.course.name} · ${S.line.title}`;
  document.querySelectorAll("#modes .mode").forEach((b) => b.classList.toggle("on", b.dataset.mode === S.mode));
  $("sideSel").value = S.mode === "practice" ? S.practice.side : S.side;
}

function commentHtml(text) {
  // 讲解里出现的着法（如 9...d5!、6.Nxe5）加粗
  return esc(text).replace(/(\d+\.(?:\.\.)?\s?(?:O-O-O|O-O|[KQRBN]?[a-h]?[1-8]?x?[a-h][1-8](?:=[QRBN])?)[+#]?[!?]*)/g, "<b class=\"san\">$1</b>");
}

function renderComment() {
  const box = $("comment"), act = $("actions");
  if (!S.line) { box.innerHTML = `<span class="muted">从左边的目录里选一条线路。</span>`; act.innerHTML = ""; return; }
  let html = "", btns = "";
  if (S.mode === "learn") {
    if (S.explore) {
      const ms = S.explore.moves;
      html = `<div class="explore-tag">推演中 <span class="muted small">（已离开线路）</span></div>` +
        `<div class="explore-line">${ms.map((m) => `<b>${esc(m.label)}</b>`).join(" ")}</div>`;
      if (S.explore.note) {
        const nt = S.explore.note;
        html += `<div class="note-box">这个局面在${nt.slice(0, 3).map((h) => `「${esc(h.line.title)}」`).join("、")}${nt.length > 3 ? ` 等 ${nt.length} 条线路` : ""}里讲到。</div>`;
        btns += S.explore.note.slice(0, 3).map((h, i) => `<button class="btn small primary" data-jump="${i}">去看「${esc(h.line.title)}」</button>`).join("");
      } else {
        html += `<div class="muted small">这步不在本课的线路里。可以继续两边都走，参考下面的引擎评估。</div>`;
      }
      btns += `<button class="btn small" id="btnBack">↩ 回到线路</button>`;
    } else {
      const p = S.pos, n = steps().length;
      if (p === 0) {
        html = `<div class="c-text">${commentHtml(S.line.intro || S.line.chapter.intro || "")}</div>` +
          `<div class="muted small">按 → 或点 ▶ 一步步看；也可以直接在棋盘上走下一步。</div>`;
      } else {
        const s = steps()[p - 1];
        html = `<div class="c-move">${esc(s.label)}</div>` +
          (s.comment ? `<div class="c-text">${commentHtml(s.comment)}</div>` : `<div class="muted small">（这步没有讲解）</div>`);
        if (p === n && S.line.end) html += `<div class="c-end"><div class="c-end-title">小结</div>${commentHtml(S.line.end)}</div>`;
      }
      if (p === n && n > 0) {
        btns = `<button class="btn small primary" id="btnPractice">练习这条线</button>` +
          (nextLine() ? `<button class="btn small" id="btnNextLine">下一条：${esc(nextLine().title)}</button>` : "");
      } else {
        btns = `<button class="btn small" id="btnPractice">练习这条线</button>`;
      }
    }
  } else {
    const P = S.practice;
    const p = P.pos;
    const s = p > 0 ? steps()[p - 1] : null;
    if (P.msg) {
      let extra = "";
      if (P.msg.kind === "bad" && $("optEval").checked) {
        const ev = S.evals.get(P.msg.fen);
        extra = ev && !ev.error ? `<div class="muted small">引擎看你这步之后：${esc(ev.text)}，${esc(evalWords(ev))}</div>` : `<div class="muted small">引擎正在看你这步…</div>`;
      }
      html += `<div class="msg ${P.msg.kind}">${commentHtml(P.msg.text)}</div>${extra}`;
    }
    if (s && $("optNotes").checked) {
      html += `<div class="c-move">${esc(s.label)}</div>` + (s.comment ? `<div class="c-text">${commentHtml(s.comment)}</div>` : "");
    } else if (!s) {
      html += `<div class="muted">你执${SIDE_CN[P.side]}。凭记忆走出这条线里你这一方的每一步，对手的着法由程序按线路走。</div>`;
    }
    if (P.done && S.line.end) html += `<div class="c-end"><div class="c-end-title">小结</div>${commentHtml(S.line.end)}</div>`;
    if (!P.done && !P.waiting && p < steps().length) {
      html += `<div class="your-turn">轮到你走（第 ${steps().filter((x, i) => i < p && x.color === P.side).length + 1} / ${steps().filter((x) => x.color === P.side).length} 步）</div>`;
    }
    if (P.done) {
      btns = `<button class="btn small primary" id="btnAgain">再练一次</button>` +
        (nextLine() ? `<button class="btn small" id="btnNextLine">下一条：${esc(nextLine().title)}</button>` : "") +
        `<button class="btn small" id="btnLearn">回到学习</button>`;
    } else {
      btns = `<button class="btn small" id="btnHint" ${P.waiting ? "disabled" : ""}>${P.hint === 0 ? "提示：该动哪个子" : "显示答案"}</button>` +
        `<button class="btn small" id="btnAgain">重新开始</button>` +
        `<label class="toggle small"><input type="checkbox" id="optNotesTmp" ${$("optNotes").checked ? "checked" : ""}> 显示讲解</label>`;
    }
  }
  box.innerHTML = html;
  act.innerHTML = btns;
  const on = (id, f) => { const b = document.getElementById(id); if (b) b.onclick = f; };
  on("btnBack", backToLine);
  on("btnPractice", startPractice);
  on("btnNextLine", () => { const n = nextLine(); if (n) openLine(n, S.mode === "practice" ? "practice" : "learn"); });
  on("btnAgain", startPractice);
  on("btnLearn", () => setMode("learn"));
  on("btnHint", practiceHint);
  act.querySelectorAll("[data-jump]").forEach((b) => b.onclick = () => {
    const h = S.explore.note[+b.dataset.jump];
    openLine(h.line, "learn", h.idx);
  });
  const nt = document.getElementById("optNotesTmp");
  if (nt) nt.onchange = () => { $("optNotes").checked = nt.checked; store("learnNotes", nt.checked ? "1" : "0"); renderComment(); };
}

function renderBook() {
  const box = $("book");
  if (!S.line) { box.innerHTML = ""; $("lineCount").textContent = ""; return; }
  const st = steps();
  $("lineCount").textContent = `（${st.length} 个半步）`;
  const practice = S.mode === "practice";
  const shown = practice ? S.practice.pos : st.length;
  const cur = practice ? S.practice.pos : (S.explore ? S.explore.base : S.pos);
  let html = S.line.intro && !practice ? `<p class="b-intro">${commentHtml(S.line.intro)}</p>` : "";
  let para = "";
  let needNum = true;
  const flush = () => { if (para) { html += `<p class="b-moves">${para}</p>`; para = ""; } };
  for (let i = 0; i < shown; i++) {
    const s = st[i];
    const num = s.label.match(/^(\d+\.(?:\.\.)?)/)[1];
    const text = s.color === "w" || needNum ? s.label : s.label.slice(num.length);
    const cl = ["b-mv"];
    if (i + 1 === cur) cl.push("current");
    if (s.glyph.includes("?")) cl.push("bad");
    else if (s.glyph.includes("!")) cl.push("good");
    if (practice && S.practice.wrongAt.has(i)) cl.push("missed");
    para += `<span class="${cl.join(" ")}" data-i="${i + 1}">${esc(text)}</span> `;
    needNum = false;
    if (s.comment && (!practice || $("optNotes").checked)) {
      flush();
      html += `<p class="b-note">${commentHtml(s.comment)}</p>`;
      needNum = true;
    }
  }
  flush();
  if (practice && !S.practice.done) {
    const left = st.length - shown;
    if (left > 0) html += `<p class="muted small">……还有 ${left} 个半步</p>`;
  }
  if ((!practice || S.practice.done) && S.line.end) html += `<p class="b-end">${commentHtml(S.line.end)}</p>`;
  box.innerHTML = html;
  if (!practice) box.querySelectorAll(".b-mv").forEach((el) => el.onclick = () => { stopPlay(); goto(+el.dataset.i); });
  const c = box.querySelector(".b-mv.current");
  if (c) {
    const top = c.offsetTop - box.offsetTop;
    if (top < box.scrollTop || top > box.scrollTop + box.clientHeight - 40) box.scrollTop = top - 60;
  }
}

function renderNav() {
  const learn = S.mode === "learn" && !!S.line;
  for (const id of ["navStart", "navPrev", "navNext", "navEnd", "navPlay"]) $(id).disabled = !learn;
  if (learn && !S.explore) {
    $("navStart").disabled = $("navPrev").disabled = S.pos === 0;
    $("navNext").disabled = $("navEnd").disabled = S.pos >= steps().length;
  }
  if (learn && S.explore) { $("navNext").disabled = true; $("navPlay").disabled = true; }
  $("navPlay").textContent = S.playTimer ? "⏸" : "⏵";
}

function renderTree() {
  const box = $("tree");
  if (!S.course) { box.innerHTML = ""; return; }
  let total = 0, seen = 0, perfect = 0;
  box.innerHTML = S.course.chapters.map((ch) => {
    const items = ch.lines.map((l) => {
      const p = prog(l);
      total++; if (p.seen) seen++; if (p.perfect) perfect++;
      const icon = p.perfect ? `<span class="st st-ok" title="练习全对过">✓</span>`
        : p.seen ? `<span class="st st-seen" title="学过${p.last ? `，上次练习 ${p.last}` : ""}">◐</span>`
        : `<span class="st" title="还没学">○</span>`;
      const [kName, kCls] = KIND[l.kind] || KIND.main;
      return `<div class="t-line ${l === S.line ? "on" : ""}" data-ch="${esc(ch.id)}" data-line="${esc(l.id)}">${icon}` +
        `<span class="t-name">${esc(l.title)}</span><span class="kind ${kCls}">${kName}</span>` +
        `<span class="t-side" title="学习方">${l.side === "w" ? "白" : "黑"}</span></div>`;
    }).join("");
    return `<div class="t-ch"><div class="t-ch-title" title="${esc(ch.intro)}">${esc(ch.title)}</div>${items}</div>`;
  }).join("");
  box.querySelectorAll(".t-line").forEach((el) => el.onclick = () => {
    const ch = S.course.chapters.find((c) => c.id === el.dataset.ch);
    openLine(ch.lines.find((l) => l.id === el.dataset.line), "learn");
  });
  $("courseProg").innerHTML = `<div class="bar"><div style="width:${total ? (seen / total) * 100 : 0}%"></div><div class="ok" style="width:${total ? (perfect / total) * 100 : 0}%"></div></div>` +
    `<span class="muted small">学过 ${seen} / ${total} 条 · 练习全对 ${perfect} 条</span>`;
}

// ---------------------------------------------------------------- 切换
function openLine(line, mode, pos) {
  stopPlay();
  S.line = line;
  S.chapter = line.chapter;
  S.side = line.side;
  S.flipped = line.side === "b";
  S.explore = null;
  S.selected = null;
  store("learnLast", keyOf(line));
  renderTree();
  if (mode === "practice") { startPractice(); return; }
  S.mode = "learn";
  S.practice = null;
  goto(pos || 0);
}

function setMode(mode) {
  if (!S.line || mode === S.mode) return;
  if (mode === "practice") { startPractice(); return; }
  S.mode = "learn";
  S.practice = null;
  S.flipped = S.side === "b";
  goto(0);
}

function selectCourse(id) {
  S.course = S.courses.find((c) => c.id === id) || S.courses[0];
  buildIndex();
  $("courseSum").textContent = S.course.summary || "";
  renderTree();
  if (S.course.error) {
    $("tree").innerHTML = `<div class="error">这个课程文件有错误，没能载入：${esc(S.course.error)}</div>`;
    $("courseProg").innerHTML = "";
  }
}

// ---------------------------------------------------------------- 启动
function applyLook() {
  S.pieceStyle = $("pieceStyle").value;
  document.body.dataset.board = $("boardTheme").value;
  store("pieceStyle2", S.pieceStyle); store("boardTheme", $("boardTheme").value);
  renderBoard();
}

$("pieceStyle").value = recall("pieceStyle2") || "classic";
$("boardTheme").value = recall("boardTheme") || "blue";
S.pieceStyle = $("pieceStyle").value;
document.body.dataset.board = $("boardTheme").value;
$("pieceStyle").onchange = applyLook;
$("boardTheme").onchange = applyLook;
$("optNext").checked = recall("learnNext") !== "0";
$("optEval").checked = recall("learnEval") !== "0";
$("optNext").onchange = () => { store("learnNext", $("optNext").checked ? "1" : "0"); renderBoard(); };
$("optEval").onchange = () => { store("learnEval", $("optEval").checked ? "1" : "0"); if (S.mode === "learn") loadEval(currentFen()); renderAll(); };
// “显示讲解”（练习时）放在隐藏的 checkbox 里，面板里那个只是它的镜像
document.body.insertAdjacentHTML("beforeend", `<input type="checkbox" id="optNotes" class="hidden">`);
$("optNotes").checked = recall("learnNotes") !== "0";

$("navStart").onclick = () => { stopPlay(); S.explore ? backToLine() : goto(0); };
$("navPrev").onclick = () => { stopPlay(); step(-1); };
$("navNext").onclick = () => { stopPlay(); step(1); };
$("navEnd").onclick = () => { stopPlay(); if (S.explore) backToLine(); goto(steps().length); };
$("navPlay").onclick = togglePlay;
$("navFlip").onclick = () => { S.flipped = !S.flipped; renderBoard(); renderTags(); };
document.querySelectorAll("#modes .mode").forEach((b) => b.onclick = () => setMode(b.dataset.mode));
$("sideSel").onchange = () => {
  S.side = $("sideSel").value;
  if (S.mode === "practice") startPractice();
  else { S.flipped = S.side === "b"; renderAll(); }
};
$("courseSel").onchange = () => {
  selectCourse($("courseSel").value);
  if (S.course.error) return;
  openLine(S.course.chapters[0].lines[0], "learn");
};

document.addEventListener("keydown", (e) => {
  if (e.target.closest("input, select, textarea")) return;
  if (e.key === "ArrowLeft") { stopPlay(); step(-1); e.preventDefault(); }
  else if (e.key === "ArrowRight") { stopPlay(); step(1); e.preventDefault(); }
  else if (e.key === "Home") { $("navStart").click(); e.preventDefault(); }
  else if (e.key === "End") { $("navEnd").click(); e.preventDefault(); }
  else if (e.key === " ") { togglePlay(); e.preventDefault(); }
  else if (e.key === "f" || e.key === "F") $("navFlip").click();
  else if (e.key === "Escape") { $("promoModal").classList.add("hidden"); S.selected = null; if (S.explore) backToLine(); else renderBoard(); }
});

(async function init() {
  buildBoard();
  loadProgress();
  try {
    S.courses = await api("/api/learn/courses");
  } catch (e) {
    $("tree").innerHTML = `<div class="error">读取开局课程失败：${esc(e.message)}</div>`;
    return;
  }
  $("courseSel").innerHTML = S.courses.map((c) =>
    `<option value="${esc(c.id)}">${esc(c.name)}${c.eco ? `（${esc(c.eco)}）` : ""}${c.error ? "（有错误）" : ""}</option>`).join("");
  const params = new URLSearchParams(location.search);
  const linked = params.has("course");
  const game = params.get("game"), ply = params.get("ply");
  if (/^[a-f0-9]{12}$/.test(game || "") && /^\d+$/.test(ply || "")) {
    $("reviewLink").href = "/?" + new URLSearchParams({ game, ply });
    $("reviewLink").textContent = "返回实战";
  }
  const [cid, lid] = linked ? [params.get("course"), params.get("line")] : (recall("learnLast") || "").split("/");
  if (!S.courses.length) {
    $("tree").textContent = "还没有开局课程。";
    return;
  }
  $("courseSel").value = S.courses.some((c) => c.id === cid) ? cid : S.courses[0].id;
  selectCourse($("courseSel").value);
  if (S.course.error) return;
  const lines = S.course.chapters.flatMap((c) => c.lines);
  const line = S.course.id === cid && lines.find((l) => l.id === lid);
  const step = Number(params.get("step"));
  const valid = line && Number.isInteger(step) && step >= 0 && step <= line.steps.length;
  if (linked && !valid) {
    $("lessonNotice").textContent = "这条课程链接已失效，可以从目录选择其他线路。";
    $("lessonNotice").classList.remove("hidden");
  }
  if (lines.length) openLine(line || lines[0], "learn", linked && valid ? step : 0);
})();
