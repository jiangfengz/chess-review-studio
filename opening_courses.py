"""开局课程的解析和加载。课程本身在 courses/ 目录，一个开局一个文件。

每个课程文件定义 ORDER（目录里的排序，小的在前）和 COURSE 字典：
    COURSE = {"id", "name", "en", "eco", "summary", "chapters": [
        {"id", "title", "intro", "lines": [
            {"id", "title", "kind", "side", "moves", "end"}, ...]}, ...]}
线路的 moves 用类似 PGN 的写法（不写回合数）：
    "e4 {讲解} e5 Nf3 {讲解} ..."
- 花括号里的讲解属于它前面那步棋；写在最前面的花括号是开场白。
- 着法后面可以带 ! ? !! ?? !? ?! 记号。
- 讲解里可以用 lichess 的标注：[%csl Rf7,Ge5] 给格子上色（R 红 G 绿 B 蓝 Y 黄），[%cal Gc4f7] 画箭头。
side 是“学习者执哪一方”：练习时你走这一方，另一方由程序按线路走。
kind：main 主线 / side 支线 / trap 陷阱。
线路 id 在同一个课程里不能重复。

加新开局：在 courses/ 里新建一个文件，写好后先跑
    python tools/verify_course.py courses/xxx.py
它会用 python-chess 校验着法、用 Stockfish 和 lichess 开局库核对每一步，有 FAIL 就要改。
网页每次请求都会重新读取课程文件，刷新就能看到。
"""
import glob
import importlib.util
import os
import re
from collections import defaultdict

import chess

COURSES_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "courses")

_TOKEN = re.compile(r"\{[^}]*\}|[^\s{}]+")
_SUFFIX = re.compile(r"([!?]+)$")
_CSL = re.compile(r"\[%csl\s+([^\]]*)\]")
_CAL = re.compile(r"\[%cal\s+([^\]]*)\]")
_MARK_COLOR = {"R": "red", "G": "green", "B": "blue", "Y": "yellow"}


def _marks(text):
    """把讲解里的 [%csl ...] [%cal ...] 拿出来，返回 (纯文字, 格子标记, 箭头)。"""
    squares, arrows = [], []
    for m in _CSL.finditer(text):
        for t in m.group(1).replace(" ", "").split(","):
            if len(t) == 3:
                squares.append({"sq": t[1:], "color": _MARK_COLOR.get(t[0], "green")})
    for m in _CAL.finditer(text):
        for t in m.group(1).replace(" ", "").split(","):
            if len(t) == 5:
                arrows.append({"uci": t[1:], "color": _MARK_COLOR.get(t[0], "green")})
    text = _CAL.sub("", _CSL.sub("", text))
    return " ".join(text.split()), squares, arrows


def compile_line(line, name_of=None):
    """把一条线路的文字着法走一遍，生成每一步的 SAN、UCI、FEN 和讲解。写错会抛 ValueError。"""
    b = chess.Board()
    intro, intro_sq, intro_ar = "", [], []
    steps = []
    for tok in _TOKEN.findall(line["moves"]):
        if tok.startswith("{"):
            text, sq, ar = _marks(tok[1:-1])
            if steps:
                s = steps[-1]
                s["comment"] = (s["comment"] + " " + text).strip()
                s["squares"] += sq
                s["arrows"] += ar
            else:
                intro, intro_sq, intro_ar = text, sq, ar
            continue
        m = _SUFFIX.search(tok)
        glyph = m.group(1) if m else ""
        san = tok[: len(tok) - len(glyph)]
        try:
            move = b.parse_san(san)
        except ValueError as e:
            raise ValueError(f"线路「{line['title']}」第 {len(steps) + 1} 个半步 {tok} 不合法：{e}") from None
        full = b.san(move)
        label = f"{b.fullmove_number}{'.' if b.turn == chess.WHITE else '...'}{full}"
        color = "w" if b.turn == chess.WHITE else "b"
        b.push(move)
        step = {"san": full, "glyph": glyph, "label": label + glyph, "uci": move.uci(),
                "from": chess.square_name(move.from_square), "to": chess.square_name(move.to_square),
                "color": color, "fen": b.fen(), "comment": "", "squares": [], "arrows": []}
        if name_of:
            step["opening"] = name_of(b)
        steps.append(step)
    return {"id": line["id"], "title": line["title"], "kind": line.get("kind", "main"),
            "side": line.get("side", "w"), "intro": intro, "intro_squares": intro_sq, "intro_arrows": intro_ar,
            "end": line.get("end", ""), "steps": steps}


