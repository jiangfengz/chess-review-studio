"use strict";

const $ = id => document.getElementById(id);
const esc = value => String(value).replace(/[&<>"']/g, c => ({"&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;"})[c]);
const startFen = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
const files = "abcdefgh", pieceNames = {p:"兵", n:"马", b:"象", r:"车", q:"后", k:"王"};
const storageKey = "watchMoves.v1";
const evaluations = new Map();
let game = null, cursor = 0, preview = null, selected = null, flipped = false, busy = false;
let position = null; // 当前所见局面的合法着法和终局状态，可能与实战末步不同。
const redoMoves = [], viewHistory = [];
let trialUndo = [], trialRedo = [];
let target = null, analyzing = false, engineError = "";
let drag = null;

async function post(path, body) {
  const response = await fetch("/api/watch/" + path, {method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(body)});
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "请求失败，请重试。");
  return data;
}

function notice(message = "") {
  $("notice").textContent = message;
  $("notice").hidden = !message;
}

function atLiveEnd() { return game && !preview && cursor === game.moves.length; }
function canPlay() { return position && !busy && !position.outcome; }
function viewPly() { return preview ? preview.pos : cursor; }
function viewLength() { return preview ? preview.steps.length : game?.moves.length || 0; }

function actualMoves() { return game ? game.moves.map(m => m.uci) : []; }
function currentStep() {
  return (preview && preview.pos > 0) ? preview.steps[preview.pos - 1] : game?.moves[cursor - 1];
}
function currentFen() { return currentStep()?.fen || game?.start_fen || startFen; }
function startLabel() {
  const fen = game?.start_fen || startFen;
  return fen === startFen ? "初始局面" : "摆棋起点（第 " + fen.split(" ")[5] + " 回合）";
}

function renderEvalBar() {
  const data = target && evaluations.get(target.key);
  const outcome = position?.outcome || data?.outcome;
  let ev = null;
  if (outcome) {
    const cp = outcome.winner === "w" ? 10000 : outcome.winner === "b" ? -10000 : 0;
    ev = {cp, text: cp ? "将杀" : "和棋"};
  } else if (data?.lines.length) {
    const score = data.lines[0].score; // 观赛接口返回白方视角的兵值或 M / -M 杀棋记号。
    const cp = score.includes("M") ? (score.startsWith("-") ? -10000 : 10000) : Math.round(Number(score) * 100);
    if (Number.isFinite(cp)) ev = {cp, text: score};
  }
  paintEvalBar($("evalbar"), ev, flipped, engineError || "正在评估当前局面");
}

function renderArrows() {
  const lineMove = preview?.steps[preview.pos]?.uci;
  const bestMove = target && evaluations.get(target.key)?.lines[0]?.steps[0]?.uci;
  let arrows = "";
  if ($("optNext").checked && !position?.outcome) {
    if (lineMove) arrows += boardArrow(lineMove, "line", flipped);
    if (bestMove && bestMove !== lineMove) arrows += boardArrow(bestMove, "next", flipped);
  }
  $("arrowLayer").innerHTML = arrows;
}

function placementPieces(placement) {
  return Array.from(placement.replaceAll("/", "").replace(/[1-8]/g, n => ".".repeat(+n)));
}

function boardSquares(pieces, rotated, decorate) {
  const cells = [];
  for (let i = 0; i < 64; i++) {
    const offset = rotated ? 63 - i : i;
    const row = Math.floor(offset / 8), file = offset % 8;
    const sq = files[file] + (8 - row), char = pieces[offset], piece = char.toLowerCase();
    const color = char === char.toUpperCase() ? "w" : "b";
    const classes = ["sq", (row + file) % 2 ? "dark" : "light"];
    const marker = decorate(sq, char, classes);
    const rank = i % 8 === 0 ? `<span class="coord rank">${8-row}</span>` : "";
    const letter = i >= 56 ? `<span class="coord file">${files[file]}</span>` : "";
    const label = sq + (char === "." ? " 空格" : (color === "w" ? " 白" : " 黑") + pieceNames[piece]);
    cells.push(`<button type="button" data-sq="${sq}" aria-label="${label}" class="${classes.join(" ")}">${rank}${letter}${char === "." ? "" : boardPiece(color, piece, $("pieceStyle").value)}${marker}</button>`);
  }
  return cells.join("");
}

function renderBoard() {
  const last = currentStep();
  const [placement, turn] = currentFen().split(" ");
  const targets = new Set(selected && canPlay() ? position.legal.filter(u => u.startsWith(selected)).map(u => u.slice(2,4)) : []);
  $("squares").innerHTML = boardSquares(placementPieces(placement), flipped, (sq, char, classes) => {
    if (last && [last.uci.slice(0,2), last.uci.slice(2,4)].includes(sq)) classes.push("last");
    if (selected === sq) classes.push("selected");
    if (drag?.ghost && drag.from === sq) classes.push("drag-from");
    if ((position?.check || /[+#]$/.test(last?.san || "")) && char === (turn === "w" ? "K" : "k")) classes.push("check");
    return targets.has(sq) ? `<span class="${char === "." ? "dot" : "ring"}"></span>` : "";
  });
  const outcome = position?.outcome;
  $("turn").textContent = outcome ? outcome.reason + " · " + outcome.result : (turn === "w" ? "白方" : "黑方") + "走棋";
  const mode = preview ? "推演" : game && cursor < game.moves.length ? "回看" : "实战";
  $("positionLabel").textContent = mode + " · " + (last?.label || startLabel());
  renderArrows();
}

function renderControls() {
  const ply = viewPly(), end = viewLength();
  $("first").disabled = $("prev").disabled = busy || ply === 0;
  $("last").disabled = $("next").disabled = busy || ply === end;
  $("stepCount").textContent = ply + " / " + end;
  $("backView").disabled = busy || !viewHistory.length;
  $("exploreBar").hidden = !preview;
  $("exitLine").disabled = $("backLive").disabled = busy;
  $("backLive").hidden = !game || cursor === game.moves.length;
  $("startTrial").hidden = !!preview;
  $("startTrial").disabled = !canPlay();
  $("undo").textContent = preview ? "撤销试走" : "撤销末着";
  $("redo").textContent = preview ? "恢复试走" : "恢复末着";
  $("undo").disabled = busy || (preview ? !trialUndo.length : !atLiveEnd() || !end);
  $("redo").disabled = busy || (preview ? !trialRedo.length : !atLiveEnd() || !redoMoves.length);
  $("newGame").disabled = $("openSetup").disabled = $("openScreenshot").disabled = $("setupFields").disabled = busy;
  $("notation").disabled = $("submitMove").disabled = !canPlay();
  const trial = game && !atLiveEnd();
  $("entryLabel").textContent = trial ? "推演着法" : "录入实战着法";
  $("submitMove").textContent = trial ? "试走" : "录入";
  $("entryHint").textContent = trial ? "从当前局面试走，实战棋谱会保留。"
    : "可拖动棋子、依次点起点和终点，或输入棋谱记号。";
}

function renderSheet() {
  const box = $("scoreSheet");
  box.innerHTML = game?.moves.length ? game.moves.map((m, i) =>
    `<button type="button" class="ply" data-index="${i + 1}" aria-current="${i + 1 === cursor ? "step" : "false"}">${esc(m.label)}</button>`).join("")
    : '<span class="muted small">尚未录入着法</span>';
  const active = box.querySelector('[aria-current="step"]');
  if (active && active.offsetTop > box.offsetTop + box.clientHeight) box.scrollTop = active.offsetTop - box.offsetTop - box.clientHeight + active.offsetHeight;
  if (preview) {
    $("variationBase").textContent = "推演 · 从" + (game.moves[cursor - 1]?.label || startLabel()) + "开始";
    $("trialMoves").innerHTML = ["起点", ...preview.steps.map(s => s.label)].map((label, i) =>
      `<button type="button" class="xmv ${i === preview.pos ? "cur" : i > preview.pos ? "future" : ""}" data-pos="${i}" aria-current="${i === preview.pos ? "step" : "false"}">${esc(label)}</button>`).join("");
  }
}

function renderCandidates() {
  const data = target && evaluations.get(target.key);
  const box = $("candidates");
  box.replaceChildren();
  if (!data) {
    $("engineStatus").textContent = engineError || (target ? "正在计算当前局面…" : "等待读取棋谱…");
    if (engineError) {
      const retry = document.createElement("button");
      retry.className = "btn small"; retry.textContent = "重试分析"; retry.onclick = () => {
        engineError = ""; renderCandidates(); renderEvalBar(); runAnalysis();
      };
      box.appendChild(retry);
    }
    return;
  }
  const rootLabel = currentStep()?.label || startLabel();
  $("engineStatus").textContent = data.outcome ? data.outcome.reason + " · " + data.outcome.result
    : [rootLabel, data.opening?.cn, "点击变化中的着法可在棋盘上推演"].filter(Boolean).join(" · ");
  box.innerHTML = data.lines.map((line, i) => {
    const first = line.steps[0], lesson = line.lesson;
    const steps = line.steps.map((s, j) =>
      `<button class="ply" type="button" data-line="${i}" data-step="${j+1}">${esc(s.label)}</button>`).join("");
    const reply = line.ideas.slice(1).map((idea, j) => `<p><b>${j === 0 ? "对手应对" : "接着可走"} · ${esc(line.steps[j+1].label)}</b>　${esc(idea)}。</p>`).join("");
    const lessonUrl = lesson && "/learn?" + new URLSearchParams({course:lesson.course, line:lesson.line, step:lesson.step});
    return `<article class="candidate">
      <div class="candidate-heading"><span class="rank">${i === 0 ? "首选" : "候选 " + (i+1)}</span><h3>${esc(first.san)}</h3>
        <strong>${esc(line.score)}</strong><span class="muted small">深度 ${line.depth ?? "—"}</span></div>
      <p>${esc(line.ideas[0])}。</p><div class="variation">${steps}</div>
      ${reply || lesson ? `<details ${i === 0 ? "open" : ""}><summary>变化思路</summary>${reply}
        ${lesson ? `<p><a href="${esc(lessonUrl)}">课程讲解 · ${esc(lesson.name)}</a>　${esc(lesson.text)}</p>` : ""}</details>` : ""}</article>`;
  }).join("");
}

// 每页只占一个引擎任务。缓存区分起点和从该起点开始的完整着法。
async function runAnalysis() {
  const job = target;
  if (analyzing || !job || evaluations.has(job.key)) return;
  analyzing = true;
  try {
    const data = await post("analysis", {start_fen:job.start_fen, moves:job.moves});
    evaluations.set(job.key, data);
    if (evaluations.size > 160) {
      for (const key of evaluations.keys()) {
        if (key !== target.key && key !== job.key) { evaluations.delete(key); break; }
      }
    }
  } catch (err) {
    if (target.key === job.key) engineError = err.message;
  } finally {
    analyzing = false;
    if (target.key === job.key) { renderCandidates(); renderEvalBar(); renderArrows(); }
    else runAnalysis();
  }
}

async function loadPosition(job) {
  try {
    const data = await post("state", {start_fen:job.start_fen, moves:job.moves});
    if (job !== target) return;
    position = data;
    renderBoard(); renderControls(); renderEvalBar();
  } catch (err) {
    if (job !== target) return;
    notice(err.message);
    const retry = document.createElement("button");
    retry.className = "btn small"; retry.textContent = "重试读取局面";
    retry.onclick = () => { notice(); loadPosition(job); };
    $("notice").append(" ", retry);
  }
}

function refreshPosition(known = null) {
  cancelDrag();
  notice(); selected = null; engineError = "";
  const moves = actualMoves().slice(0, cursor);
  if (preview) moves.push(...preview.steps.slice(0, preview.pos).map(s => s.uci));
  target = {key:game.start_fen + "|" + moves.join(" "), start_fen:game.start_fen, moves};
  position = known || (cursor === game.moves.length && !preview?.pos ? game : null);
  renderBoard(); renderControls(); renderSheet(); renderCandidates(); renderEvalBar();
  if (!position) loadPosition(target);
  runAnalysis();
}

function go(ply) {
  cursor = ply; preview = null;
  trialUndo.length = trialRedo.length = 0;
  refreshPosition();
}

function rememberView() {
  viewHistory.push({cursor, preview, undo:trialUndo.slice(), redo:trialRedo.slice()});
  if (viewHistory.length > 40) viewHistory.shift();
}

function browseGame(ply) {
  if (!preview && cursor === ply) return;
  rememberView(); go(ply);
}

$("backView").onclick = () => {
  const prior = viewHistory.pop();
  cursor = prior.cursor; preview = prior.preview;
  trialUndo = prior.undo; trialRedo = prior.redo;
  refreshPosition();
};

function setVariation(steps, pos, known = null) {
  trialUndo.push(preview || {steps:[], pos:0});
  trialRedo.length = 0;
  preview = {steps, pos};
  refreshPosition(known);
}

async function changeState(moves, entry, commit, start = game?.start_fen || startFen, showError = notice) {
  if (busy) return;
  cancelDrag();
  busy = true; notice(); renderControls();
  try {
    const data = await post("state", {start_fen:start, moves, entry});
    commit(data);
    $("notation").value = "";
    return true;
  } catch (err) {
    showError(err.message);
    return false;
  } finally { busy = false; renderControls(); }
}

function updateGame(moves, entry, action = "record", start = game?.start_fen || startFen, showError = notice) {
  return changeState(moves, entry, data => {
    if (action === "undo") redoMoves.push(game.moves.at(-1).uci);
    else if (action === "redo") redoMoves.pop();
    else redoMoves.length = 0;
    viewHistory.length = 0;
    game = data;
    go(game.moves.length);
    if (action !== "load") {
      try { localStorage.setItem(storageKey, JSON.stringify({start_fen:game.start_fen, moves:actualMoves()})); }
      catch { notice("浏览器无法保存棋谱，关闭页面前请保留着法。"); }
    }
  }, start, showError);
}

function enterMove(entry) {
  if (!canPlay()) return;
  if (atLiveEnd()) return updateGame(actualMoves(), entry);
  return changeState(target.moves, entry, data => {
    const steps = data.moves.slice(cursor);
    setVariation(steps, steps.length, data);
  });
}

function playSquares(from, to) {
  const matches = position.legal.filter(u => u.startsWith(from + to));
  if (!matches.length) return false;
  if (matches.length === 1) enterMove(matches[0]);
  else {
    $("promotionOptions").innerHTML = matches.map(u => `<button class="btn" data-uci="${u}">${pieceNames[u[4]]}</button>`).join("");
    $("promotion").showModal();
  }
  return true;
}

function selectSquare(sq) {
  if (!canPlay()) return;
  if (!sq || (selected && playSquares(selected, sq))) return;
  selected = selected !== sq && position.legal.some(u => u.startsWith(sq)) ? sq : null;
  renderBoard();
}

function cancelDrag() {
  if (!drag) return;
  const {pointer, ghost, over} = drag;
  drag = null;
  ghost?.remove();
  over?.classList.remove("drag-over");
  if ($("board").hasPointerCapture(pointer)) $("board").releasePointerCapture(pointer);
  if (ghost) { selected = null; renderBoard(); }
}

function pieceDragGhost(piece, board, container) {
  const ghost = document.createElement("div");
  ghost.className = "drag-ghost";
  ghost.setAttribute("aria-hidden", "true");
  const size = board.clientWidth / 8;
  ghost.style.width = ghost.style.height = size + "px";
  ghost.style.fontSize = size * .78 + "px";
  ghost.append(piece.cloneNode(true));
  container.append(ghost);
  return ghost;
}

function initBoardInput() {
  const board = $("board");
  const squareAt = (x, y) => {
    const cell = document.elementFromPoint(x, y)?.closest("[data-sq]");
    return cell && board.contains(cell) ? cell : null;
  };
  board.addEventListener("pointerdown", e => {
    const cell = e.target.closest("[data-sq]");
    if (!cell || !e.isPrimary || e.button !== 0 || drag || !canPlay()) return;
    const from = cell.dataset.sq;
    const piece = position.legal.some(u => u.startsWith(from)) ? cell.querySelector(".piece-svg, .piece") : null;
    drag = {pointer:e.pointerId, from, x:e.clientX, y:e.clientY, piece, ghost:null, over:null};
    board.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  board.addEventListener("pointermove", e => {
    if (drag?.pointer !== e.pointerId || !drag.piece) return;
    if (!drag.ghost) {
      if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 5) return;
      drag.ghost = pieceDragGhost(drag.piece, board, document.body);
      selected = drag.from;
      renderBoard();
    }
    drag.ghost.style.transform = `translate(${e.clientX}px, ${e.clientY}px) translate(-50%, -50%)`;
    const cell = squareAt(e.clientX, e.clientY);
    if (cell !== drag.over) {
      drag.over?.classList.remove("drag-over");
      drag.over = cell;
      if (cell && position.legal.some(u => u.startsWith(drag.from + cell.dataset.sq))) cell.classList.add("drag-over");
    }
  });
  board.addEventListener("pointerup", e => {
    if (drag?.pointer !== e.pointerId) return;
    const {from, ghost} = drag;
    const to = squareAt(e.clientX, e.clientY)?.dataset.sq;
    cancelDrag();
    if (!canPlay() || !to) return;
    if (from === to) selectSquare(from);
    else if (ghost) playSquares(from, to);
  });
  for (const event of ["pointercancel", "lostpointercapture"]) {
    board.addEventListener(event, e => { if (drag?.pointer === e.pointerId) cancelDrag(); });
  }
  window.addEventListener("blur", cancelDrag);
  // 指针输入由 pointerup 处理；原生按钮的键盘 / 辅助技术激活仍从 click 进入。
  board.addEventListener("click", e => { if (e.detail === 0) selectSquare(e.target.closest("[data-sq]")?.dataset.sq); });
}
$("promotionOptions").onclick = e => {
  const move = e.target.closest("[data-uci]")?.dataset.uci;
  if (move) { $("promotion").close(); enterMove(move); }
};
$("cancelPromotion").onclick = () => $("promotion").close();
$("entryForm").onsubmit = async e => {
  e.preventDefault();
  if (!canPlay()) return;
  await enterMove($("notation").value.trim());
  if (canPlay()) $("notation").focus();
};
$("scoreSheet").onclick = e => {
  const button = e.target.closest("[data-index]");
  if (!busy && button) browseGame(Number(button.dataset.index));
};
$("candidates").onclick = e => {
  const button = e.target.closest("[data-line]");
  if (busy || !button) return;
  const line = evaluations.get(target.key).lines[+button.dataset.line];
  const prefix = preview ? preview.steps.slice(0, preview.pos) : [];
  rememberView();
  setVariation(prefix.concat(line.steps), prefix.length + Number(button.dataset.step));
};
$("startTrial").onclick = () => {
  rememberView();
  preview = {steps:[], pos:0};
  refreshPosition(position);
};
function navigate(ply) {
  if (busy || !game || ply < 0 || ply > viewLength() || ply === viewPly()) return;
  if (!preview) { browseGame(ply); return; }
  rememberView();
  preview = {...preview, pos:ply};
  refreshPosition();
}
$("trialMoves").onclick = e => {
  const button = e.target.closest("[data-pos]");
  if (button) navigate(Number(button.dataset.pos));
};
$("first").onclick = () => navigate(0);
$("prev").onclick = () => navigate(viewPly() - 1);
$("next").onclick = () => navigate(viewPly() + 1);
$("last").onclick = () => navigate(viewLength());
$("exitLine").onclick = () => browseGame(cursor);
$("backLive").onclick = () => browseGame(game.moves.length);
$("flip").onclick = () => { cancelDrag(); flipped = !flipped; renderBoard(); renderEvalBar(); };
function editHistory(redo) {
  if (preview) {
    const from = redo ? trialRedo : trialUndo, to = redo ? trialUndo : trialRedo;
    if (!from.length) return;
    to.push(preview); preview = from.pop(); refreshPosition();
  } else if (atLiveEnd()) {
    if (redo) updateGame(actualMoves().concat(redoMoves.at(-1)), undefined, "redo");
    else updateGame(actualMoves().slice(0, -1), undefined, "undo");
  }
}
$("undo").onclick = () => editHistory(false);
$("redo").onclick = () => editHistory(true);
$("newGame").onclick = () => {
  if ((!game || game.moves.length || game.start_fen !== startFen) && !confirm("清空当前观赛棋谱，从初始局面重新录入？")) return;
  updateGame([], undefined, "record", startFen);
};

$("optNext").onchange = renderArrows;
function applyLook() {
  document.body.dataset.board = $("boardTheme").value;
  try {
    localStorage.setItem("boardTheme", $("boardTheme").value);
    localStorage.setItem("pieceStyle2", $("pieceStyle").value);
  } catch { /* 仍可在本页切换外观 */ }
  cancelDrag(); renderBoard();
}
$("pieceStyle").onchange = $("boardTheme").onchange = applyLook;

document.addEventListener("keydown", e => {
  if (!game || busy || e.defaultPrevented || e.isComposing || e.altKey || $("promotion").open || $("setupDialog").open ||
      e.target.closest("input, select, textarea, [contenteditable=true]")) return;
  let id;
  if (e.ctrlKey || e.metaKey) {
    if (e.key.toLowerCase() === "z") id = e.shiftKey ? "redo" : "undo";
    else if (e.key.toLowerCase() === "y") id = "redo";
  } else {
    id = {ArrowLeft:"prev", ArrowRight:"next", Home:"first", End:"last", f:"flip", F:"flip"}[e.key];
    if (e.key === "Escape" && preview) id = "exitLine";
  }
  if (id) { e.preventDefault(); $(id).click(); }
});

(function init() {
  initBoardInput();
  renderBoard(); renderControls();
  let saved = [];
  try {
    $("boardTheme").value = localStorage.getItem("boardTheme") || "blue";
    $("pieceStyle").value = localStorage.getItem("pieceStyle2") || "classic";
    saved = JSON.parse(localStorage.getItem(storageKey) || "[]");
  } catch (err) {
    if (err instanceof SyntaxError) { notice("保存的观赛棋谱无法读取，可点“新一盘”重新开始。"); return; }
  }
  document.body.dataset.board = $("boardTheme").value;
  if (Array.isArray(saved)) updateGame(saved, undefined, "load", startFen);
  else if (typeof saved?.start_fen === "string" && Array.isArray(saved.moves)) {
    updateGame(saved.moves, undefined, "load", saved.start_fen);
  } else notice("保存的观赛棋谱无法读取，可点“新一盘”重新开始。");
})();
