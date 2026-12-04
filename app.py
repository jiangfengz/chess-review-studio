"""国际象棋复盘室的本地网页服务。运行 python app.py，然后在浏览器里粘贴 PGN。"""
import glob
import hashlib
import json
import os
import re
import socket
import sys
import threading
import time
import uuid
import webbrowser
from functools import lru_cache

import chess
from flask import Flask, jsonify, request, send_from_directory

import opening_courses
from engine_analysis import BAD_TIME, REVIEW_VERSION, UNCOUNTED, EnginePool, _epd, analyze_game, build_review, move_label, opening_book, parse_pgn
from gpt_chat import EFFORT_CN, CodexChat, position_context, system_context
from settings import load_config
from watch_analysis import describe_line, enter_moves, watch_board

BASE = os.path.dirname(os.path.abspath(__file__))
RECORDS = os.path.join(BASE, "对局记录")

cfg = load_config()
os.makedirs(RECORDS, exist_ok=True)
pool = EnginePool(cfg["stockfish_path"], cfg["engines"], cfg["threads_per_engine"], cfg["hash_mb"])
gpt = CodexChat(cfg["gpt_model"], cfg["gpt_effort"])
app = Flask(__name__, static_folder=os.path.join(BASE, "static"), static_url_path="/static")

jobs = {}
games = {}
games_lock = threading.Lock()


# ---------------------------------------------------------------- 存取对局

def game_id_for(pgn_text):
    game = parse_pgn(pgn_text)
    key = json.dumps([dict(game.headers), [m.uci() for m in game.mainline_moves()]], ensure_ascii=False)
    return hashlib.sha1(key.encode("utf-8")).hexdigest()[:12]


def record_path(gid):
    if not isinstance(gid, str) or not re.fullmatch(r"[0-9a-f]{12}", gid):
        return None
    hits = glob.glob(os.path.join(RECORDS, f"*_{gid}.json"))
    return hits[0] if hits else None


def save_game(g):
    path = record_path(g["id"])
    if not path:
        h = g["headers"]
        date = (h.get("Date") or "").replace(".", "-").replace("?", "0")
        name = f"{date}_{h.get('White', '白')}_vs_{h.get('Black', '黑')}_{g['id']}.json"
        name = "".join(c if c not in '\\/:*?"<>|' else "_" for c in name)
        path = os.path.join(RECORDS, name)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(g, f, ensure_ascii=False)
    os.replace(tmp, path)


def load_game(gid):
    with games_lock:
        if gid in games:
            return games[gid]
    path = record_path(gid)
    if not path:
        return None
    with open(path, encoding="utf-8") as f:
        g = json.load(f)
    if g.get("review_version") != REVIEW_VERSION:
        upgrade(g)
        save_game(g)
    with games_lock:
        games[gid] = g
    return g


def has_time_data(pgn_text):
    return "%clk" in pgn_text or "%timestamp" in pgn_text


def upgrade(g):
    """旧记录：用保存的引擎数据按新算法重新分类和总结（不重跑 Stockfish），保留手动选的执子方和对话。"""
    me = g.get("me")
    g.update(build_review(g["pgn"], g["positions"], cfg["usernames"]))
    if me:
        g["me"] = me


# ---------------------------------------------------------------- 页面

@app.route("/")
def index():
    return send_from_directory(app.static_folder, "index.html")


@app.route("/learn")
def learn_page():
    return send_from_directory(app.static_folder, "learn.html")


@app.get("/stats")
def stats_page():
    return send_from_directory(app.static_folder, "stats.html")


@app.get("/watch")
def watch_page():
    return send_from_directory(app.static_folder, "watch.html")


@app.get("/api/config")
def api_config():
    return jsonify({"gpt_available": gpt.available(),
                    "gpt_model": cfg["gpt_model"], "gpt_effort": cfg["gpt_effort"],
                    "gpt_models": gpt.models(), "effort_names": EFFORT_CN, "presets": cfg["presets"],
                    "default_preset": cfg["default_preset"]})


# ---------------------------------------------------------------- 分析

