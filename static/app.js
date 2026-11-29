"use strict";

// ---------------------------------------------------------------- 常量
const CLS = {
  brilliant:  { name: "精彩",     sym: "!!" },
  great:      { name: "妙手",     sym: "!" },
  best:       { name: "最佳",     sym: "★" },
  excellent:  { name: "优秀",     sym: "✓" },
  good:       { name: "不错",     sym: "✓" },
  book:       { name: "开局库",   sym: "书" },
  inaccuracy: { name: "不精确",   sym: "?!" },
  mistake:    { name: "失误",     sym: "?" },
  blunder:    { name: "严重失误", sym: "??" },
  miss:       { name: "错失机会", sym: "✗" },
  forced:     { name: "唯一着法", sym: "□" },
};
const CLS_ORDER = ["brilliant", "great", "best", "excellent", "good", "book", "inaccuracy", "mistake", "miss", "blunder", "forced"];
const GOOD_SHOW = new Set(["brilliant", "great", "best", "forced", "book"]); // 这些不画“应走着法”箭头
const PHASES = [["opening", "开局"], ["middlegame", "中局"], ["endgame", "残局"]];
const BAD = new Set(["inaccuracy", "mistake", "blunder", "miss"]);
const FILES = "abcdefgh";

const S = {
  game: null,
  lessons: null,      // 当前实战匹配到的课程，按半步编号查找
  cur: 0,
  flipped: false,
  explore: null,      // { baseIdx, steps, pos, title }，见下面“推演状态”
  selected: null,
  legal: null,        // 当前显示局面的合法着法
  legalFen: null,
  anim: 0,            // 演示线路的令牌，用来打断
  evalToken: 0,
  chatBusy: false,
  pieceStyle: "classic",
  evalCache: new Map(), // 推演局面的引擎评估，按 FEN 缓存
  evalPending: new Map(),
  playing: false,
  gptModels: [],
  effortNames: {},
  retry: null,        // 练习失误，见下面“重试”
  threat: new Map(),  // 显示威胁：按 FEN 缓存
};

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

async function api(path, body) {
  const opt = body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
  const r = await fetch(path, opt);
  let data;
  try { data = await r.json(); } catch { data = { error: `服务器返回了无法解析的内容（${r.status}）` }; }
  if (!r.ok || (data && data.error)) throw new Error((data && data.error) || `请求失败（${r.status}）`);
  return data;
}

function store(k, v) { try { localStorage.setItem(k, v); } catch { /* 忽略 */ } }
function recall(k) { try { return localStorage.getItem(k); } catch { return null; } }

function clsBadge(cls, extra = "") {
  const c = CLS[cls] || CLS.good;
  return `<span class="cls cls-${cls} ${extra}" title="${c.name}">${c.sym}</span>`;
}

// ---------------------------------------------------------------- 局面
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

// 推演状态 S.explore = { baseIdx, steps: [{fen, san, label, from, to, uci}], pos, title }
// steps 是整条线路，pos 是已经走到第几步（0 = 还在 baseIdx 局面）。
function currentFen() {
  if (S.retry) {
    const r = S.retry;
    return r.result ? r.result.fen : S.game.positions[r.plies[r.i] - 1].fen;
  }
  if (S.explore) {
    const e = S.explore;
    return e.pos ? e.steps[e.pos - 1].fen : S.game.positions[e.baseIdx].fen;
  }
  return S.game.positions[S.cur].fen;
}

function currentEval() {
  if (S.retry) return S.retry.result ? S.evalCache.get(S.retry.result.fen) || null : S.game.positions[S.retry.plies[S.retry.i] - 1];
  if (S.explore) {
    if (S.explore.pos === 0) return S.game.positions[S.explore.baseIdx];
    return S.evalCache.get(currentFen()) || null;
  }
  return S.game.positions[S.cur];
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

function renderBoard() {
  if (!S.game) return;
  const fen = currentFen();
  const { pieces, turn } = parseFen(fen);

  let last = null, badge = null, hintSq = null;
  if (S.retry) {
    const r = S.retry, ply = r.plies[r.i];
    if (r.result) { last = r.result; badge = r.result.cls; }
    else if (ply > 1) last = S.game.moves[ply - 2];
    if (r.hint && !r.result) hintSq = S.game.moves[ply - 1].best.uci.slice(0, 2);
  } else if (S.explore) {
    const e = S.explore;
    if (e.pos) last = e.steps[e.pos - 1];
    else if (e.baseIdx > 0) last = S.game.moves[e.baseIdx - 1];
  } else if (S.cur > 0) {
    last = S.game.moves[S.cur - 1];
    badge = last.cls;
  }
  const targets = new Map();
  if (S.selected && S.legal) S.legal.filter((m) => m.from === S.selected).forEach((m) => targets.set(m.to, m));
  const inCheck = S.legalFen === fen && S.legalCheck;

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
      if (sq === hintSq) cl.push("hint");
      if (drag && drag.started && sq === drag.from) cl.push("drag-from");
      if (drag && drag.started && sq === drag.over && targets.has(sq)) cl.push("drag-over");
      const p = pieces[sq];
      if (p && p.type === "k" && p.color === turn && inCheck) cl.push("check");
      el.className = cl.join(" ");
      let html = "";
      if (r === 7) html += `<span class="coord file">${sq[0]}</span>`;
      if (c === 0) html += `<span class="coord rank">${sq[1]}</span>`;
      if (p) html += boardPiece(p.color, p.type, S.pieceStyle);
      if (targets.has(sq)) html += p ? `<span class="ring"></span>` : `<span class="dot"></span>`;
      if (badge && last && sq === last.to) html += `<span class="badge cls-${badge}">${CLS[badge].sym}</span>`;
      el.innerHTML = html;
    }
  }
  renderArrows();
  renderEvalBar();
}

const arrow = (uci, kind) => boardArrow(uci, kind, S.flipped);

function renderArrows() {
  let svg = "";
  let lineUci = null;
  const th = $("optThreat").checked ? S.threat.get(currentFen()) : null;
  if (th && th.uci) svg += arrow(th.uci, "threat");
  if (S.retry) { // 练习时只在答对或看答案之后画最佳着法
    const r = S.retry, m = S.game.moves[r.plies[r.i] - 1];
    if (r.result && r.result.uci !== m.best.uci) svg += arrow(m.best.uci, "best");
    $("arrowLayer").innerHTML = svg;
    return;
  }
  if (!S.explore && S.cur > 0 && $("optBest").checked) {
    const m = S.game.moves[S.cur - 1];
    if (m.best && !GOOD_SHOW.has(m.cls) && m.best.uci !== m.uci) svg += arrow(m.best.uci, "best");
  }
  if (S.explore && S.explore.pos < S.explore.steps.length) { // 推演线路的下一步（橙色）
    lineUci = S.explore.steps[S.explore.pos].uci;
    svg += arrow(lineUci, "line");
  }
  if ($("optNext").checked) {
    const ev = currentEval();
    if (ev && ev.lines && ev.lines[0] && ev.lines[0].uci !== lineUci) svg += arrow(ev.lines[0].uci, "next");
  }
  $("arrowLayer").innerHTML = svg;
}

function renderEvalBar() {
  paintEvalBar($("evalbar"), currentEval(), S.flipped);
}

// ---------------------------------------------------------------- 走子：点击或拖动
async function ensureLegal(fen) {
  if (S.legalFen === fen && S.legal) return;
  const d = await api("/api/position", { fen });
  if (currentFen() !== fen) return;
  S.legal = d.legal; S.legalFen = fen; S.legalCheck = d.check;
}

async function onSquare(sq) {
  if (!S.game || !sq) return;
  stopAnim();
  const fen = currentFen();
  try { await ensureLegal(fen); } catch (e) { return; }
  if (S.legalFen !== fen || !S.legal) return;
  const { pieces, turn } = parseFen(fen);
  if (S.selected && tryMove(S.selected, sq)) return;
  const p = pieces[sq];
  S.selected = p && p.color === turn && sq !== S.selected ? sq : null;
  renderBoard();
}

// 从 from 走到 to；合法就走并返回 true
function tryMove(from, to) {
  if (!S.legal || S.legalFen !== currentFen()) return false;
  const cands = S.legal.filter((m) => m.from === from && m.to === to);
  if (!cands.length) return false;
  const mv = cands.find((m) => m.uci.length === 4 || m.uci.endsWith("q")) || cands[0]; // 升变默认升后
  S.selected = null;
  playMove(mv);
  return true;
}

let drag = null; // { from, x, y, started, over, ghost }

