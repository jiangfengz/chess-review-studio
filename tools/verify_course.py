"""核对开局课程：每一步着法都要有出处（lichess 大师库 / lichess 开局命名表 / Stockfish），记号要和引擎评估一致。

用法：
    python tools/verify_course.py courses/sicilian.py            # 核对整个课程
    python tools/verify_course.py courses/sicilian.py --line najdorf   # 只核对一条线路
    python tools/verify_course.py --name "Najdorf"               # 在 lichess 开局命名表里查名字和着法

每一步的出处（满足任一即可，否则 FAIL）：
  M  lichess 大师库（explorer.lichess.ovh/masters）里这步至少有 MIN_MASTERS 盘
  T  走完这步的局面在 lichess 开局命名表（tools/lichess_openings/*.tsv，lichess-org/chess-openings）的某条命名变例上
  L  设了环境变量 LICHESS_TOKEN 时，lichess 全网对局库里这步至少有 MIN_LICHESS 盘
  E  Stockfish 认为这步和首选相差不超过 ENGINE_OK 厘兵
  X  标了 ? / ?? 的错着，并且 Stockfish 确认它确实亏分（陷阱线里对手的错着）
记号检查（不符合就 FAIL）：
  ??  亏分 ≥ 200；?  亏分 ≥ 80；!  / !!  必须是引擎前两选且亏分 ≤ ENGINE_OK
  没有 ? 类记号但亏分 ≥ 100 的着法：要么加记号，要么换着法
  ?!  亏分 < 30 时只给 WARN（弃兵类“有争议”的着法可以保留）
结果写到 tools/reports/<课程文件名>.txt，有 FAIL 时退出码为 1。
"""
import argparse
import csv
import glob
import hashlib
import importlib.util
import io
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

import chess
import chess.engine

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, ROOT)
import opening_courses  # noqa: E402
from settings import load_config  # noqa: E402

MIN_MASTERS = 10
MIN_LICHESS = 50
ENGINE_OK = 30
CACHE = os.path.join(HERE, ".cache")
UA = "chess-review-studio/0.1 (local study tool)"


def epd(b):
    return " ".join(b.fen().split()[:4])


# ---------------------------------------------------------------- lichess 开局命名表

def load_table():
    """{EPD: [(eco, name), ...]} 命名变例的终点局面；以及命名变例经过的所有局面。"""
    ends, on_path = {}, set()
    rows = []
    for path in sorted(glob.glob(os.path.join(HERE, "lichess_openings", "*.tsv"))):
        with open(path, encoding="utf-8") as f:
            rows += list(csv.DictReader(f, delimiter="\t"))
    for r in rows:
        b = chess.Board()
        for tok in r["pgn"].split():
            if tok.endswith("."):
                continue
            b.push_san(tok)
            on_path.add(epd(b))
        ends.setdefault(epd(b), []).append((r["eco"], r["name"], r["pgn"]))
    return ends, on_path, rows


# ---------------------------------------------------------------- 缓存

def cache_get(kind, key):
    p = os.path.join(CACHE, kind, hashlib.sha1(key.encode()).hexdigest() + ".json")
    if os.path.exists(p):
        with open(p, encoding="utf-8") as f:
            return json.load(f)
    return None


def cache_put(kind, key, val):
    d = os.path.join(CACHE, kind)
    os.makedirs(d, exist_ok=True)
    p = os.path.join(d, hashlib.sha1(key.encode()).hexdigest() + ".json")
    tmp = f"{p}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(val, f)
    os.replace(tmp, p)


# ---------------------------------------------------------------- lichess 开局库

def lichess_token():
    """LICHESS_TOKEN：先看当前进程的环境变量；没有的话（比如终端是在设置之前打开的）再读 Windows 用户环境变量。"""
    tok = os.environ.get("LICHESS_TOKEN")
    if tok:
        return tok
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, "Environment") as k:
            return winreg.QueryValueEx(k, "LICHESS_TOKEN")[0] or None
    except (ImportError, OSError):
        return None


_lichess_ok = True  # 令牌无效（401）时整次运行都不再查全网库


