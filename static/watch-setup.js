"use strict";

// 摆棋草稿仅在对话框内使用，提交成功才替换实战棋谱。
(() => {
  const dialog = $("setupDialog");
  const emptyFen = "8/8/8/8/8/8/8/8 w - - 0 1";
  let originalFen, pieces, tool, source, rotated, pointer;

  function indexOf(sq) { return (8 - Number(sq[1])) * 8 + files.indexOf(sq[0]); }
  function pieceName(piece) {
    return (piece === piece.toUpperCase() ? "白" : "黑") + pieceNames[piece.toLowerCase()];
  }
  function showError(message = "") {
    $("setupError").textContent = message;
    $("setupError").hidden = !message;
  }

  function renderSquares() {
    const focused = $("setupSquares").contains(document.activeElement) && document.activeElement.dataset.sq;
    $("setupSquares").innerHTML = boardSquares(pieces, rotated, (sq, char, classes) => {
      if (sq === source) classes.push("selected");
      return "";
    });
    if (focused) $("setupSquares").querySelector(`[data-sq="${focused}"]`).focus({preventScroll:true});
  }

  function selectTool(next) {
    tool = next;
    source = null;
    for (const button of dialog.querySelectorAll("[data-tool]")) {
      button.setAttribute("aria-pressed", String(button.dataset.tool === tool));
    }
    $("setupHint").textContent = tool === "remove" ? "点棋盘上的棋子即可移除。"
      : tool === "move" ? "点棋子，再点目标格，也可以直接拖动棋子。"
      : "已选" + pieceName(tool) + "。点棋格放置，可连续摆放同一种棋子。";
    renderSquares();
  }

  function loadDraft(fen) {
    originalFen = fen;
    const [placement, turn, , , , number] = fen.split(" ");
    pieces = placementPieces(placement);
    $("setupTurn").value = turn;
    $("setupNumber").value = fen === emptyFen || fen === startFen ? "" : number;
    showError();
    selectTool(fen === emptyFen ? "K" : "move");
  }

  function draftFen() {
    const ranks = [];
    for (let i = 0; i < 64; i += 8) {
      ranks.push(pieces.slice(i, i + 8).join("").replace(/\.+/g, blanks => blanks.length));
    }
    let flags = "";
    for (const rank of ["1", "8"]) {
      const white = rank === "1", rook = white ? "R" : "r";
      if (pieces[indexOf("e" + rank)] !== (white ? "K" : "k")) continue;
      if (pieces[indexOf("h" + rank)] === rook) flags += white ? "K" : "k";
      if (pieces[indexOf("a" + rank)] === rook) flags += white ? "Q" : "q";
    }
    const placement = ranks.join("/"), turn = $("setupTurn").value;
    const [oldPlacement, oldTurn, , ep, clock] = originalFen.split(" ");
    const samePosition = placement === oldPlacement && turn === oldTurn;
    return [placement, turn, flags || "-", samePosition ? ep : "-", samePosition ? clock : "0",
            $("setupNumber").value || "1"].join(" ");
  }

  function place(sq, piece, from) {
    if (from) pieces[indexOf(from)] = ".";
    pieces[indexOf(sq)] = piece;
    source = null;
    showError();
    renderSquares();
  }

  function activate(button) {
    const {sq, tool:next} = button.dataset;
    if (next) selectTool(next);
    else if (tool !== "move") place(sq, tool === "remove" ? "." : tool);
    else if (source && source !== sq) place(sq, pieces[indexOf(source)], source);
    else {
      source = source !== sq && pieces[indexOf(sq)] !== "." ? sq : null;
      renderSquares();
    }
  }

  function stopPointer() {
    if (!pointer) return;
    const {id, ghost} = pointer;
    pointer = null;
    ghost?.remove();
    if (dialog.hasPointerCapture(id)) dialog.releasePointerCapture(id);
  }
  const inputSelector = "#setupSquares [data-sq], #setupPalette [data-tool]";
  dialog.addEventListener("pointerdown", e => {
    const button = e.target.closest(inputSelector);
    if (!button || busy || pointer || !e.isPrimary || e.button !== 0) return;
    const {sq, tool:piece} = button.dataset;
    pointer = {id:e.pointerId, button, sq, piece:piece || pieces[indexOf(sq)], x:e.clientX, y:e.clientY};
    dialog.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  dialog.addEventListener("pointermove", e => {
    if (pointer?.id !== e.pointerId || pointer.piece === ".") return;
    if (!pointer.ghost) {
      if (Math.hypot(e.clientX - pointer.x, e.clientY - pointer.y) < 5) return;
      pointer.ghost = pieceDragGhost(pointer.button.querySelector(".piece-svg, .piece"), $("setupBoard"), dialog);
    }
    pointer.ghost.style.transform = `translate(${e.clientX}px, ${e.clientY}px) translate(-50%, -50%)`;
  });
  dialog.addEventListener("pointerup", e => {
    if (pointer?.id !== e.pointerId) return;
    const {button, sq, piece, ghost} = pointer;
    const dest = document.elementFromPoint(e.clientX, e.clientY)?.closest(inputSelector);
    stopPointer();
    if (ghost && dest?.dataset.sq) place(dest.dataset.sq, piece, sq);
    else if (!ghost && dest === button) activate(button);
  });
  for (const event of ["lostpointercapture", "pointercancel"]) {
    dialog.addEventListener(event, e => { if (pointer?.id === e.pointerId) stopPointer(); });
  }
  dialog.addEventListener("click", e => {
    const button = e.target.closest("[data-sq], [data-tool]");
    if (button && (e.detail === 0 || $("setupTools").contains(button))) activate(button);
  });
  dialog.addEventListener("close", stopPointer);
  window.addEventListener("blur", stopPointer);
  dialog.addEventListener("cancel", e => { if (busy) e.preventDefault(); });
  dialog.addEventListener("input", () => showError());
  $("openSetup").onclick = () => {
    rotated = flipped;
    $("setupPalette").innerHTML = ["KQRBNP", "kqrbnp"].map(row =>
      `<div class="setup-pieces"><span>${row[0] === "K" ? "白方" : "黑方"}</span>` +
      Array.from(row, p => `<button class="setup-piece" type="button" data-tool="${p}" aria-label="${pieceName(p)}" title="${pieceName(p)}">` +
        boardPiece(p === p.toUpperCase() ? "w" : "b", p.toLowerCase(), $("pieceStyle").value) + "</button>").join("") + "</div>"
    ).join("");
    const fen = currentFen();
    const hasRecord = game && (game.moves.length > 0 || game.start_fen !== startFen);
    loadDraft(!hasRecord && fen === startFen ? emptyFen : fen);
    $("setupReplace").hidden = !hasRecord;
    dialog.showModal();
  };
  $("setupFlip").onclick = () => { rotated = !rotated; renderSquares(); };
  $("setupClear").onclick = () => loadDraft(emptyFen);
  $("setupStandard").onclick = () => loadDraft(startFen);
  $("cancelSetup").onclick = () => dialog.close();
  $("setupForm").onsubmit = async e => {
    e.preventDefault();
    if (await updateGame([], undefined, "setup", draftFen(), showError)) dialog.close();
  };
})();