def load_course_modules():
    """按 ORDER 读取 courses/ 下的所有课程文件（每次都重新读，改了不用重启）。返回 [(文件名, 模块或异常)]。"""
    out = []
    for path in sorted(glob.glob(os.path.join(COURSES_DIR, "*.py"))):
        name = os.path.basename(path)
        if name.startswith("_"):
            continue
        try:
            spec = importlib.util.spec_from_file_location(f"course_{name[:-3]}", path)
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            mod.COURSE  # noqa: B018  必须有
            out.append((name, mod))
        except Exception as e:  # noqa: BLE001  一个课程写坏了不影响其他课程
            out.append((name, e))
    out.sort(key=lambda x: (getattr(x[1], "ORDER", 999), x[0]))
    return out


def compile_course(c, name_of=None):
    ids = [l["id"] for ch in c["chapters"] for l in ch["lines"]]
    dup = {i for i in ids if ids.count(i) > 1}
    if dup:
        raise ValueError(f"线路 id 重复：{', '.join(sorted(dup))}")
    chapters = []
    for ch in c["chapters"]:
        chapters.append({"id": ch["id"], "title": ch["title"], "intro": ch.get("intro", ""),
                         "lines": [compile_line(l, name_of) for l in ch["lines"]]})
    return {k: c[k] for k in ("id", "name", "en", "eco", "summary")} | {"chapters": chapters}


def compile_courses(name_of=None):
    """所有课程。写坏的课程返回 {"id", "name", "error"}，不会让整个页面打不开。"""
    out = []
    for fname, mod in load_course_modules():
        if isinstance(mod, Exception):
            out.append({"id": fname[:-3], "name": fname, "eco": "", "error": f"{type(mod).__name__}: {mod}", "chapters": []})
            continue
        try:
            out.append(compile_course(mod.COURSE, name_of))
        except Exception as e:  # noqa: BLE001
            c = mod.COURSE
            out.append({"id": c.get("id", fname[:-3]), "name": c.get("name", fname), "eco": c.get("eco", ""),
                        "error": str(e), "chapters": []})
    return out


def lesson_index(courses):
    """局面键保留行棋方、易位权和吃过路兵权，忽略回合计数。"""
    index = defaultdict(list)
    for course in courses:
        for chapter in course["chapters"]:
            for line in chapter["lines"]:
                for step, move in enumerate(line["steps"], 1):
                    key = " ".join(move["fen"].split()[:4])
                    index[key].append((course, line, step))
    return index


def matching_lessons(game, index):
    matches = {}
    deepest_ply, deepest_step = 0, 0
    for ply, pos in enumerate(game["positions"][1:], 1):
        hits = index.get(" ".join(pos["fen"].split()[:4]), ())
        # 过滤 1.e4、1.d4 等大量课程共有的起手，避免随便推荐一条远未发生的变例。
        if not hits or (len(hits) > 3 and len({c["id"] for c, _, _ in hits}) > 1):
            continue
        ranked = sorted(hits, key=lambda hit: (
            -hit[2], {"main": 0, "side": 1, "trap": 2}.get(hit[1]["kind"], 3),
            hit[1]["side"] != game.get("me")))
        links = []
        seen = set()
        for course, line, step in ranked:
            key = (course["id"], line["id"])
            if key in seen:
                continue
            seen.add(key)
            links.append({"course": course["id"], "name": course["name"], "line": line["id"],
                          "title": line["title"], "step": step})
            if len(links) == 3:
                break
        matches[ply] = links
        if links[0]["step"] > deepest_step:
            deepest_ply, deepest_step = ply, links[0]["step"]
    return {"by_ply": matches, "deepest": deepest_ply}
