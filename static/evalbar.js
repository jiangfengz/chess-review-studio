"use strict";

// 复盘与观赛共用同一白方视角和评估尺度。
function winPct(cp) {
  const c = Math.max(-10000, Math.min(10000, cp));
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * c)) - 1);
}

function paintEvalBar(bar, ev, flipped, pending = "正在评估当前局面") {
  const fill = bar.querySelector(".evalbar-white"), label = bar.querySelector(".evalbar-text");
  bar.classList.toggle("flipped", flipped);
  bar.classList.toggle("pending", !ev);
  if (!ev) {
    label.textContent = "…";
    label.style.removeProperty("top");
    label.style.removeProperty("bottom");
    label.style.removeProperty("color");
    bar.title = pending;
  } else {
    const whiteAhead = ev.cp >= 0;
    const percent = ev.text === "将杀" ? (whiteAhead ? 100 : 0) : winPct(ev.cp);
    fill.style.height = percent + "%";
    label.textContent = /^[+-]?\d/.test(ev.text) ? Math.abs(parseFloat(ev.text)).toFixed(1) : ev.text.replace("-", "");
    const bottom = whiteAhead !== flipped;
    label.style.top = bottom ? "" : "4px";
    label.style.bottom = bottom ? "4px" : "";
    label.style.color = whiteAhead ? "#222" : "#eee";
    const side = whiteAhead ? "白方" : "黑方";
    if (ev.text === "将杀") bar.title = side + "将杀获胜";
    else if (ev.cp === 0) bar.title = ev.text === "和棋" ? "和棋" : "局势均衡";
    else bar.title = side + "占优 · " + ev.text;
  }
  bar.setAttribute("aria-label", "局面评估：" + bar.title);
}