def explorer(db, fen):
    """{san: 对局数}。db = masters / lichess。带缓存，遇到 429 等一分钟再试。"""
    global _lichess_ok
    key = f"{db}|{fen}"
    hit = cache_get("explorer", key)
    if hit is not None:
        return hit
    if db == "masters":
        url = "https://explorer.lichess.ovh/masters?" + urllib.parse.urlencode({"fen": fen, "moves": 30, "topGames": 0})
        headers = {"User-Agent": UA}
    else:
        token = lichess_token()
        if not token or not _lichess_ok:
            return None
        url = "https://explorer.lichess.ovh/lichess?" + urllib.parse.urlencode(
            {"variant": "standard", "fen": fen, "moves": 30, "topGames": 0, "recentGames": 0,
             "speeds": "blitz,rapid,classical", "ratings": "1600,1800,2000,2200,2500"})
        headers = {"User-Agent": UA, "Authorization": f"Bearer {token}"}
    for attempt in range(6):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=30) as r:
                data = json.load(r)
            break
        except urllib.error.HTTPError as e:
            if e.code == 429:
                print(f"  （lichess 限流，等 60 秒…）", file=sys.stderr)
                time.sleep(60)
                continue
            if e.code == 401:
                _lichess_ok = False
                print("  （LICHESS_TOKEN 无效或过期，lichess 全网库返回 401，本次不查全网库）", file=sys.stderr)
                return None
            raise
        except (urllib.error.URLError, TimeoutError):
            time.sleep(5 * (attempt + 1))
    else:
        raise RuntimeError(f"lichess 开局库连不上：{url}")
    out = {m["san"]: m["white"] + m["draws"] + m["black"] for m in data.get("moves", [])}
    cache_put("explorer", key, out)
    time.sleep(0.4)
    return out


# ---------------------------------------------------------------- Stockfish

class Engine:
    def __init__(self, depth, threads):
        cfg = load_config()
        self.depth = depth
        self.path, self.threads = cfg["stockfish_path"], threads
        self.eng = None
        self._start()

    def _start(self):
        if self.eng is not None:
            try:
                self.eng.quit()
            except Exception:  # noqa: BLE001  已经死掉的进程
                pass
        self.eng = chess.engine.SimpleEngine.popen_uci(self.path)
        self.eng.configure({"Threads": self.threads, "Hash": 256})

    def lines(self, b):
        """当前局面的前三选：[(san, 走棋方视角的分数), ...]。"""
        key = f"d{self.depth}|{b.fen()}"
        hit = cache_get("engine", key)
        if hit is not None:
            return hit
        if b.is_game_over():
            return []
        for attempt in range(3):
            try:
                infos = self.eng.analyse(b, chess.engine.Limit(depth=self.depth, time=8), multipv=3)
                break
            except (chess.engine.EngineTerminatedError, chess.engine.EngineError):
                # 并行跑多个校验时 Stockfish 偶尔会被挤掉或被别人结束：重启引擎再试
                print("  （Stockfish 意外退出，重启后重试）", file=sys.stderr)
                time.sleep(2)
                self._start()
        else:
            raise RuntimeError("Stockfish 连续三次意外退出")
        out = [(b.san(i["pv"][0]), i["score"].pov(b.turn).score(mate_score=10000)) for i in infos if i.get("pv")]
        cache_put("engine", key, out)
        return out

    def score_after(self, b):
        """走完一步之后的局面，从刚走棋那一方看的分数。"""
        if b.is_checkmate():
            return 10000
        if b.is_game_over():
            return 0
        ls = self.lines(b)
        return -ls[0][1]

    def close(self):
        try:
            self.eng.quit()
        except Exception:  # noqa: BLE001
            pass


def fmt(cp):
    if cp is None:
        return "   ?  "
    if abs(cp) >= 9000:
        return ("+M" if cp > 0 else "-M") + str(10000 - abs(cp)).rjust(3)
    return f"{cp / 100:+.2f}"


# ---------------------------------------------------------------- 核对

