"use strict";

const phases = {opening: "开局", middlegame: "中局", endgame: "残局"};
const names = {mistake: "失误", blunder: "严重失误", miss: "错失机会"};
const $ = id => document.getElementById(id);
const filters = $("filters");
const field = name => filters.elements.namedItem(name);
const esc = value => String(value).replace(/[&<>"']/g, ch =>
  ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"})[ch]);
let records;

function gameResult(game) {
  if (game.result === "1/2-1/2") return "和";
  if (!["1-0", "0-1"].includes(game.result)) return "未知";
  const whiteWon = game.result === "1-0";
  return whiteWon === (game.me === "w") ? "胜" : "负";
}

function reviewUrl(game, ply = 0) {
  return "/?" + new URLSearchParams({game: game.id, ply});
}

function gameRow(game, parts, selected) {
  const errors = parts.flatMap(part => part.errors);
  const ply = selected ? game.phases[selected].first_ply : 0;
  const links = errors.map(error => `<a href="${esc(reviewUrl(game, error.ply))}">${esc(error.label)} · ${names[error.cls]}</a>`).join("");
  const side = game.me === "w" ? "白" : "黑";
  return `<article class="stats-game">
    <div class="game-head"><a href="${esc(reviewUrl(game, ply))}">执${side} 对 ${esc(game.opponent)}</a>
      <span class="game-meta">${esc(game.date)} · ${gameResult(game)} · ${esc(game.opening)}</span></div>
    ${links ? `<details ${selected ? "open" : ""}><summary>${errors.length} 次关键失误</summary><div class="error-links">${links}</div></details>`
           : '<span class="game-meta">0 次关键失误</span>'}</article>`;
}

function renderStats() {
  if (!records) return;
  const side = field("side").value, opening = field("opening").value;
  const opponent = field("opponent").value.trim().toLowerCase(), selected = field("phase").value;
  const filtered = records.games.filter(g => (!side || g.me === side) && (!opening || g.opening === opening)
    && g.opponent.toLowerCase().includes(opponent));
  const visible = filtered.filter(g => !selected || g.phases[selected]);
  const unknown = records.unknown_side ? ` · ${records.unknown_side} 盘未指定执子方，未计入个人统计` : "";
  const empty = records.games.length ? "没有符合筛选条件的棋谱。" : "还没有能识别个人执子方的复盘记录。";
  $("status").textContent = (visible.length ? `共 ${visible.length} 盘 · ${phases[selected] || "整盘"}` : empty) + unknown;
  $("report").hidden = !visible.length;
  if (!visible.length) return;

  let rated = 0, accuracy = 0, timed = 0, seconds = 0, timedGames = 0, errors = 0;
  const results = {"胜": 0, "和": 0, "负": 0, "未知": 0};
  const rows = visible.map(game => {
    results[gameResult(game)]++;
    const parts = selected ? [game.phases[selected]] : Object.values(game.phases);
    if (parts.some(part => part.timed)) timedGames++;
    for (const part of parts) {
      rated += part.rated;
      accuracy += part.accuracy_sum;
      timed += part.timed;
      seconds += part.seconds;
      errors += part.errors.length;
    }
    return gameRow(game, parts, selected);
  });
  $("gamesCount").textContent = visible.length;
  $("results").textContent = `${results["胜"]} 胜 · ${results["和"]} 和 · ${results["负"]} 负`
    + (results["未知"] ? ` · ${results["未知"]} 盘结果未知` : "");
  $("accuracy").textContent = rated ? (accuracy / rated).toFixed(1) + "%" : "—";
  $("accuracySample").textContent = `${rated} 步计入，排除开局库和唯一着法`;
  $("errorCount").textContent = errors;
  $("avgTime").textContent = timed ? (seconds / timed).toFixed(1) + " 秒" : "—";
  $("timeSample").textContent = `${timedGames} 盘 · ${timed} 步有用时记录`;
  $("gameList").innerHTML = rows.join("");

  const counts = Object.keys(phases).map(key => filtered.reduce((sum, g) => sum + (g.phases[key]?.errors.length || 0), 0));
  const max = Math.max(1, ...counts);
  $("breakdown").innerHTML = Object.entries(phases).map(([key, label], i) =>
    `<button type="button" class="phase-row" data-phase="${key}" aria-pressed="${key === selected}" title="筛选${label}着法">
      <span>${label}</span><span class="phase-track"><span class="phase-fill" style="width:${100 * counts[i] / max}%"></span></span>
      <span class="phase-count">${counts[i]} 次</span></button>`).join("");
}

function applyFilters() {
  const query = new URLSearchParams();
  for (const [key, value] of new FormData(filters)) if (value) query.set(key, value);
  const url = query.size ? "/stats?" + query : "/stats";
  if (location.pathname + location.search !== url) history.replaceState(null, "", url);
  renderStats();
}

filters.addEventListener("input", applyFilters);
filters.addEventListener("submit", e => e.preventDefault());
filters.addEventListener("reset", () => setTimeout(applyFilters));
$("breakdown").addEventListener("click", e => {
  const button = e.target.closest("[data-phase]");
  if (!button) return;
  const select = field("phase");
  select.value = select.value === button.dataset.phase ? "" : button.dataset.phase;
  applyFilters();
});

(async function init() {
  try {
    const response = await fetch("/api/stats");
    if (!response.ok) throw new Error(`服务器返回 ${response.status}`);
    records = await response.json();
    const openings = [...new Set(records.games.map(g => g.opening))].sort((a,b) => a.localeCompare(b, "zh-CN"));
    for (const opening of openings) field("opening").add(new Option(opening, opening));
    const params = new URLSearchParams(location.search);
    for (const key of ["side", "opening", "opponent", "phase"]) field(key).value = params.get(key) || "";
    renderStats();
  } catch (error) {
    $("status").textContent = "读取个人棋谱失败：" + error.message;
  }
})();
