"use strict";

// 摆棋草稿仅在对话框内使用，提交成功才替换实战棋谱。
(() => {
  const dialog = $("setupDialog");
  const emptyFen = "8/8/8/8/8/8/8/8 w - - 0 1";
  let originalFen, pieces, tool, source, rotated, pointer;
  let importVersion = 0, imported = false, readingImage = false;
  const uncertain = new Set();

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
      if (uncertain.has(indexOf(sq))) classes.push("screenshot-uncertain");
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

  function possibleCastling() {
    let flags = "";
    for (const rank of ["1", "8"]) {
      const white = rank === "1", rook = white ? "R" : "r";
      if (pieces[indexOf("e" + rank)] !== (white ? "K" : "k")) continue;
      if (pieces[indexOf("h" + rank)] === rook) flags += white ? "K" : "k";
      if (pieces[indexOf("a" + rank)] === rook) flags += white ? "Q" : "q";
    }
    return flags;
  }

  function updateRights(setDefaults = false) {
    const possible = possibleCastling();
    const initial = pieces.join("") === placementPieces(startFen.split(" ")[0]).join("");
    for (const box of $("screenshotRights").querySelectorAll("input")) {
      box.disabled = !possible.includes(box.value);
      if (setDefaults || box.disabled) box.checked = initial && !box.disabled;
    }
    const ep = $("screenshotEp"), previous = setDefaults ? "-" : ep.value;
    ep.replaceChildren(new Option("无", "-"));
    const turn = $("setupTurn").value, white = turn === "w";
    if (turn) for (const file of files) {
      const target = file + (white ? "6" : "3");
      if (pieces[indexOf(target)] === "." && pieces[indexOf(file+(white ? "7" : "2"))] === "." &&
          pieces[indexOf(file+(white ? "5" : "4"))] === (white ? "p" : "P")) {
        ep.add(new Option(target, target));
      }
    }
    if (Array.from(ep.options).some(opt => opt.value === previous)) ep.value = previous;
  }

  function draftFen() {
    const ranks = [];
    for (let i = 0; i < 64; i += 8) {
      ranks.push(pieces.slice(i, i + 8).join("").replace(/\.+/g, blanks => blanks.length));
    }
    const placement = ranks.join("/"), turn = $("setupTurn").value;
    if (imported) {
      const flags = Array.from($("screenshotRights").querySelectorAll("input:checked"), box => box.value).join("");
      return [placement, turn, flags || "-", $("screenshotEp").value, "0", $("setupNumber").value || "1"].join(" ");
    }
    const [oldPlacement, oldTurn, oldFlags, ep, clock] = originalFen.split(" ");
    const samePosition = placement === oldPlacement && turn === oldTurn;
    const flags = placement === oldPlacement ? oldFlags : possibleCastling() || "-";
    return [placement, turn, flags, samePosition ? ep : "-", samePosition ? clock : "0",
            $("setupNumber").value || "1"].join(" ");
  }

  function place(sq, piece, from) {
    if (from) pieces[indexOf(from)] = ".";
    pieces[indexOf(sq)] = piece;
    if (imported) {
      uncertain.delete(indexOf(sq));
      if (from) uncertain.delete(indexOf(from));
      updateRights();
      showImportStatus();
    }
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
  dialog.addEventListener("close", () => {
    stopPointer();
    if (!dialog.open) importVersion++;
  });
  window.addEventListener("blur", stopPointer);
  dialog.addEventListener("cancel", e => { if (busy) e.preventDefault(); });
  dialog.addEventListener("input", () => showError());
  function importLayout(screenshot, hasBoard) {
    $("setupTitle").textContent = screenshot ? "导入棋盘截图" : "摆棋分析";
    $("screenshotInput").hidden = !screenshot;
    $("setupGrid").hidden = !hasBoard;
    $("screenshotOrientation").hidden = $("screenshotRights").hidden = !imported;
    for (const id of ["setupClear", "setupStandard", "setupFlip"]) $(id).hidden = imported;
    $("setupSubmit").disabled = !hasBoard || readingImage;
  }

  function openDialog(screenshot) {
    importVersion++;
    imported = readingImage = false;
    uncertain.clear();
    $("screenshotStatus").textContent = "";
    $("screenshotRights").open = false;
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
    importLayout(screenshot, !screenshot);
    dialog.showModal();
    if (screenshot) $("chooseScreenshot").focus();
  }

  function showImportStatus() {
    const review = uncertain.size ? "橙框内 " + uncertain.size + " 格需要核对。" : "";
    $("screenshotStatus").textContent = "已识别棋盘。" + review + "请核对朝向和行棋方，可直接点格修改棋子。";
  }

  async function readScreenshot(file) {
    if (!dialog.open) openDialog(true);
    const version = ++importVersion;
    readingImage = true;
    $("setupSubmit").disabled = true;
    $("screenshotInput").hidden = false;
    $("screenshotStatus").textContent = "正在识别截图…";
    showError();
    try {
      const result = await WatchScreenshot.recognize(file);
      if (version !== importVersion || !dialog.open) return;
      stopPointer();
      imported = true;
      pieces = result.blackBottom ? result.pieces.reverse() : result.pieces;
      rotated = result.blackBottom;
      $("screenshotBottom").value = rotated ? "b" : "w";
      uncertain.clear();
      for (const i of result.uncertain) uncertain.add(rotated ? 63-i : i);
      const standard = pieces.join("") === placementPieces(startFen.split(" ")[0]).join("");
      $("setupTurn").value = standard ? "w" : "";
      $("setupNumber").value = "";
      updateRights(true);
      selectTool("move");
      importLayout(true, true);
      showImportStatus();
      if (!result.orientationKnown) $("screenshotStatus").textContent += " 坐标不清，暂按白方在下显示。";
      $("setupTurn").focus({preventScroll:true});
    } catch (err) {
      if (version !== importVersion || !dialog.open) return;
      $("screenshotStatus").textContent = err.message + ($("setupGrid").hidden ? "" : " 当前草稿已保留。");
    } finally {
      if (version === importVersion) {
        readingImage = false;
        $("setupSubmit").disabled = $("setupGrid").hidden;
      }
    }
  }

  $("openSetup").onclick = () => openDialog(false);
  $("openScreenshot").onclick = () => openDialog(true);
  $("chooseScreenshot").onclick = () => $("screenshotFile").click();
  $("screenshotFile").onchange = e => {
    const [file] = e.target.files;
    e.target.value = "";
    if (file) readScreenshot(file);
  };
  document.addEventListener("paste", e => {
    if (busy || $("promotion").open) return;
    const item = Array.from(e.clipboardData?.items || []).find(i => i.kind === "file" && i.type.startsWith("image/"));
    const file = item?.getAsFile();
    if (file) { e.preventDefault(); readScreenshot(file); }
  });
  $("screenshotBottom").onchange = () => {
    pieces.reverse();
    rotated = $("screenshotBottom").value === "b";
    const indices = Array.from(uncertain, i => 63-i);
    uncertain.clear();
    for (const i of indices) uncertain.add(i);
    updateRights(true);
    showError();
    showImportStatus();
    selectTool("move");
  };
  $("setupTurn").onchange = () => { if (imported) updateRights(); };
  $("setupFlip").onclick = () => { rotated = !rotated; renderSquares(); };
  $("setupClear").onclick = () => loadDraft(emptyFen);
  $("setupStandard").onclick = () => loadDraft(startFen);
  $("cancelSetup").onclick = () => dialog.close();
  $("setupForm").onsubmit = async e => {
    e.preventDefault();
    if (readingImage || $("setupGrid").hidden) return;
    if (await updateGame([], undefined, "setup", draftFen(), showError)) {
      if (imported && flipped !== rotated) {
        flipped = rotated;
        renderBoard();
        renderEvalBar();
      }
      dialog.close();
    }
  };
})();