@app.post("/api/analyze")
def api_analyze():
    data = request.get_json()
    pgn_text = (data.get("pgn") or "").strip()
    preset_name = data.get("preset") if data.get("preset") in cfg["presets"] else cfg.get("default_preset", "deep")
    preset = cfg["presets"][preset_name]
    try:
        gid = game_id_for(pgn_text)
    except ValueError as e:
        return jsonify({"error": str(e)}), 400

    me = data.get("me") if data.get("me") in ("w", "b") else None
    old = load_game(gid)
    if old and not data.get("force") and old.get("depth", 0) >= preset["depth"]:
        changed = False
        # 同一盘棋这次带了用时（%clk / %timestamp），而记录里没有：换上新 PGN，用保存的引擎数据重新生成
        if has_time_data(pgn_text) and not has_time_data(old.get("pgn", "")):
            old["pgn"] = pgn_text
            upgrade(old)
            changed = True
        if me and old.get("me") != me:
            old["me"] = me
            changed = True
        if changed:
            save_game(old)
        return jsonify({"game_id": gid, "cached": True})

    jid = uuid.uuid4().hex[:8]
    jobs[jid] = {"status": "running", "done": 0, "total": 1, "game_id": gid}

    def progress(done, total):
        jobs[jid].update(done=done, total=total)

    def run():
        try:
            t0 = time.time()
            res = analyze_game(pool, pgn_text, preset["depth"], preset["seconds"], progress, cfg["usernames"])
            res.update(id=gid, analyzed_at=time.strftime("%Y-%m-%d %H:%M"),
                       elapsed=round(time.time() - t0, 1), preset=preset_name)
            if me:
                res["me"] = me
            if old:  # 重新分析时保留之前的 GPT 对话
                res["chat"] = old.get("chat", [])
                res["thread_id"] = old.get("thread_id")
            else:
                res["chat"], res["thread_id"] = [], None
            with games_lock:
                games[gid] = res
            save_game(res)
            jobs[jid]["status"] = "done"
        except Exception as e:  # noqa: BLE001  任何错误都要反馈给前端
            jobs[jid].update(status="error", error=f"{type(e).__name__}: {e}")

    threading.Thread(target=run, daemon=True).start()
    return jsonify({"job_id": jid, "game_id": gid})


@app.get("/api/job/<jid>")
def api_job(jid):
    j = jobs.get(jid)
    if not j:
        return jsonify({"error": "没有这个任务"}), 404
    return jsonify(j)


@app.get("/api/game/<gid>")
def api_game(gid):
    g = load_game(gid)
    if not g:
        return jsonify({"error": "没有这盘棋的记录"}), 404
    return jsonify(g)


@app.get("/api/game/<gid>/lessons")
def api_game_lessons(gid):
    g = load_game(gid)
    if not g:
        return jsonify({"error": "没有这盘棋的记录"}), 404
    _, index = course_catalog()
    return jsonify(opening_courses.matching_lessons(g, index))


@app.get("/api/history")
def api_history():
    items = []
    for path in glob.glob(os.path.join(RECORDS, "*.json")):
        try:
            with open(path, encoding="utf-8") as f:
                gid = json.load(f)["id"]
            g = load_game(gid)
        except (OSError, ValueError, KeyError):
            continue
        h = g["headers"]
        me = g.get("me")
        items.append({"id": g["id"], "white": h.get("White"), "black": h.get("Black"),
                      "result": h.get("Result"), "date": h.get("Date"), "me": me,
                      "accuracy": (g["stats"].get(me) or {}).get("accuracy") if me else None,
                      "opening": (g.get("opening") or {}).get("cn"),
                      "analyzed_at": g.get("analyzed_at", ""), "mtime": os.path.getmtime(path)})
    items.sort(key=lambda x: x["mtime"], reverse=True)
    return jsonify(items)


def personal_game_stats(g):
    """按个人实际走过的阶段汇总，仅保留跳回复盘所需的失误着法。"""
    me = g.get("me")
    if me not in ("w", "b"):
        return None
    h = g["headers"]
    phases = {}
    for move in g["moves"]:
        if move["color"] != me:
            continue
        phase = phases.setdefault(move["phase"], {
            "first_ply": move["ply"], "rated": 0, "accuracy_sum": 0, "timed": 0, "seconds": 0, "errors": []})
        if move["cls"] not in UNCOUNTED and move.get("accuracy") is not None:
            phase["rated"] += 1
            phase["accuracy_sum"] += move["accuracy"]
        if move.get("time_spent") is not None:
            phase["timed"] += 1
            phase["seconds"] += move["time_spent"]
        if move["cls"] in BAD_TIME:
            phase["errors"].append({k: move[k] for k in ("ply", "label", "cls")})
    return {"id": g["id"], "date": h.get("Date", ""), "me": me, "result": h.get("Result", "*"),
            "opponent": h.get("Black" if me == "w" else "White") or "未知对手",
            "opening": (g.get("opening") or {}).get("cn") or "未识别开局", "phases": phases}