function initDrag() {
  const board = $("board");
  const sqUnder = (x, y) => {
    const el = document.elementFromPoint(x, y);
    const sq = el && el.closest && el.closest(".sq");
    return sq && board.contains(sq) ? sq.dataset.sq : null;
  };
  board.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || !S.game) return;
    const sqEl = e.target.closest(".sq");
    if (!sqEl) return;
    const sq = sqEl.dataset.sq;
    const fen = currentFen();
    const { pieces, turn } = parseFen(fen);
    const p = pieces[sq];
    drag = { from: sq, x: e.clientX, y: e.clientY, started: false, over: null, ghost: null,
             piece: p && p.color === turn ? p : null };
    ensureLegal(fen).catch(() => {});
    board.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  board.addEventListener("pointermove", (e) => {
    if (!drag || !drag.piece) return;
    if (!drag.started) {
      if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 5) return;
      stopAnim();
      drag.started = true;
      S.selected = drag.from;
      const size = board.clientWidth / 8;
      const g = document.createElement("div");
      g.className = "drag-ghost";
      g.style.width = g.style.height = size + "px";
      g.innerHTML = boardPiece(drag.piece.color, drag.piece.type, S.pieceStyle);
      document.body.appendChild(g);
      drag.ghost = g;
      renderBoard();
    }
    const s = drag.ghost.offsetWidth / 2;
    drag.ghost.style.transform = `translate(${e.clientX - s}px, ${e.clientY - s}px)`;
    const over = sqUnder(e.clientX, e.clientY);
    if (over !== drag.over) { drag.over = over; renderBoard(); }
  });
  const finish = async (e, cancelled) => {
    if (!drag) return;
    const d = drag;
    drag = null;
    if (d.ghost) d.ghost.remove();
    if (!d.started) { if (!cancelled) onSquare(d.from); return; }
    const to = cancelled ? null : sqUnder(e.clientX, e.clientY);
    if (to && to !== d.from) {
      try { await ensureLegal(currentFen()); } catch { /* 下面会还原 */ }
      if (tryMove(d.from, to)) return;
      S.selected = null;
    }
    renderBoard(); // 放回原处，保持选中，可以再点目标格
  };
  board.addEventListener("pointerup", (e) => finish(e, false));
  board.addEventListener("pointercancel", (e) => finish(e, true));
}

function playMove(mv) {
  if (S.retry) { retryAttempt(mv); return; }
  // 没在推演、且走的正好是对局里的下一步 → 直接前进
  if (!S.explore && S.cur < S.game.moves.length && S.game.moves[S.cur].uci === mv.uci) {
    go(S.cur + 1);
    return;
  }
  if (!S.explore) S.explore = { baseIdx: S.cur, returnIdx: S.cur, steps: [], pos: 0, title: "自由推演" };
  const e = S.explore;
  if (e.pos < e.steps.length && e.steps[e.pos].uci === mv.uci) {
    e.pos++; // 正好走了线路里的下一步
  } else {
    if (e.pos < e.steps.length) e.title = "自由推演"; // 离开了原线路
    e.steps = e.steps.slice(0, e.pos);
    e.steps.push({ fen: mv.fen, san: mv.san, label: mv.label, from: mv.from, to: mv.to, uci: mv.uci });
    e.pos++;
  }
  onExploreChanged();
}

// 走当前局面引擎首选的一步
function playBest() {
  const ev = currentEval();
  const l = ev && ev.lines && ev.lines[0];
  if (!l) return;
  stopAnim();
  api("/api/line", { fen: currentFen(), moves: [l.uci] }).then((st) => { if (st[0]) playMove(st[0]); }).catch(() => {});
}

function onExploreChanged() {
  S.selected = null; S.legal = null; S.legalFen = null;
  renderAll();
  ensureLegal(currentFen()).then(renderBoard).catch(() => {});
  if (S.explore) evalExplore();
  loadThreat();
}

// ---------------------------------------------------------------- 显示威胁
// “如果现在轮到对手走，他会走什么”：引擎在空着之后的首选（被将军时没有）
async function loadThreat() {
  const box = $("threatInfo");
  if (!S.game || !$("optThreat").checked) { box.classList.add("hidden"); return; }
  const fen = currentFen();
  box.classList.remove("hidden");
  const side = fen.split(" ")[1] === "w" ? "黑方" : "白方"; // 刚走完、现在不轮到的一方
  const show = (th) => {
    if (currentFen() !== fen) return;
    if (!th || !th.uci) { box.innerHTML = `<span class="muted">没有威胁可显示（被将军或对局已结束）</span>`; renderArrows(); return; }
    const what = th.mate ? `，${esc(th.text.replace("-", ""))} 杀棋！` : th.capture ? `，吃掉${esc(th.capture)}` : "";
    box.innerHTML = `<span class="threat-dot"></span><span>威胁：${side}如果能再走一步，会走 <b>${esc(th.san)}</b>${what}</span><span class="muted small">${esc(th.line)}</span>`;
    renderArrows();
  };
  if (S.threat.has(fen)) { show(S.threat.get(fen)); return; }
  box.innerHTML = `<span class="muted">计算威胁中…</span>`;
  try {
    const th = await api("/api/threat", { fen });
    S.threat.set(fen, th);
    show(th);
  } catch { if (currentFen() === fen) box.innerHTML = `<span class="muted">威胁计算失败</span>`; }
}

// ---------------------------------------------------------------- 重试（练习失误）
// S.retry = { plies: [...], i, tries, hint, result, msg, kind, busy, firstTry: Set }
// plies 是要练习的着法序号；局面停在这步之前，让你自己找更好的着法。
function retryList() {
  const g = S.game, me = g.me || "w";
  return g.moves.filter((m) => m.color === me && ["mistake", "blunder", "miss"].includes(m.cls) && m.best).map((m) => m.ply);
}

function startRetry(plies) {
  if (!S.game || !plies.length) return;
  stopAnim();
  S.explore = null;
  S.retry = { plies, i: 0, tries: 0, hint: false, result: null, msg: "", kind: "", busy: false, firstTry: new Set() };
  document.body.classList.add("retrying");
  retryEnter();
}

function retryEnter() {
  const r = S.retry, m = S.game.moves[r.plies[r.i] - 1];
  r.tries = 0; r.hint = false; r.result = null; r.msg = ""; r.kind = ""; r.busy = false; r.done = false;
  S.flipped = m.color === "b";
  S.cur = m.ply - 1;
  renderTags();
  renderMoveHighlight();
  renderGraphCursor();
  onExploreChanged();
}

function exitRetry(toIdx) {
  if (!S.retry) return;
  const back = toIdx ?? S.retry.plies[S.retry.i];
  go(back);
}

function leaveRetry() { // go() 调用：清掉练习状态
  if (!S.retry) return;
  S.retry = null;
  document.body.classList.remove("retrying");
  S.flipped = S.game.me === "b";
  renderTags();
}

async function retryAttempt(mv) {
  const r = S.retry;
  if (r.busy || r.result || r.done) return;
  const g = S.game, m = g.moves[r.plies[r.i] - 1], before = g.positions[m.ply - 1];
  const sign = m.color === "w" ? 1 : -1;
  r.busy = true; r.msg = `${mv.san}……评估中`; r.kind = ""; r.tries++;
  S.selected = null;
  renderBoard(); renderRetry();
  let cp;
  const known = before.lines.find((l) => l.uci === mv.uci);
  try {
    cp = known ? known.cp : (await fetchEval(mv.fen)).cp;
  } catch (e) {
    if (S.retry !== r) return;
    r.busy = false; r.tries--; r.msg = "评估失败：" + e.message; renderRetry(); return;
  }
  if (S.retry !== r) return;
  r.busy = false;
  const loss = Math.max(0, winPct(sign * before.lines[0].cp) - winPct(sign * cp));
  if (mv.uci === m.uci) {
    r.kind = "wrong"; r.msg = `${mv.san} 就是对局里走的那步（${CLS[m.cls].name}），再想想。`;
  } else if (loss <= 5) {
    const cls = mv.uci === m.best.uci ? "best" : loss <= 2 ? "excellent" : "good";
    r.result = { ...mv, cls };
    if (r.tries === 1 && !r.hint) r.firstTry.add(m.ply);
    r.kind = "right";
    r.msg = cls === "best" ? `正确！${mv.san} 就是引擎的最佳着法。`
      : `不错！${mv.san} 和最佳着法 ${m.best.san} 差不多（胜率只差 ${loss.toFixed(1)}%）。`;
    fetchEval(mv.fen).then(() => { if (S.retry === r) renderBoard(); }).catch(() => {});
  } else {
    r.kind = "wrong"; r.msg = `${mv.san} 不够好（胜率损失 ${loss.toFixed(1)}%），再试一次。`;
  }
  S.legal = null; S.legalFen = null;
  renderBoard(); renderRetry();
  ensureLegal(currentFen()).then(renderBoard).catch(() => {});
  loadThreat();
}

