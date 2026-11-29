// 顶栏里由本机扩展（local/）提供的额外入口；没有扩展时什么也不加。
(async () => {
  const bar = document.querySelector(".top-actions");
  if (!bar) return;
  try {
    const r = await fetch("/api/nav");
    if (!r.ok) return;
    for (const item of await r.json()) {
      if (location.pathname === item.href) continue;
      const a = document.createElement("a");
      a.className = "btn";
      a.href = item.href;
      a.textContent = item.label;
      bar.append(a);
    }
  } catch { /* 忽略 */ }
})();
