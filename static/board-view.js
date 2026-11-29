"use strict";

const GLYPH = { k: "♚", q: "♛", r: "♜", b: "♝", n: "♞", p: "♟" };

function boardPiece(color, type, style) {
  if (style === "glyph") return `<span class="piece ${color}">${GLYPH[type]}&#xFE0E;</span>`;
  if (style === "svg") return pieceSVG(color, type);
  return classicSVG(color, type);
}

function squareCenter(sq, flipped) { // 方格中心在 800x800 视图里的坐标
  const file = "abcdefgh".indexOf(sq[0]), rank = +sq[1];
  const col = flipped ? 7 - file : file;
  const row = flipped ? rank - 1 : 8 - rank;
  return [col * 100 + 50, row * 100 + 50];
}

const ARROW_COLOR = { best: "#5fae3e", next: "#3d8bd8", line: "#e39b2d", threat: "#d6403a" };
function boardArrow(uci, kind, flipped) {
  if (!uci || uci.length < 4) return "";
  const [x1, y1] = squareCenter(uci.slice(0, 2), flipped);
  const [x2, y2] = squareCenter(uci.slice(2, 4), flipped);
  const dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy);
  const ex = x2 - (dx / len) * 28, ey = y2 - (dy / len) * 28; // 留出箭头头部
  const head = { best: "headBest", next: "headNext", line: "headLine", threat: "headThreat" }[kind];
  return `<line x1="${x1}" y1="${y1}" x2="${ex}" y2="${ey}" stroke="${ARROW_COLOR[kind]}" stroke-width="16" stroke-linecap="round" opacity=".85" marker-end="url(#${head})"/>`;
}