async function retryReveal() {
  const r = S.retry, m = S.game.moves[r.plies[r.i] - 1];
  let st;
  try { st = await api("/api/line", { fen: S.game.positions[m.ply - 1].fen, moves: [m.best.uci] }); } catch { return; }
  if (S.retry !== r || !st[0]) return;
  r.result = { ...st[0], cls: "best" };
  r.kind = "shown"; r.msg = `答案是 ${m.best.san}（${m.best.text}）。主要变化：${m.best.line}`;
  fetchEval(st[0].fen).then(() => { if (S.retry === r) renderBoard(); }).catch(() => {});
  S.legal = null; S.legalFen = null;
  renderBoard(); renderRetry(); loadThreat();
}

function retryNext(d = 1) {
  const r = S.retry;
  if (r.i + d >= r.plies.length) { r.done = true; renderRetry(); return; }
  r.i = Math.max(0, r.i + d);
  retryEnter();
}

function renderRetry() {
  const box = $("retryCard");
  if (!S.retry) { box.classList.add("hidden"); return; }
  box.classList.remove("hidden");
  const r = S.retry, g = S.game, m = g.moves[r.plies[r.i] - 1];
  const prev = m.ply > 1 ? g.moves[m.ply - 2] : null;
  const side = m.color === "w" ? "白方" : "黑方";
  if (r.done) {
    box.innerHTML = `<div class="row"><b>练习完成</b><span class="grow"></span><button class="btn small" id="rExit">回到对局</button></div>
      <p>一共 ${r.plies.length} 题，一次答对（没看提示）${r.firstTry.size} 题。</p>
      <div class="actions"><button class="btn small primary" id="rAgain">再练一遍</button></div>`;
    $("rExit").onclick = () => exitRetry();
    $("rAgain").onclick = () => startRetry(r.plies);
    return;
  }
  const solved = !!r.result;
  box.innerHTML = `
    <div class="row"><b>练习失误</b><span class="muted small">第 ${r.i + 1} / ${r.plies.length} 题</span><span class="grow"></span>
      <button class="btn small" id="rExit" title="Esc">退出练习</button></div>
    <p class="retry-q">${prev ? `对手刚走了 <b>${esc(prev.label)}</b>。` : ""}对局里${side}在这里走了 ${clsBadge(m.cls)} <b>${esc(m.san)}</b>。<br>
      轮到${side}：找一步更好的着法（点击或拖动棋子）。</p>
    ${r.msg ? `<div class="retry-msg ${r.kind}">${esc(r.msg)}</div>` : ""}
    <div class="actions">
      ${solved ? `<button class="btn small primary" id="rNext">${r.i + 1 < r.plies.length ? "下一题 ▶" : "完成"}</button>
                  <button class="btn small" id="rLine">逐步推演 ${esc(m.best.san)} 的后续</button>`
               : `<button class="btn small" id="rHint" ${r.hint ? "disabled" : ""}>提示：该动哪个子</button>
                  <button class="btn small" id="rShow">显示答案</button>
                  <button class="btn small" id="rSkip">跳过</button>`}
      ${r.i > 0 ? `<button class="btn small" id="rPrev">◀ 上一题</button>` : ""}
    </div>`;
  $("rExit").onclick = () => exitRetry();
  if (solved) {
    $("rNext").onclick = () => retryNext(1);
    $("rLine").onclick = () => { const base = m.ply - 1; exitRetry(base); loadLine(base, m.best.pv_uci, `应走的 ${m.best.san}`); };
  } else {
    $("rHint").onclick = () => { r.hint = true; renderBoard(); renderRetry(); };
    $("rShow").onclick = retryReveal;
    $("rSkip").onclick = () => retryNext(1);
  }
  if (r.i > 0) $("rPrev").onclick = () => retryNext(-1);
}

async function fetchEval(fen) {
  if (S.evalCache.has(fen)) return S.evalCache.get(fen);
  if (!S.evalPending.has(fen)) {
    S.evalPending.set(fen, api("/api/eval", { fen })
      .then((ev) => { S.evalCache.set(fen, ev); return ev; })
      .finally(() => S.evalPending.delete(fen)));
  }
  return S.evalPending.get(fen);
}

async function evalExplore() {
  if (!S.explore || S.explore.pos === 0) return;
  const fen = currentFen();
  if (S.evalCache.has(fen)) return;
  S.explore.evalError = false;
  try {
    await fetchEval(fen);
  } catch (e) {
    if (S.explore && currentFen() === fen) S.explore.evalError = true;
  }
  if (S.explore && currentFen() === fen) { renderBoard(); renderExploreBar(); }
}

// 后台依次评估线路后面的局面，翻步时不用等
async function prefetchLine() {
  const e = S.explore;
  if (!e) return;
  for (const st of e.steps.slice(e.pos)) {
    if (S.explore !== e) return;
    try { await fetchEval(st.fen); } catch { return; }
    if (S.explore === e && currentFen() === st.fen) { renderBoard(); renderExploreBar(); }
  }
}

function exStep(d) {
  const e = S.explore;
  if (!e) return;
  stopAnim();
  const pos = Math.max(0, Math.min(e.steps.length, d === Infinity ? e.steps.length : d === -Infinity ? 0 : e.pos + d));
  if (pos === e.pos) return;
  e.pos = pos;
  onExploreChanged();
}

function exitExplore() {
  if (!S.explore) return;
  stopAnim();
  S.cur = S.explore.returnIdx ?? S.explore.baseIdx; // 回到进入推演前看的那一步
  S.explore = null;
  onExploreChanged();
}

function stopAnim() {
  S.anim++;
  if (S.playing) { S.playing = false; renderExploreBar(); }
}

// 自动往下播放推演线路，随时可以停
async function autoPlay() {
  const e = S.explore;
  if (!e) return;
  if (S.playing) { stopAnim(); return; }
  stopAnim();
  if (e.pos >= e.steps.length) e.pos = 0;
  const token = S.anim;
  S.playing = true;
  onExploreChanged();
  while (S.explore === e && token === S.anim && e.pos < e.steps.length) {
    await new Promise((r) => setTimeout(r, 900));
    if (S.explore !== e || token !== S.anim) return;
    e.pos++;
    S.selected = null; S.legal = null; S.legalFen = null;
    renderAll(); evalExplore();
  }
  if (token === S.anim) { S.playing = false; ensureLegal(currentFen()).then(renderBoard).catch(() => {}); renderExploreBar(); }
}

// 载入一条推演线路（不自动播放，用 ◀ ▶ 逐步看）。
// append = true：接在当前推演局面后面；否则从对局第 baseIdx 个局面开始。
async function loadLine(baseIdx, ucis, title, append = false) {
  stopAnim();
  const token = S.anim;
  if (!ucis || !ucis.length) return;
  const fen = append && S.explore ? currentFen() : S.game.positions[baseIdx].fen;
  let steps;
  try { steps = await api("/api/line", { fen, moves: ucis.slice(0, 12) }); } catch { return; }
  if (token !== S.anim || !steps.length) return;
  if (append && S.explore) {
    const e = S.explore;
    e.steps = e.steps.slice(0, e.pos).concat(steps);
    e.title = title;
  } else {
    S.explore = { baseIdx, returnIdx: S.cur, steps, pos: 0, title };
  }
  onExploreChanged();
  prefetchLine();
}