@app.get("/api/stats")
def api_stats():
    items = []
    unknown = 0
    for path in glob.iglob(os.path.join(RECORDS, "*.json")):
        try:
            with open(path, encoding="utf-8") as f:
                g = json.load(f)
            if g.get("review_version") != REVIEW_VERSION:
                upgrade(g)
            item = personal_game_stats(g)
        except (OSError, ValueError, KeyError):
            continue
        if item is None:
            unknown += 1
        else:
            items.append(item)
    items.sort(key=lambda item: (item["date"], item["id"]), reverse=True)
    return jsonify({"games": items, "unknown_side": unknown})


# ---------------------------------------------------------------- 试走

def _board(fen):
    try:
        return chess.Board(fen)
    except ValueError:
        return None


@app.post("/api/position")
def api_position():
    b = _board(request.get_json().get("fen", ""))
    if b is None:
        return jsonify({"error": "FEN 不合法"}), 400
    legal = []
    for m in b.legal_moves:
        san = b.san(m)
        b.push(m)
        legal.append({"uci": m.uci(), "san": san, "from": chess.square_name(m.from_square),
                      "to": chess.square_name(m.to_square), "fen": b.fen(),
                      "label": None})
        b.pop()
        legal[-1]["label"] = move_label(b, san)
    return jsonify({"fen": b.fen(), "turn": "w" if b.turn else "b", "legal": legal,
                    "game_over": b.is_game_over(), "check": b.is_check()})


@app.post("/api/eval")
def api_eval():
    b = _board(request.get_json().get("fen", ""))
    if b is None:
        return jsonify({"error": "FEN 不合法"}), 400
    ev = pool.position_eval(b, cfg["explore"]["depth"], cfg["explore"]["seconds"], 3)
    return jsonify(ev)


@app.post("/api/threat")
def api_threat():
    b = _board(request.get_json().get("fen", ""))
    if b is None:
        return jsonify({"error": "FEN 不合法"}), 400
    return jsonify(pool.threat(b) or {})


@app.post("/api/line")
def api_line():
    data = request.get_json()
    b = _board(data.get("fen", ""))
    if b is None:
        return jsonify({"error": "FEN 不合法"}), 400
    steps = []
    for u in data.get("moves", []):
        m = chess.Move.from_uci(u)
        if not b.is_legal(m):
            break
        san = b.san(m)
        label = move_label(b, san)
        b.push(m)
        steps.append({"uci": u, "san": san, "label": label, "from": chess.square_name(m.from_square),
                      "to": chess.square_name(m.to_square), "fen": b.fen()})
    return jsonify(steps)


# ---------------------------------------------------------------- GPT

@app.post("/api/chat")
def api_chat():
    data = request.get_json()
    g = load_game(data.get("game_id", ""))
    if not g:
        return jsonify({"error": "先分析一盘棋"}), 400
    question = (data.get("message") or "").strip()
    if not question:
        return jsonify({"error": "问题是空的"}), 400
    ply = int(data.get("ply", 0))
    model, effort = gpt.resolve(data.get("model"), data.get("effort"))
    ctx = position_context(g, ply, data.get("explore"))
    prompt = f"{ctx}\n\n【学生的问题】\n{question}"
    if not g.get("thread_id"):
        prompt = system_context(g) + "\n\n" + prompt
    try:
        try:
            answer, tid = gpt.ask(g["id"], g.get("thread_id"), prompt, model, effort)
        except RuntimeError:
            if not g.get("thread_id"):
                raise
            # 旧对话续不上（比如会话记录被清理），带完整背景新开一个
            answer, tid = gpt.ask(g["id"], None, system_context(g) + "\n\n" + f"{ctx}\n\n【学生的问题】\n{question}",
                                  model, effort)
    except RuntimeError as e:
        return jsonify({"error": str(e)}), 502
    g["thread_id"] = tid
    g.setdefault("chat", []).extend([
        {"role": "user", "text": question, "ply": ply, "t": time.strftime("%H:%M")},
        {"role": "gpt", "text": answer, "ply": ply, "t": time.strftime("%H:%M"), "model": model, "effort": effort},
    ])
    save_game(g)
    return jsonify({"answer": answer, "model": model, "effort": effort})


@app.post("/api/chat/reset")
def api_chat_reset():
    g = load_game(request.get_json().get("game_id", ""))
    if not g:
        return jsonify({"error": "没有这盘棋"}), 404
    g["chat"], g["thread_id"] = [], None
    save_game(g)
    return jsonify({"ok": True})


# ---------------------------------------------------------------- 观赛