def check_line(line, eng, table, out):
    ends, on_path = table
    fails = warns = 0
    compiled = opening_courses.compile_line(line)
    b = chess.Board()
    out(f"\n== {line['id']}  {line['title']}  （{line.get('kind', 'main')}，学习方 {line.get('side', 'w')}）")
    last_name = None
    for s in compiled["steps"]:
        fen = b.fen()
        mv = chess.Move.from_uci(s["uci"])
        san = b.san(mv)
        ls = eng.lines(b)
        best_san, best = (ls[0] if ls else (None, 0))
        rank = next((i for i, (x, _) in enumerate(ls) if x == san), None)
        mstats = explorer("masters", fen)
        lstats = explorer("lichess", fen)
        b.push(mv)
        played = dict(ls).get(san) if rank is not None else eng.score_after(b)
        loss = max(0, best - played)
        mcount = mstats.get(san, 0)
        lcount = (lstats or {}).get(san, 0)
        in_table = epd(b) in on_path
        if epd(b) in ends:
            last_name = ends[epd(b)][0]
        g = s["glyph"]
        bad = "?" in g and g != "!?"
        src = []
        if mcount >= MIN_MASTERS:
            src.append("M")
        if in_table:
            src.append("T")
        if lcount >= MIN_LICHESS:
            src.append("L")
        if loss <= ENGINE_OK:
            src.append("E")
        if bad and loss >= 50:
            src.append("X")
        problems, notes = [], []
        if not src:
            problems.append("没有出处：大师库、开局命名表都没有，引擎也不认可")
        if g == "??" and loss < 200:
            problems.append(f"标了 ?? 但只亏 {loss}")
        if g == "?" and loss < 80:
            problems.append(f"标了 ? 但只亏 {loss}")
        if g in ("!", "!!") and (rank is None or rank > 1 or loss > ENGINE_OK):
            problems.append(f"标了 {g} 但不是引擎前两选（首选 {best_san}，亏 {loss}）")
        if not bad and g != "!?" and loss >= 100:
            problems.append(f"亏 {loss} 却没有 ? 记号（引擎首选 {best_san}）")
        if g == "?!" and loss < 30:
            notes.append(f"标了 ?! 但只亏 {loss}")
        status = "FAIL" if problems else ("WARN" if notes else "ok")
        fails += status == "FAIL"
        warns += status == "WARN"
        out(f"  {s['label']:<14} {status:<4} 出处 {''.join(src) or '-':<5} 大师 {mcount:>6}"
            + (f" 全网 {lcount:>7}" if lstats is not None else "")
            + f"  评估 {fmt(played)}  首选 {best_san or '-':<7} 亏 {loss:>4}"
            + ("  " + "；".join(problems + notes) if problems or notes else ""))
    if last_name:
        out(f"  lichess 命名（走到的最深命名局面）：{last_name[0]} {last_name[1]}")
    return fails, warns


def load_course(path):
    spec = importlib.util.spec_from_file_location("course_under_test", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod.COURSE


def main():
    sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", line_buffering=True)
    ap = argparse.ArgumentParser()
    ap.add_argument("course", nargs="?", help="课程文件，如 courses/sicilian.py")
    ap.add_argument("--line", action="append", help="只核对这些线路 id")
    ap.add_argument("--depth", type=int, default=20)
    ap.add_argument("--threads", type=int, default=4)
    ap.add_argument("--name", help="在 lichess 开局命名表里按名字查（不区分大小写）")
    a = ap.parse_args()
    ends, on_path, rows = load_table()
    if a.name:
        for r in rows:
            if a.name.lower() in r["name"].lower():
                print(f"{r['eco']}\t{r['name']}\t{r['pgn']}")
        return 0
    if not a.course:
        ap.error("要给出课程文件")
    course = load_course(a.course)
    opening_courses.compile_course(course)  # 先确认着法都合法、id 不重复
    report = []

    def out(t):
        print(t)
        report.append(t)

    out(f"核对 {os.path.basename(a.course)}：{course['name']}（Stockfish 深度 {a.depth}；大师库 ≥{MIN_MASTERS} 盘；"
        f"全网库{'已启用' if lichess_token() else '未启用（没有 LICHESS_TOKEN）'}）")
    eng = Engine(a.depth, a.threads)
    fails = warns = 0
    try:
        for ch in course["chapters"]:
            for line in ch["lines"]:
                if a.line and line["id"] not in a.line:
                    continue
                f, w = check_line(line, eng, (ends, on_path), out)
                fails += f
                warns += w
    finally:
        eng.close()
    out(f"\n合计：FAIL {fails} 步，WARN {warns} 步。")
    os.makedirs(os.path.join(HERE, "reports"), exist_ok=True)
    name = os.path.splitext(os.path.basename(a.course))[0]
    with open(os.path.join(HERE, "reports", f"{name}.txt"), "w", encoding="utf-8") as f:
        f.write("\n".join(report) + "\n")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