function renderExploreBar() {
  const bar = $("exploreBar");
  if (!S.explore) { bar.classList.add("hidden"); return; }
  bar.classList.remove("hidden");
  const e = S.explore, g = S.game;
  const base = e.baseIdx;
  const baseTxt = base === 0 ? "初始局面" : `${g.moves[base - 1].label} 之后`;
  const chips = e.steps.map((s, i) => {
    const txt = i === 0 || !s.label.includes("...") ? s.label : s.san;
    const cl = i === e.pos - 1 ? "cur" : i >= e.pos ? "future" : "";
    return `<button class="xmv ${cl}" data-xpos="${i + 1}">${esc(txt)}</button>`;
  }).join("");
  const ev = currentEval();
  const evTxt = ev ? ev.text : e.evalError ? "评估失败" : "评估中…";
  const best = ev && ev.lines && ev.lines[0];
  const fen = currentFen();
  const turn = fen.split(" ")[1] === "w" ? "白方" : "黑方";
  const atEnd = e.pos >= e.steps.length;
  const next = atEnd ? null : e.steps[e.pos];
  const lines = ev && e.pos > 0 ? (ev.lines || []).map((l, i) =>
    `<button class="line-item" data-xline="${i}"><span class="score">${esc(l.text)}</span><span class="pv">${esc(l.line)}</span></button>`).join("") : "";
  bar.innerHTML = `
    <div class="row"><b>${esc(e.title || "推演")}</b><span class="muted small">基于 ${esc(baseTxt)}</span><span class="grow"></span>
      <button class="btn small" id="xExit" title="Esc">回到对局</button></div>
    <div class="xmoves"><button class="xmv ${e.pos === 0 ? "cur" : ""}" data-xpos="0">起点</button>${chips || `<span class="muted small">（点击或拖动棋子开始走）</span>`}</div>
    <div class="row stepper">
      <button class="btn icon" id="xFirst" title="回到起点" ${e.pos === 0 ? "disabled" : ""}>⏮</button>
      <button class="btn" id="xPrev" title="上一步（←）" ${e.pos === 0 ? "disabled" : ""}>◀ 上一步</button>
      <button class="btn primary" id="xNext" title="下一步（→）" ${atEnd ? "disabled" : ""}>下一步${next ? " " + esc(next.san) : ""} ▶</button>
      <button class="btn icon" id="xLast" title="到最后" ${atEnd ? "disabled" : ""}>⏭</button>
      <button class="btn small" id="xPlay" ${e.steps.length ? "" : "disabled"}>${S.playing ? "⏸ 暂停" : "⏵ 自动播放"}</button>
      <span class="grow"></span><span class="muted small">第 ${e.pos} / ${e.steps.length} 步</span><b class="xev">${esc(evTxt)}</b>
    </div>
    <div class="row best-row">${best
      ? `<span>轮到${turn}，引擎最佳：<b class="best-san">${esc(best.san)}</b> <span class="muted">（${esc(best.text)}）</span></span><span class="grow"></span>
         <button class="btn small" id="xBest">走这步</button>`
      : `<span class="muted small">${ev ? "没有可走的着法" : "正在计算下一步最佳着法…"}</span>`}</div>
    ${lines ? `<div class="lines"><span class="lines-title">这个局面引擎推荐（点击载入，逐步推演）：</span>${lines}</div>` : ""}`;
  $("xExit").onclick = exitExplore;
  $("xFirst").onclick = () => exStep(-Infinity);
  $("xPrev").onclick = () => exStep(-1);
  $("xNext").onclick = () => exStep(1);
  $("xLast").onclick = () => exStep(Infinity);
  $("xPlay").onclick = autoPlay;
  if (best) $("xBest").onclick = playBest;
  bar.querySelectorAll("[data-xpos]").forEach((b) => b.onclick = () => { stopAnim(); e.pos = +b.dataset.xpos; onExploreChanged(); });
  bar.querySelectorAll("[data-xline]").forEach((b) => b.onclick = () => {
    const l = ev.lines[+b.dataset.xline];
    loadLine(null, l.pv_uci, `引擎线路 ${l.san}`, true);
  });
}

// ---------------------------------------------------------------- 导航
function go(idx) {
  if (!S.game) return;
  stopAnim();
  leaveRetry();
  S.explore = null;
  S.cur = Math.max(0, Math.min(S.game.moves.length, idx));
  history.replaceState(null, "", "/?" + new URLSearchParams({game: S.game.id, ply: S.cur}));
  S.selected = null; S.legal = null; S.legalFen = null;
  renderAll();
  ensureLegal(currentFen()).then(renderBoard).catch(() => {});
  loadThreat();
  document.querySelector(".analysis-col").scrollTop = 0;
  const el = document.querySelector(`.mv[data-ply="${S.cur}"]`);
  const box = $("movelist");
  if (el) { // 只滚动着法列表本身，不带动整个页面
    const top = el.offsetTop; // .movelist 是 position: relative，offsetTop 相对于它
    if (top < box.scrollTop) box.scrollTop = top - 4;
    else if (top + el.offsetHeight > box.scrollTop + box.clientHeight) box.scrollTop = top + el.offsetHeight - box.clientHeight + 4;
  } else if (S.cur === 0) box.scrollTop = 0;
}

function step(d) {
  if (S.retry) return; // 练习时不能翻步，免得看到答案
  if (S.explore) {
    if (d < 0 && S.explore.pos === 0) exitExplore();
    else exStep(d);
    return;
  }
  go(S.cur + d);
}

// ---------------------------------------------------------------- 面板
function renderAll() {
  renderBoard();
  renderRetry();
  renderExploreBar();
  renderMoveCard();
  renderCourseLinks();
  renderMoveHighlight();
  renderGraphCursor();
}

function renderTags() {
  const h = S.game.headers, me = S.game.me;
  const tag = (c) => {
    const name = c === "w" ? h.White : h.Black, elo = c === "w" ? h.WhiteElo : h.BlackElo;
    return `<span>${c === "w" ? "♔&#xFE0E;" : "♚&#xFE0E;"} ${esc(name || (c === "w" ? "白方" : "黑方"))}</span>` +
      (elo ? `<span class="elo">(${esc(elo)})</span>` : "") + (me === c ? `<span class="you">你</span>` : "");
  };
  $("tagTop").innerHTML = tag(S.flipped ? "w" : "b");
  $("tagBottom").innerHTML = tag(S.flipped ? "b" : "w");
  const op = S.game.opening ? `　${S.game.opening.cn}` : "";
  $("gameTitle").textContent = `${h.White || "白方"} vs ${h.Black || "黑方"}　${h.Result || ""}　${h.Date || ""}　${h.Termination || ""}${op}`;
}

function linesHtml(lines, baseIdx, title) {
  if (!lines || !lines.length) return "";
  return `<div class="lines"><span class="lines-title">${title}</span>` + lines.map((l, i) =>
    `<button class="line-item" data-line="${i}" data-base="${baseIdx}"><span class="score">${esc(l.text)}</span><span class="pv">${esc(l.line)}</span></button>`
  ).join("") + `</div>`;
}

function renderMoveCard() {
  const card = $("moveCard");
  const g = S.game;
  if (S.cur === 0) {
    const p = g.positions[0];
    card.innerHTML = `<div class="head"><span class="san">初始局面</span><span class="ev">${esc(p.text)}</span></div>
      <div class="sub">按 → 或点击着法开始复盘；随时可以点击或拖动棋子推演</div>${S.explore ? "" : nextBestHtml(p)}${linesHtml(p.lines, 0, "引擎推荐（点击逐步推演）：")}`;
  } else {
    const m = g.moves[S.cur - 1];
    const before = g.positions[S.cur - 1];
    const c = CLS[m.cls] || CLS.good;
    const showBest = m.best && !GOOD_SHOW.has(m.cls);
    const bad = BAD.has(m.cls);
    const after = g.positions[S.cur];
    const punish = bad && after.lines && after.lines[0];
    const who = m.color === g.me ? "你" : (m.color === "w" ? "白方" : "黑方");
    const time = m.time_spent !== undefined ? ` · 用时 ${fmtTime(m.time_spent)}${timeTag(m)}` +
      (m.clock !== undefined ? `，剩 ${fmtClock(m.clock)}` : "") : "";
    card.innerHTML = `
      <div class="head">${clsBadge(m.cls)}<span class="san">${esc(m.label)}</span><span class="name t-${m.cls}">${c.name}</span>
        <span class="ev">${esc(m.eval_after.text)}</span></div>
      <div class="sub">${who}走的 · 评估 ${esc(before.text)} → ${esc(m.eval_after.text)}${m.loss ? ` · 胜率损失 ${m.loss}%` : ""}${time}</div>
      ${m.opening ? `<div class="opening-tag">开局：${esc(m.opening)}</div>` : ""}
      <p class="hint">${esc(m.hint)}</p>
      ${bad ? `<div class="drill">
        <div class="drill-title">逐步推演这步${c.name}</div>
        <div class="actions">
          ${showBest ? `<button class="btn small primary" id="stepBest">▶ 应走的 ${esc(m.best.san)} 会怎样</button>` : ""}
          ${punish ? `<button class="btn small" id="stepPunish">▶ 走了 ${esc(m.san)} 之后会怎样</button>` : ""}
          ${m.best ? `<button class="btn small" id="retryOne" title="回到这步之前，自己找更好的着法">↻ 重试这步</button>` : ""}
        </div></div>` : ""}
      <div class="actions">
        ${showBest && !bad ? `<button class="btn small" id="stepBest">▶ 逐步推演应走的 ${esc(m.best.san)}</button>` : ""}
        <button class="btn small" id="askWhy">问 GPT：${bad ? "为什么这步不好？" : "解释这一步"}</button>
      </div>
      ${S.explore ? "" : nextBestHtml(after)}
      ${linesHtml(before.lines, S.cur - 1, "走这步之前，引擎推荐（点击逐步推演）：")}`;
    if (showBest) $("stepBest").onclick = () => loadLine(S.cur - 1, m.best.pv_uci, `应走的 ${m.best.san}`);
    if (punish) $("stepPunish").onclick = () => loadLine(S.cur, after.lines[0].pv_uci, `${m.label} 之后的引擎主线`);
    if (bad && m.best) $("retryOne").onclick = () => startRetry([m.ply]);
    $("askWhy").onclick = () => sendChat(bad
      ? `我走的 ${m.label} 为什么是“${c.name}”？引擎推荐的 ${m.best ? m.best.san : ""} 好在哪里？我当时应该注意到什么？`
      : `请解释 ${m.label} 这一步：它的目的是什么？好在哪里？`);
  }
  const nb = $("nextBest");
  if (nb) nb.onclick = () => playBest();
  const nl = $("nextLine");
  if (nl) nl.onclick = () => { const l = g.positions[S.cur].lines[0]; loadLine(S.cur, l.pv_uci, `引擎线路 ${l.san}`); };
  card.querySelectorAll("[data-line]").forEach((b) => b.onclick = () => {
    const base = +b.dataset.base;
    const l = g.positions[base].lines[+b.dataset.line];
    loadLine(base, l.pv_uci, `引擎线路 ${l.san}`);
  });
}