def _outcome(b):
    o = b.outcome(claim_draw=False)
    if not o:
        return None
    reason = {chess.Termination.CHECKMATE: "将杀", chess.Termination.STALEMATE: "逼和",
              chess.Termination.INSUFFICIENT_MATERIAL: "子力不足，和棋",
              chess.Termination.SEVENTYFIVE_MOVES: "75 步规则，和棋",
              chess.Termination.FIVEFOLD_REPETITION: "五次重复局面，和棋",
              chess.Termination.FIFTY_MOVES: "50 步规则，和棋",
              chess.Termination.THREEFOLD_REPETITION: "三次重复局面，和棋"}.get(o.termination, "对局结束")
    return {"result": o.result(), "reason": reason,
            "winner": None if o.winner is None else ("w" if o.winner else "b")}


@app.post("/api/watch/state")
def watch_state():
    data = request.get_json()
    if not isinstance(data, dict):
        return jsonify(error="观赛棋谱格式无效。"), 400
    steps = []
    try:
        board = watch_board(data.get("moves", []), steps, data.get("start_fen", chess.STARTING_FEN))
        if "entry" in data:
            enter_moves(board, data["entry"], steps)
    except ValueError as exc:
        return jsonify(error=str(exc)), 400
    outcome = _outcome(board)
    return jsonify(moves=steps, start_fen=board.root().fen(en_passant="fen"),
                   fen=board.fen(), outcome=outcome, check=board.is_check(),
                   legal=[] if outcome else [m.uci() for m in board.legal_moves])


@app.post("/api/watch/analysis")
def watch_analysis():
    data = request.get_json()
    if not isinstance(data, dict):
        return jsonify(error="观赛棋谱格式无效。"), 400
    try:
        board = watch_board(data.get("moves", []), start_fen=data.get("start_fen", chess.STARTING_FEN))
    except ValueError as exc:
        return jsonify(error=str(exc)), 400
    try:
        lines = pool.analyse(board, cfg["explore"]["depth"], cfg["explore"]["seconds"], 3)
    except (OSError, chess.engine.EngineError, TimeoutError) as exc:
        return jsonify(error=f"Stockfish 分析失败，请检查引擎配置后重试。{exc}"), 503
    candidates = [describe_line(board, line) for line in lines or []]
    if candidates:
        _, index = course_catalog()
        before = _epd(board)
        for candidate in candidates:
            first = candidate["steps"][0]
            after = " ".join(first["fen"].split()[:4])
            for course, line, step in index.get(after, ()):
                move = line["steps"][step - 1]
                prior = line["steps"][step - 2]["fen"] if step > 1 else chess.STARTING_FEN
                if (move["uci"] == first["uci"] and move["comment"] and "?" not in move["glyph"]
                        and before == " ".join(prior.split()[:4])):
                    candidate["lesson"] = {"text": move["comment"], "name": course["name"],
                                           "course": course["id"], "line": line["id"], "step": step}
                    break
    return jsonify(fen=board.fen(), opening=_opening_name(board), lines=candidates,
                   outcome=_outcome(board))



# ---------------------------------------------------------------- 开局库

def _opening_name(board):
    hit = opening_book().get(_epd(board))
    return {"eco": hit[0], "en": hit[1], "cn": hit[2]} if hit else None


@lru_cache(maxsize=1)
def _compile_catalog(source_versions):
    courses = opening_courses.compile_courses(_opening_name)
    return courses, opening_courses.lesson_index(courses)


def course_catalog():
    paths = sorted(glob.glob(os.path.join(opening_courses.COURSES_DIR, "*.py")))
    return _compile_catalog(tuple((path, os.stat(path).st_mtime_ns) for path in paths))


@app.get("/api/learn/courses")
def api_learn_courses():
    try:
        courses, _ = course_catalog()
        return jsonify(courses)
    except ValueError as e:
        return jsonify({"error": str(e)}), 500


# ---------------------------------------------------------------- 本机扩展

def load_local_extension():
    """可选的本机扩展：local/ 目录不进仓库，存在时由它注册额外的页面和接口，并返回顶栏入口。"""
    if not os.path.isfile(os.path.join(BASE, "local", "__init__.py")):
        return []
    import local
    return list(local.register(app, cfg=cfg, gpt=gpt, records=RECORDS) or [])


extra_nav = load_local_extension()


@app.get("/api/nav")
def api_nav():
    return jsonify(extra_nav)


# ---------------------------------------------------------------- 启动

def free_port(start):
    for port in range(start, start + 20):
        with socket.socket() as s:
            if s.connect_ex(("127.0.0.1", port)) != 0:
                return port
    return start


if __name__ == "__main__":
    port = free_port(cfg["port"])
    url = f"http://127.0.0.1:{port}/"
    if "--no-browser" not in sys.argv:
        threading.Timer(1.2, lambda: webbrowser.open(url)).start()
    print(f"国际象棋复盘室已启动：{url}  （关闭这个窗口即退出）")
    try:
        app.run(host="127.0.0.1", port=port, threaded=True)
    finally:
        pool.close()