// 当前局面下一步的引擎最佳着法
function nextBestHtml(pos) {
  const l = pos.lines && pos.lines[0];
  if (!l) return "";
  const turn = pos.fen.split(" ")[1] === "w" ? "白方" : "黑方";
  return `<div class="next-best"><span>轮到${turn}，下一步最佳：<b class="best-san">${esc(l.san)}</b> <span class="muted">（${esc(l.text)}）</span></span>
    <span class="grow"></span><button class="btn small" id="nextBest">走这步</button><button class="btn small" id="nextLine">逐步推演</button></div>`;
}

function fmtClock(s) {
  s = Math.round(s);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function timeTag(m) {
  const tags = [];
  if (m.time_flag === "long") tags.push(`<span class="ttag long">长考</span>`);
  if (m.time_flag === "fast") tags.push(`<span class="ttag fast">很快</span>`);
  if (m.time_trouble) tags.push(`<span class="ttag trouble">时间紧张</span>`);
  return tags.join("");
}

// 棋局回顾里的“用时分析”
function timeHtml() {
  const g = S.game, t = g.time;
  if (!t) {
    return `<div class="time-sec"><div class="sec-title">用时分析</div>
      <span class="muted small">这盘棋谱里没有用时数据。在 chess.com 复制 PGN 时选带时间戳的版本（着法后面有 [%clk …][%timestamp …]），就能看每步想了多久。</span></div>`;
  }
  const v = (c, f) => (t[c] ? f(t[c]) : "-");
  const row = (label, f, title = "") =>
    `<div class="tv">${v("w", f)}</div><div class="tl" title="${esc(title)}">${label}</div><div class="tv">${v("b", f)}</div>`;
  const ph = (key) => (st) => (st.phases[key] ? `${fmtTime(st.phases[key].seconds)}<span class="muted small"> ${Math.round(st.phases[key].share)}%</span>` : "-");
  const focus = g.me || "w";
  const st = t[focus];
  const byPly = (p) => g.moves[p - 1];
  const chips = (plies, cls = "") => plies.map((p) => {
    const m = byPly(p);
    return `<button class="chip ${cls}" data-go="${p}">${clsBadge(m.cls)}${esc(m.label)}<span class="muted">${fmtTime(m.time_spent)}</span></button>`;
  }).join("");
  const who = g.me ? "你" : "白方";
  return `<div class="time-sec">
    <div class="sec-title">用时分析 <span class="muted small">（上白下黑，柱高 = 这步用时；点击跳转）</span></div>
    <svg class="time-graph" id="timeGraph" viewBox="0 0 600 70" preserveAspectRatio="none"></svg>
    <div class="time-table">
      ${row("总用时", (s) => fmtTime(s.total))}
      ${row("平均每步", (s) => fmtTime(s.avg))}
      ${row("长考次数", (s) => s.long.length, "用时 ≥ 平均的 2 倍（至少基础时间的 1/40）")}
      ${row("长考准确率", (s) => s.long_accuracy ?? "-", "长考着法的平均准确率（括号外）")}
      ${row("其余准确率", (s) => s.other_accuracy ?? "-")}
      ${PHASES.filter(([k]) => (t.w && t.w.phases[k]) || (t.b && t.b.phases[k])).map(([k, cn]) => row(`${cn}用时`, ph(k))).join("")}
      ${row("结束时剩余", (s) => (s.final_clock != null ? fmtClock(s.final_clock) : "-"))}
    </div>
    ${st ? `<ul class="time-tips">${st.insights.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>
      <div class="moments"><span class="moments-title">${who}用时最多的几步：</span>${chips(st.top)}</div>
      ${st.long_bad.length ? `<div class="moments"><span class="moments-title">长考后仍然出错：</span>${chips(st.long_bad)}</div>` : ""}
      ${st.fast_bad.length ? `<div class="moments"><span class="moments-title">走得太快的失误（≤ ${fmtTime(st.fast_threshold)}）：</span>${chips(st.fast_bad)}</div>` : ""}
      ${st.trouble_bad.length ? `<div class="moments"><span class="moments-title">时间紧张时的失误：</span>${chips(st.trouble_bad)}</div>` : ""}` : ""}
  </div>`;
}

// 用时柱状图：白方向上、黑方向下；长考描边，出错的着法按分类上色
function renderTimeGraph() {
  const svg = document.getElementById("timeGraph");
  const g = S.game;
  if (!svg || !g.time) return;
  const W = 600, H = 70, mid = H / 2, n = g.moves.length || 1;
  const max = Math.max(1, ...g.moves.map((m) => m.time_spent || 0));
  const bw = Math.max(1, W / n - 1);
  const cur = S.explore ? S.explore.baseIdx : S.cur;
  let bars = "";
  g.moves.forEach((m, i) => {
    if (m.time_spent === undefined) return;
    const h = Math.max(1, (m.time_spent / max) * (mid - 2));
    const x = (i / n) * W, y = m.color === "w" ? mid - h : mid;
    const bad = ["inaccuracy", "mistake", "blunder", "miss"].includes(m.cls);
    const fill = bad ? `var(--c-${m.cls})` : (m.color === "w" ? "#d9d6d0" : "#77726a");
    const stroke = m.time_flag === "long" ? ` stroke="#5b9bd5" stroke-width="1.4"` : "";
    const sel = m.ply === cur ? ` class="cur"` : "";
    bars += `<rect data-ply="${m.ply}" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" fill="${fill}"${stroke}${sel}>` +
      `<title>${esc(m.label)} · ${CLS[m.cls].name} · ${fmtTime(m.time_spent)}${m.clock !== undefined ? ` · 剩 ${fmtClock(m.clock)}` : ""}</title></rect>`;
  });
  svg.innerHTML = `<line x1="0" y1="${mid}" x2="${W}" y2="${mid}" stroke="#666" stroke-width=".6"/>${bars}`;
  svg.querySelectorAll("rect[data-ply]").forEach((r) => r.onclick = () => go(+r.dataset.ply));
}

function fmtTime(s) {
  if (s < 60) return `${Math.round(s)} 秒`;
  return `${Math.floor(s / 60)} 分 ${Math.round(s % 60)} 秒`;
}

function renderSummary() {
  const g = S.game, h = g.headers, me = g.me;
  const name = (c) => esc((c === "w" ? h.White : h.Black) || (c === "w" ? "白方" : "黑方"));
  const elo = (c) => (c === "w" ? h.WhiteElo : h.BlackElo);
  const player = (c) => `<div class="sp sp-${c}">
      <div class="sp-name">${name(c)}${elo(c) ? ` <span class="muted">(${esc(elo(c))})</span>` : ""}${me === c ? ` <span class="you">你</span>` : ""}</div>
      <div class="sp-acc">${g.stats[c].accuracy ?? "-"}</div><div class="muted small">准确率</div></div>`;
  const rows = CLS_ORDER.filter((k) => k !== "forced" || g.stats.w.counts.forced || g.stats.b.counts.forced).map((k) => {
    const n = (c) => g.stats[c].counts[k] || 0;
    const cell = (c) => `<button class="cnt ${n(c) ? "t-" + k : "zero"}" data-cls="${k}" data-c="${c}" ${n(c) ? "" : "disabled"}
      title="${n(c) ? "点击依次跳到这些着法" : ""}">${n(c)}</button>`;
    return `${cell("w")}<div class="cls-name">${clsBadge(k)}<span class="t-${k}">${CLS[k].name}</span></div>${cell("b")}`;
  }).join("");
  const phase = (c, ph) => {
    const p = (g.stats[c].phases || {})[ph];
    if (!p) return `<span class="muted">-</span>`;
    return `<span title="${p.accuracy != null ? "准确率 " + p.accuracy : CLS[p.grade].name}（${p.moves} 步）">${clsBadge(p.grade, "big")}</span>`;
  };
  const phaseRows = PHASES.filter(([ph]) => g.stats.w.phases?.[ph] || g.stats.b.phases?.[ph]).map(([ph, cn]) =>
    `<div class="ph-cell">${phase("w", ph)}</div>
     <button class="ph-name" data-phase="${ph}" ${g.phase_start?.[ph] != null ? "" : "disabled"}>${cn}</button>
     <div class="ph-cell">${phase("b", ph)}</div>`).join("");
  const op = g.opening;
  const focus = me || "w";
  const moments = g.moves.filter((m) => m.color === focus && (m.cls === "blunder" || m.cls === "mistake" || m.cls === "miss"));
  const good = g.moves.filter((m) => m.color === focus && (m.cls === "brilliant" || m.cls === "great"));
  const oppGifts = g.moves.filter((m) => m.color !== focus && m.cls === "blunder");
  const nRetry = retryList().length;
  const chips = (list) => list.map((m) => `<button class="chip" data-go="${m.ply}">${clsBadge(m.cls)}${esc(m.label)}</button>`).join("");
  $("summary").innerHTML = `
    <div class="card-title">棋局回顾 <span class="muted small">（深度 ${g.depth}${g.elapsed ? `，用时 ${g.elapsed} 秒` : ""}）</span></div>
    <div class="sp-row">${player("w")}${player("b")}</div>
    ${op ? `<div class="opening-row"><span class="muted">开局</span> <button class="link" data-go="${op.ply}">${esc(op.cn)}</button>
      <span class="muted small">${esc(op.eco)} · ${esc(op.en)}</span></div>` : ""}
    <div id="courseLinks" class="course-links" aria-live="polite"></div>
    <div class="cls-table">${rows}</div>
    ${phaseRows ? `<div class="ph-table">${phaseRows}</div>` : ""}
    <div class="sum-actions">
      <button class="btn small primary" id="btnRetry" ${nRetry ? "" : "disabled"} title="回到你的每个失误之前，自己找更好的着法">↻ 练习我的失误（${nRetry}）</button>
      <button class="btn small" id="btnStart">从头复盘 ▶</button>
    </div>
    ${good.length ? `<div class="moments"><span class="moments-title">${me ? "你的" : "白方的"}好棋：</span>${chips(good)}</div>` : ""}
    <div class="moments"><span class="moments-title">${me ? "你的" : "白方的"}关键失误 / 错失机会（点击跳转）：</span>
      ${chips(moments) || `<span class="muted small">没有，漂亮！</span>`}
    </div>
    ${oppGifts.length ? `<div class="moments"><span class="moments-title">对手的严重失误（看看你有没有抓住）：</span>${chips(oppGifts)}</div>` : ""}
    ${timeHtml()}`;
  const box = $("summary");
  box.querySelectorAll("[data-go]").forEach((b) => b.onclick = () => go(+b.dataset.go));
  box.querySelectorAll("[data-cls]").forEach((b) => b.onclick = () => {
    const list = g.moves.filter((m) => m.cls === b.dataset.cls && m.color === b.dataset.c);
    const cur = S.explore ? S.explore.baseIdx : S.cur;
    const next = list.find((m) => m.ply > cur) || list[0];
    if (next) go(next.ply);
  });
  box.querySelectorAll("[data-phase]").forEach((b) => b.onclick = () => go(Math.max(0, g.phase_start[b.dataset.phase])));
  $("btnRetry").onclick = () => startRetry(retryList());
  $("btnStart").onclick = () => go(1);
  renderTimeGraph();
}

function renderCourseLinks() {
  const box = $("courseLinks"), lessons = S.lessons;
  if (!box) return;
  if (!lessons) { box.textContent = "正在匹配开局课程…"; return; }
  if (lessons.error) { box.textContent = "开局课程读取失败：" + lessons.error; return; }
  const current = !S.explore && lessons.by_ply[S.cur];
  const ply = current ? S.cur : lessons.deepest;
  if (!ply) { box.textContent = "这盘棋暂未匹配到具体开局课。"; return; }
  const links = lessons.by_ply[ply].map(hit => {
    const query = new URLSearchParams({course: hit.course, line: hit.line, step: hit.step, game: S.game.id, ply});
    return `<a href="/learn?${esc(query)}">${esc(hit.name)} · ${esc(hit.title)}</a>`;
  });
  box.innerHTML = `<strong>${current ? "当前局面的开局课" : "本局对应的开局课"} · ${esc(S.game.moves[ply-1].label)}</strong>${links.join("")}`;
}

function renderMoveList() {
  const g = S.game;
  let html = "";
  for (let i = 0; i < g.moves.length; i++) {
    const m = g.moves[i];
    if (m.color === "w" || i === 0) html += `<div class="num">${m.move_number}.</div>`;
    if (i === 0 && m.color === "b") html += `<div class="mv"></div>`;
    // 走得快本身不是问题，只有快而且出错时才标出来
    const flag = m.time_flag === "long" || (m.time_flag === "fast" && BAD.has(m.cls)) ? m.time_flag : "";
    const tf = (flag ? " " + flag : "") + (m.time_trouble ? " trouble" : "");
    const t = m.time_spent !== undefined ? `<span class="time${tf}" title="${m.time_flag === "long" ? "长考" : m.time_flag === "fast" ? "走得很快" : ""}${m.time_trouble ? "（时间紧张）" : ""}">${fmtTime(m.time_spent).replace(" 秒", "s").replace(" 分 ", "m")}</span>` : "";
    html += `<div class="mv" data-ply="${m.ply}">${clsBadge(m.cls)}<span>${esc(m.san)}</span>${t}</div>`;
  }
  $("movelist").innerHTML = html;
  $("movelist").querySelectorAll(".mv[data-ply]").forEach((el) => el.onclick = () => go(+el.dataset.ply));
}

function renderMoveHighlight() {
  document.querySelectorAll(".mv.current").forEach((e) => e.classList.remove("current"));
  const ply = S.explore ? S.explore.baseIdx : S.cur;
  const el = document.querySelector(`.mv[data-ply="${ply}"]`);
  if (el) el.classList.add("current");
}

// ---------------------------------------------------------------- 评估曲线
const GW = 600, GH = 90;
function renderGraph() {
  const g = S.game, n = g.positions.length - 1 || 1;
  const pts = g.positions.map((p, i) => {
    const w = p.text === "将杀" ? (p.cp > 0 ? 100 : 0) : winPct(p.cp);
    return [(i / n) * GW, GH * (1 - w / 100)];
  });
  const area = `M0,${GH} ` + pts.map(([x, y]) => `L${x.toFixed(1)},${y.toFixed(1)}`).join(" ") + ` L${GW},${GH} Z`;
  let dots = "", phases = "";
  g.moves.forEach((m) => {
    if (!["mistake", "blunder", "miss", "brilliant", "great"].includes(m.cls)) return;
    const [x, y] = pts[m.ply];
    dots += `<circle cx="${x}" cy="${y}" r="3.2" fill="var(--c-${m.cls})" stroke="#111" stroke-width=".8"/>`;
  });
  for (const [ph, cn] of PHASES.slice(1)) {
    const at = g.phase_start && g.phase_start[ph];
    if (!at) continue;
    const x = (at / n) * GW;
    phases += `<line x1="${x}" y1="0" x2="${x}" y2="${GH}" stroke="#8a8a8a" stroke-width="1" stroke-dasharray="2 3"/>`;
  }
  $("graph").innerHTML = `<path d="${area}" fill="#ececec"/>
    <line x1="0" y1="${GH / 2}" x2="${GW}" y2="${GH / 2}" stroke="#888" stroke-width=".6" stroke-dasharray="3 3"/>${phases}
    <line id="gHover" x1="0" y1="0" x2="0" y2="${GH}" stroke="#3d8bd8" stroke-width="1.2" visibility="hidden"/>
    <line id="gCursor" x1="0" y1="0" x2="0" y2="${GH}" stroke="#7fb24a" stroke-width="2"/>${dots}`;
  // 阶段名字写在曲线上方（SVG 被横向拉伸，文字放在 HTML 里）
  $("graphPhases").innerHTML = PHASES.map(([ph, cn]) => {
    const at = g.phase_start && g.phase_start[ph];
    return at == null ? "" : `<span style="left:${(at / n) * 100}%">${cn}</span>`;
  }).join("");
  renderGraphCursor();
}

function renderGraphCursor() {
  const c = document.getElementById("gCursor");
  if (!c || !S.game) return;
  const n = S.game.positions.length - 1 || 1;
  const idx = S.explore ? S.explore.baseIdx : S.cur;
  const x = (idx / n) * GW;
  c.setAttribute("x1", x); c.setAttribute("x2", x);
  document.querySelectorAll("#timeGraph rect").forEach((r) => r.classList.toggle("cur", +r.dataset.ply === idx));
}

function graphIdx(e) {
  const r = $("graph").getBoundingClientRect();
  const n = S.game.positions.length - 1;
  return Math.max(0, Math.min(n, Math.round(((e.clientX - r.left) / r.width) * n)));
}
$("graph").addEventListener("click", (e) => { if (S.game) go(graphIdx(e)); });
$("graph").addEventListener("mousemove", (e) => {
  if (!S.game) return;
  const i = graphIdx(e), n = S.game.positions.length - 1 || 1;
  const tip = $("graphTip"), hv = document.getElementById("gHover");
  const p = S.game.positions[i], m = i ? S.game.moves[i - 1] : null;
  tip.innerHTML = m ? `${clsBadge(m.cls)}<b>${esc(m.label)}</b><span>${esc(p.text)}</span>` : `<b>初始局面</b><span>${esc(p.text)}</span>`;
  tip.classList.remove("hidden");
  const w = $("graph").clientWidth, x = (i / n) * w;
  tip.style.left = Math.max(0, Math.min(w - tip.offsetWidth, x - tip.offsetWidth / 2)) + "px";
  if (hv) { hv.setAttribute("x1", (i / n) * GW); hv.setAttribute("x2", (i / n) * GW); hv.setAttribute("visibility", "visible"); }
});
$("graph").addEventListener("mouseleave", () => {
  $("graphTip").classList.add("hidden");
  const hv = document.getElementById("gHover");
  if (hv) hv.setAttribute("visibility", "hidden");
});

// ---------------------------------------------------------------- GPT 对话
function md(text) {
  // 极简 Markdown：段落、列表、粗体、行内代码
  const lines = esc(text).split(/\r?\n/);
  let html = "", list = null;
  const inline = (s) => s.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/`([^`]+)`/g, "<code>$1</code>");
  for (const ln of lines) {
    const ul = ln.match(/^\s*[-*•]\s+(.*)/), ol = ln.match(/^\s*\d+[.)、]\s+(.*)/);
    if (ul || ol) {
      const tag = ul ? "ul" : "ol";
      if (list !== tag) { if (list) html += `</${list}>`; html += `<${tag}>`; list = tag; }
      html += `<li>${inline((ul || ol)[1])}</li>`;
      continue;
    }
    if (list) { html += `</${list}>`; list = null; }
    const hd = ln.match(/^#{1,4}\s+(.*)/);
    if (hd) html += `<p><b>${inline(hd[1])}</b></p>`;
    else if (ln.trim()) html += `<p>${inline(ln)}</p>`;
  }
  if (list) html += `</${list}>`;
  return html;
}

function plyLabel(ply) {
  if (!S.game || !ply) return "初始局面";
  const m = S.game.moves[ply - 1];
  return m ? m.label : "";
}

function renderChat(pending) {
  const log = $("chatLog");
  const chat = (S.game && S.game.chat) || [];
  if (!chat.length && !pending) {
    log.innerHTML = `<div class="empty-chat">选中一步棋，然后点下面的按钮或直接提问。<br>GPT 会结合 Stockfish 的分析给你讲解。</div>`;
    return;
  }
  log.innerHTML = chat.map((m) => {
    if (m.role === "err") return `<div class="msg err">${esc(m.text)}</div>`;
    const who = m.role === "user" ? "你" : (m.model ? `${modelName(m.model)}（${S.effortNames[m.effort] || m.effort || ""}）` : "GPT");
    const meta = `<div class="meta" data-goply="${m.ply}">${esc(who)} · ${esc(plyLabel(m.ply))} · ${esc(m.t || "")}</div>`;
    return `<div class="msg ${m.role}">${meta}${m.role === "gpt" ? md(m.text) : `<p>${esc(m.text)}</p>`}</div>`;
  }).join("") + (pending ? `<div class="msg gpt thinking">${esc(modelName($("gptModel").value))} 正在思考…（推理强度越高越慢，一般 10 秒～几分钟）</div>` : "");
  log.querySelectorAll("[data-goply]").forEach((el) => el.onclick = () => go(+el.dataset.goply));
  log.scrollTop = log.scrollHeight;
}

async function sendChat(text) {
  text = (text || "").trim();
  if (!text || !S.game || S.chatBusy) return;
  S.chatBusy = true;
  $("chatSend").disabled = true;
  const ply = S.explore ? S.explore.baseIdx : S.cur;
  let explore = null;
  if (S.explore && S.explore.pos) {
    const ev = currentEval();
    explore = { fen: currentFen(), moves: S.explore.steps.slice(0, S.explore.pos).map((s) => s.label), lines: (ev && ev.lines) || [] };
  }
  S.game.chat = S.game.chat || [];
  const tmp = { role: "user", text, ply, t: new Date().toTimeString().slice(0, 5) };
  S.game.chat.push(tmp);
  renderChat(true);
  try {
    const r = await api("/api/chat", { game_id: S.game.id, message: text, ply, explore,
      model: $("gptModel").value, effort: $("gptEffort").value });
    S.game.chat.push({ role: "gpt", text: r.answer, ply, t: new Date().toTimeString().slice(0, 5), model: r.model, effort: r.effort });
  } catch (e) {
    S.game.chat.push({ role: "err", text: e.message });
  } finally {
    S.chatBusy = false;
    $("chatSend").disabled = false;
    renderChat(false);
  }
}

$("chatForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const t = $("chatText").value;
  $("chatText").value = "";
  sendChat(t);
});
$("chatText").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); $("chatForm").requestSubmit(); }
});
$("quick").addEventListener("click", (e) => {
  const b = e.target.closest("[data-q]");
  if (b) sendChat(b.dataset.q);
});
$("chatReset").onclick = async () => {
  if (!S.game || S.chatBusy) return;
  if (!confirm("清空这盘棋的 GPT 对话？")) return;
  await api("/api/chat/reset", { game_id: S.game.id });
  S.game.chat = [];
  renderChat(false);
};

// ---------------------------------------------------------------- 模型选择
function modelName(slug) {
  const m = S.gptModels.find((x) => x.slug === slug);
  return m ? m.name : slug || "GPT";
}

function fillEfforts(keep) {
  const m = S.gptModels.find((x) => x.slug === $("gptModel").value);
  if (!m) return;
  const want = m.efforts.includes(keep) ? keep : (m.efforts.includes(m.default_effort) ? m.default_effort : m.efforts[0]);
  $("gptEffort").innerHTML = m.efforts.map((e) =>
    `<option value="${e}" ${e === want ? "selected" : ""}>${esc(S.effortNames[e] || e)}（${e}）</option>`).join("");
}

function initGptPicker(c) {
  S.gptModels = c.gpt_models || [];
  S.effortNames = c.effort_names || {};
  // config.json 的默认值变了，就丢掉以前存的选择，用新的默认值
  const defKey = `${c.gpt_model}/${c.gpt_effort}`;
  if (recall("gptDefault") !== defKey) {
    try { localStorage.removeItem("gptModel"); localStorage.removeItem("gptEffort"); } catch { /* 忽略 */ }
    store("gptDefault", defKey);
  }
  const savedModel = recall("gptModel"), savedEffort = recall("gptEffort");
  const model = S.gptModels.some((m) => m.slug === savedModel) ? savedModel : c.gpt_model;
  $("gptModel").innerHTML = S.gptModels.map((m) =>
    `<option value="${esc(m.slug)}" title="${esc(m.description)}" ${m.slug === model ? "selected" : ""}>${esc(m.name)}</option>`).join("");
  fillEfforts(savedModel === model && savedEffort ? savedEffort : c.gpt_effort);
  $("gptModel").onchange = () => { fillEfforts($("gptEffort").value); store("gptModel", $("gptModel").value); store("gptEffort", $("gptEffort").value); };
  $("gptEffort").onchange = () => store("gptEffort", $("gptEffort").value);
}

// ---------------------------------------------------------------- 加载对局
function loadGame(g, ply = 0) {
  if (S.retry) { S.retry = null; document.body.classList.remove("retrying"); }
  S.game = g;
  S.lessons = null;
  S.flipped = g.me === "b";
  S.explore = null;
  store("lastGame", g.id);
  renderTags();
  renderSummary();
  renderMoveList();
  renderGraph();
  renderChat(false);
  go(ply);
  api(`/api/game/${encodeURIComponent(g.id)}/lessons`).then(lessons => {
    if (S.game === g) { S.lessons = lessons; renderCourseLinks(); }
  }).catch(error => {
    if (S.game === g) { S.lessons = {error: error.message}; renderCourseLinks(); }
  });
}

async function openGame(id, ply = 0) {
  const g = await api(`/api/game/${encodeURIComponent(id)}`);
  loadGame(g, ply);
}

// 新对局弹窗
function openModal(id) { $(id).classList.remove("hidden"); }
function closeModal(id) { $(id).classList.add("hidden"); }
document.querySelectorAll("[data-close]").forEach((b) => b.onclick = () => b.closest(".modal").classList.add("hidden"));
document.querySelectorAll(".modal").forEach((m) => m.addEventListener("mousedown", (e) => { if (e.target === m && S.game) m.classList.add("hidden"); }));

$("btnNew").onclick = () => { $("analyzeError").classList.add("hidden"); openModal("modalNew"); setTimeout(() => $("pgnText").focus(), 50); };

function readFile(file) {
  const fr = new FileReader();
  fr.onload = () => { $("pgnText").value = fr.result; };
  fr.readAsText(file, "utf-8");
}
$("fileInput").onchange = (e) => { if (e.target.files[0]) readFile(e.target.files[0]); e.target.value = ""; };
const ta = $("pgnText");
ta.addEventListener("dragover", (e) => { e.preventDefault(); ta.classList.add("drag"); });
ta.addEventListener("dragleave", () => ta.classList.remove("drag"));
ta.addEventListener("drop", (e) => {
  ta.classList.remove("drag");
  if (e.dataTransfer.files[0]) { e.preventDefault(); readFile(e.dataTransfer.files[0]); }
});

$("btnAnalyze").onclick = async () => {
  const pgn = $("pgnText").value.trim();
  const err = $("analyzeError");
  err.classList.add("hidden");
  if (!pgn) { err.textContent = "先粘贴棋谱。"; err.classList.remove("hidden"); return; }
  const btn = $("btnAnalyze");
  btn.disabled = true;
  const prog = $("progress");
  try {
    const r = await api("/api/analyze", { pgn, preset: $("preset").value, force: $("force").checked, me: $("meSel").value || null });
    if (!r.cached) {
      prog.classList.remove("hidden");
      for (;;) {
        await new Promise((res) => setTimeout(res, 400));
        const j = await api(`/api/job/${r.job_id}`);
        const pct = Math.round((j.done / j.total) * 100);
        $("progressBar").style.width = pct + "%";
        $("progressText").textContent = `Stockfish 分析中 ${j.done} / ${j.total} 个局面`;
        if (j.status === "error") throw new Error(j.error);
        if (j.status === "done") break;
      }
    }
    await openGame(r.game_id);
    closeModal("modalNew");
    $("pgnText").value = "";
    $("force").checked = false;
  } catch (e) {
    err.textContent = e.message;
    err.classList.remove("hidden");
  } finally {
    btn.disabled = false;
    prog.classList.add("hidden");
    $("progressBar").style.width = "0";
  }
};

// 历史
$("btnHistory").onclick = async () => {
  openModal("modalHistory");
  const box = $("historyList");
  box.innerHTML = `<span class="muted">读取中…</span>`;
  try {
    const items = await api("/api/history");
    if (!items.length) { box.innerHTML = `<span class="muted">还没有分析过的对局。</span>`; return; }
    box.innerHTML = items.map((it) => `
      <div class="item" data-id="${it.id}">
        <div><b>${esc(it.white)}</b> vs <b>${esc(it.black)}</b>　${esc(it.result || "")}<div class="muted small">${esc(it.date || "")}${it.opening ? " · " + esc(it.opening) : ""} · 分析于 ${esc(it.analyzed_at)}</div></div>
        <div class="muted small">${it.me ? "执" + (it.me === "w" ? "白" : "黑") : ""}</div>
        <div class="acc">${it.accuracy ?? ""}</div>
      </div>`).join("");
    box.querySelectorAll(".item").forEach((el) => el.onclick = async () => {
      await openGame(el.dataset.id);
      closeModal("modalHistory");
    });
  } catch (e) {
    box.innerHTML = `<div class="error">${esc(e.message)}</div>`;
  }
};

// 导航按钮和键盘
$("navStart").onclick = () => go(0);
$("navPrev").onclick = () => step(-1);
$("navNext").onclick = () => step(1);
$("navEnd").onclick = () => S.game && go(S.game.moves.length);
$("navFlip").onclick = () => { if (!S.game) return; S.flipped = !S.flipped; renderTags(); renderBoard(); };
$("optBest").onchange = renderArrows;
function applyLook() {
  S.pieceStyle = $("pieceStyle").value;
  document.body.dataset.board = $("boardTheme").value;
  store("pieceStyle2", S.pieceStyle); store("boardTheme", $("boardTheme").value);
  renderBoard();
}
$("pieceStyle").value = recall("pieceStyle2") || "classic"; // 换了新键：默认改成经典棋子
$("boardTheme").value = recall("boardTheme") || "blue";
$("pieceStyle").onchange = applyLook;
$("boardTheme").onchange = applyLook;
S.pieceStyle = $("pieceStyle").value;
document.body.dataset.board = $("boardTheme").value;
$("optNext").checked = recall("optNext") !== "0";
$("optThreat").checked = recall("optThreat") === "1";
$("optThreat").onchange = () => { store("optThreat", $("optThreat").checked ? "1" : "0"); loadThreat(); renderArrows(); };
$("optNext").onchange = () => { store("optNext", $("optNext").checked ? "1" : "0"); renderArrows(); };

document.addEventListener("keydown", (e) => {
  if (!S.game || e.target.closest("textarea, input, select")) return;
  if (!document.querySelector(".modal:not(.hidden)")) {
    if (e.key === "ArrowLeft") { step(-1); e.preventDefault(); }
    else if (e.key === "ArrowRight") { step(1); e.preventDefault(); }
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(S.game.moves.length);
    else if (e.key === "f" || e.key === "F") $("navFlip").click();
    else if (e.key === "Escape") { if (S.retry) exitRetry(); else exitExplore(); }
    else if (e.key === " " && S.explore) { autoPlay(); e.preventDefault(); }
  } else if (e.key === "Escape" && S.game) {
    document.querySelectorAll(".modal").forEach((m) => m.classList.add("hidden"));
  }
});

// ---------------------------------------------------------------- 启动
(async function init() {
  buildBoard();
  try {
    const c = await api("/api/config");
    $("preset").value = c.default_preset;
    initGptPicker(c);
    $("gptInfo").textContent = c.gpt_available ? "提问会通过 Codex CLI 发送棋谱、引擎分析和问题" : "没找到 Codex CLI，GPT 对话不可用";
  } catch { /* 忽略 */ }
  const params = new URLSearchParams(location.search);
  const last = params.get("game") || recall("lastGame");
  if (last) {
    try {
      if (!/^[a-f0-9]{12}$/.test(last)) throw new Error("对局编号无效");
      await openGame(last, /^\d+$/.test(params.get("ply") || "") ? Number(params.get("ply")) : 0);
      return;
    } catch (e) {
      if (params.has("game")) {
        $("analyzeError").textContent = e.message;
        $("analyzeError").classList.remove("hidden");
      }
    }
  }
  renderChat(false);
  openModal("modalNew");
})();
