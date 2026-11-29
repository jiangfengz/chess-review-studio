"""Stockfish 分析：解析 PGN、逐个局面评估、给每步棋分类并生成中文提示。"""
import io
import math
import re
import queue
import threading
from concurrent.futures import ThreadPoolExecutor

import chess
import chess.engine
import chess.pgn

MATE_CP = 10000  # 将杀折算成的分数（白方视角 ±）

PIECE_VALUE = {chess.PAWN: 1, chess.KNIGHT: 3, chess.BISHOP: 3,
               chess.ROOK: 5, chess.QUEEN: 9, chess.KING: 0}
PIECE_CN = {chess.PAWN: "兵", chess.KNIGHT: "马", chess.BISHOP: "象",
            chess.ROOK: "车", chess.QUEEN: "后", chess.KING: "王"}

CLASS_CN = {
    "brilliant": "精彩", "great": "妙手", "best": "最佳", "excellent": "优秀", "good": "不错",
    "book": "开局库", "inaccuracy": "不精确", "mistake": "失误", "blunder": "严重失误",
    "miss": "错失机会", "forced": "唯一着法",
}
BAD_CLASSES = ("inaccuracy", "mistake", "blunder", "miss")
UNCOUNTED = ("forced", "book")  # 不计入准确率
PHASE_CN = {"opening": "开局", "middlegame": "中局", "endgame": "残局"}

# 改了分类、准确率或总结的算法就加 1：旧记录读取时用保存的引擎数据重新生成，不用重跑 Stockfish
REVIEW_VERSION = 3


# ---------------------------------------------------------------- 基础工具

def win_pct(cp_mover):
    """走棋方视角的分数 -> 胜率（0-100），用 lichess 的公式。"""
    cp = max(-MATE_CP, min(MATE_CP, cp_mover))
    return 50 + 50 * (2 / (1 + math.exp(-0.00368208 * cp)) - 1)


def move_accuracy(loss):
    """单步准确率（lichess 公式），loss 为胜率损失。"""
    return max(0.0, min(100.0, 103.1668 * math.exp(-0.04354 * loss) - 3.1669))


def score_text(white_score):
    if white_score.is_mate():
        m = white_score.mate()
        return f"M{m}" if m > 0 else f"-M{abs(m)}"
    return f"{white_score.score() / 100:+.2f}"


def is_mate_cp(cp):
    return abs(cp) >= MATE_CP - 500


def material(board, color):
    return sum(PIECE_VALUE[p.piece_type] for p in board.piece_map().values() if p.color == color)


def material_diff(board, color):
    return material(board, color) - material(board, not color)


def san_list(board, uci_moves, limit=None):
    b = board.copy(stack=False)
    out = []
    for u in uci_moves[:limit] if limit else uci_moves:
        m = chess.Move.from_uci(u)
        if not b.is_legal(m):
            break
        out.append(b.san(m))
        b.push(m)
    return out


def format_line(board, sans):
    """['Nf3', 'Nc6'] -> '3. Nf3 Nc6'，带回合数。"""
    parts = []
    num, white = board.fullmove_number, board.turn == chess.WHITE
    for i, s in enumerate(sans):
        if white:
            parts.append(f"{num}. {s}")
        elif i == 0:
            parts.append(f"{num}...{s}")
        else:
            parts.append(s)
        if not white:
            num += 1
        white = not white
    return " ".join(parts)


def move_label(board, san):
    """局面 board 下走 san 的完整记号，如 '12...Nxc4'。"""
    return f"{board.fullmove_number}{'.' if board.turn == chess.WHITE else '...'} {san}".replace("... ", "...")


def terminal_eval(board):
    if board.is_checkmate():
        cp = -MATE_CP if board.turn == chess.WHITE else MATE_CP
        return {"cp": cp, "text": "将杀", "lines": []}
    return {"cp": 0, "text": "和棋", "lines": []}


# ---------------------------------------------------------------- 引擎

class Engine:
    """一个常驻的 Stockfish 进程。"""

    def __init__(self, path, threads=4, hash_mb=256):
        self.path, self.threads, self.hash_mb = path, threads, hash_mb
        self._engine = None

    def _get(self):
        if self._engine is None:
            try:
                self._engine = chess.engine.SimpleEngine.popen_uci(self.path)
            except FileNotFoundError as exc:
                raise FileNotFoundError("找不到 Stockfish。请设置 STOCKFISH_PATH，或在 config.json 中填写 stockfish_path。") from exc
            self._engine.configure({"Threads": self.threads, "Hash": self.hash_mb})
        return self._engine

    def analyse(self, board, limit, multipv=3):
        for attempt in range(2):
            try:
                return self._get().analyse(board, limit, multipv=multipv)
            except (chess.engine.EngineTerminatedError, chess.engine.EngineError):
                self._engine = None
                if attempt:
                    raise

    def close(self):
        if self._engine is not None:
            try:
                self._engine.quit()
            except Exception:
                pass
            self._engine = None


class EnginePool:
    """几个 Stockfish 进程并行分析不同局面，比单进程开很多线程更高效。"""

    def __init__(self, path, engines=4, threads=4, hash_mb=256):
        self._free = queue.Queue()
        self.size = engines
        for _ in range(engines):
            self._free.put(Engine(path, threads, hash_mb))

    def analyse(self, board, depth=20, seconds=1.5, multipv=3):
        """返回该局面的前 multipv 条线路（白方视角分数）。终局返回 None。"""
        if board.is_game_over(claim_draw=False):
            return None
        limit = chess.engine.Limit(depth=depth, time=seconds)
        eng = self._free.get()
        try:
            infos = eng.analyse(board, limit, multipv)
        finally:
            self._free.put(eng)
        lines = []
        for info in infos:
            pv = info.get("pv") or []
            if not pv:
                continue
            ws = info["score"].white()
            pv_uci = [m.uci() for m in pv[:12]]
            sans = san_list(board, pv_uci)
            lines.append({
                "uci": pv_uci[0], "san": sans[0] if sans else pv_uci[0],
                "pv_uci": pv_uci, "pv_san": sans, "line": format_line(board, sans[:8]),
                "cp": ws.score(mate_score=MATE_CP), "text": score_text(ws),
                "depth": info.get("depth"),
            })
        return lines

    def position_eval(self, board, depth=20, seconds=1.5, multipv=3):
        lines = self.analyse(board, depth, seconds, multipv)
        if not lines:
            return terminal_eval(board)
        return {"cp": lines[0]["cp"], "text": lines[0]["text"], "lines": lines}

    def threat(self, board, depth=16, seconds=0.6):
        """“如果现在轮到对手走”，对手的最佳着法（chess.com 的“显示威胁”）。被将军时没有意义，返回 None。"""
        if board.is_check() or board.is_game_over(claim_draw=False):
            return None
        b = chess.Board(board.fen())
        b.turn = not b.turn
        b.ep_square = None
        if not b.is_valid() or b.is_game_over(claim_draw=False):
            return None
        lines = self.analyse(b, depth, seconds, 1)
        if not lines:
            return None
        l = lines[0]
        m = chess.Move.from_uci(l["uci"])
        victim = b.piece_at(m.to_square)
        # 空着之后的回合数对不上，线路不写回合数
        return {"uci": l["uci"], "san": l["san"], "line": " ".join(l["pv_san"][:6]), "cp": l["cp"], "text": l["text"],
                "capture": PIECE_CN[victim.piece_type] if victim else None,
                "mate": is_mate_cp(l["cp"]) and (l["cp"] > 0) == (b.turn == chess.WHITE)}

    def close(self):
        engines = []
        while not self._free.empty():
            engines.append(self._free.get())
        for e in engines:
            e.close()


# ---------------------------------------------------------------- PGN

def parse_pgn(pgn_text):
    game = chess.pgn.read_game(io.StringIO(pgn_text.strip()))
    if game is None:
        raise ValueError("没读到棋谱，请确认粘贴的是完整的 PGN。")
    moves = list(game.mainline())
    if not moves:
        msg = "棋谱里没有着法。"
        if game.errors:
            msg += f"（解析错误：{game.errors[0]}）"
        raise ValueError(msg)
    if game.errors:
        raise ValueError(f"棋谱解析出错：{game.errors[0]}")
    return game


TIMESTAMP_RE = re.compile(r"\[%timestamp\s+(\d+)\]")


def node_timestamp(node):
    """chess.com 的 [%timestamp N]：这步实际思考时间，单位 0.1 秒。没有就返回 None。"""
    m = TIMESTAMP_RE.search(node.comment or "")
    return int(m.group(1)) / 10 if m else None


def parse_time_control(tc):
    """'600' -> (600, 0)；'180+2' -> (180, 2)。"""
    try:
        base, _, inc = (tc or "").partition("+")
        return int(base), int(inc or 0)
    except ValueError:
        return None, 0


# ---------------------------------------------------------------- 分类与提示

def _capture_move(board, frm, to):
    p = board.piece_at(frm)
    promo = chess.QUEEN if p and p.piece_type == chess.PAWN and chess.square_rank(to) in (0, 7) else None
    return chess.Move(frm, to, promotion=promo)


def hanging(board, color):
    """轮到对手走时，color 方每个可以被白吃的子（不算兵和王）：{格子: 净得子力}。粗略的静态判断。"""
    out = {}
    for sq, p in board.piece_map().items():
        if p.color != color or p.piece_type in (chess.PAWN, chess.KING):
            continue
        takers = [a for a in board.attackers(not color, sq) if board.is_legal(_capture_move(board, a, sq))]
        if not takers:
            continue
        cheapest = min(PIECE_VALUE[board.piece_at(a).piece_type] for a in takers)
        gain = PIECE_VALUE[p.piece_type] - cheapest if board.attackers(color, sq) else PIECE_VALUE[p.piece_type]
        if gain > 0:
            out[sq] = gain
    return out


def sacrifice(board_before, move):
    """这步棋是否弃子：走完后有子可以被对手白吃，扣掉这步吃到的还净亏 ≥2 分。
    挂着的是刚走的那个子就算弃子；别的子要是这步新挂出来的才算。返回弃掉的子名或 None。"""
    mover = board_before.turn
    b = board_before.copy(stack=False)
    taken = b.piece_at(move.to_square)
    got = PIECE_VALUE[taken.piece_type] if taken else (1 if b.is_en_passant(move) else 0)
    b.push(move)
    if b.is_game_over(claim_draw=False):
        return None
    after = hanging(b, mover)
    if not after:
        return None
    flip = board_before.copy(stack=False)
    flip.turn = not flip.turn
    flip.ep_square = None
    before = hanging(flip, mover) if flip.is_valid() else {}
    best_sq, best_gain = None, 0
    for sq, gain in after.items():
        if sq != move.to_square and before.get(sq, 0) >= gain:
            continue  # 走之前就挂着，不是这步弃的
        if gain > best_gain:
            best_sq, best_gain = sq, gain
    if best_sq is None or best_gain - got < 2:
        return None
    return PIECE_CN[b.piece_at(best_sq).piece_type]


def classify(board_before, move, lines_before, eval_after, prev_rec, book=False):
    """返回 (类别, 胜率损失, 附加信息 dict)。"""
    mover = board_before.turn
    sign = 1 if mover == chess.WHITE else -1
    best = lines_before[0]
    best_cp = sign * best["cp"]

    played_line = next((l for l in lines_before if l["uci"] == move.uci()), None)
    if played_line is not None:
        played_cp = sign * played_line["cp"]
    else:
        played_cp = min(sign * eval_after["cp"], best_cp)

    w_best, w_played = win_pct(best_cp), win_pct(played_cp)
    loss = max(0.0, w_best - w_played)
    extra = {"win_before": round(w_best, 1), "win_after": round(w_played, 1)}

    if board_before.legal_moves.count() == 1:
        return "forced", 0.0, extra
    if book:
        return "book", loss, extra

    # 错过将杀：最佳线路 3 步内将杀，实际没走出将杀
    missed_mate = (best_cp >= MATE_CP - 3 and not (played_cp >= MATE_CP - 500))
    extra["missed_mate"] = bool(missed_mate)

    # 精彩：接近最佳的弃子，弃完局面不差，而且之前还没有大优到随便走都赢
    if loss <= 2 and w_played >= 45 and w_best < 95:
        sac = sacrifice(board_before, move)
        if sac:
            extra["sacrifice"] = sac
            return "brilliant", loss, extra

    if move.uci() == best["uci"]:
        cls = "best"
        if len(lines_before) >= 2:
            gap = w_best - win_pct(sign * lines_before[1]["cp"])
            recapture = (prev_rec is not None and prev_rec.get("capture")
                         and prev_rec.get("to") == chess.square_name(move.to_square))
            if gap >= 20 and w_best >= 40 and not recapture:
                cls = "great"
        return cls, 0.0, extra

    if loss <= 2:
        cls = "excellent"
    elif loss <= 5:
        cls = "good"
    elif loss <= 10:
        cls = "inaccuracy"
    elif loss <= 20:
        cls = "mistake"
    else:
        cls = "blunder"

    # 错失机会：对手上一步犯错给了机会（或有杀棋），自己没抓住
    opp_erred = prev_rec is not None and prev_rec.get("loss", 0) >= 10
    if missed_mate and loss >= 1:
        cls = "miss"
    elif loss >= 10 and opp_erred and w_best >= 65 and w_played >= 25:
        cls = "miss"
    return cls, loss, extra


def build_hint(rec, board_before, board_after, lines_before, eval_after, prev_rec):
    cls = rec["cls"]
    best = lines_before[0]
    mover = board_before.turn
    parts = []

    if cls == "forced":
        return "这是唯一的合法着法。"
    if cls == "book":
        name = rec.get("opening") or "开局理论"
        if rec.get("loss", 0) > 5:
            return (f"开局库里的着法（{name}），不过引擎并不喜欢它：首选 {best['san']}（{best['text']}），"
                    f"主要变化：{best['line']}。")
        return f"开局库里的着法（{name}）。"
    if cls == "brilliant":
        return (f"精彩的弃子！这步之后你的{rec.get('sacrifice', '子')}可以被对手吃掉，"
                f"但引擎认为这正是{'最好的' if rec['uci'] == best['uci'] else '几乎最好的'}着法"
                f"（{best['text']}），主要变化：{best['line']}。")
    if cls in ("best", "great"):
        parts.append("这是引擎的首选着法。")
        if cls == "great" and len(lines_before) >= 2:
            l2 = lines_before[1]
            parts.append(f"其他着法都会明显变差（次选 {l2['san']} 只有 {l2['text']}），这步找得很好！")
        return "".join(parts)
    if cls in ("excellent", "good"):
        sign = 1 if mover == chess.WHITE else -1
        if sign * best["cp"] >= MATE_CP - 10 and sign * eval_after["cp"] < sign * best["cp"]:
            return f"局面仍然必胜，但有更快的杀法：{best['line']}（{best['text']}）。"
        return f"接近最佳。引擎首选 {best['san']}（{best['text']}），主要变化：{best['line']}。"

    # 以下为不好的棋
    if cls == "miss":
        if rec.get("missed_mate"):
            parts.append(f"这里有将杀机会！{best['line']}（{best['text']}）。")
        elif prev_rec is not None:
            err = "严重失误" if prev_rec.get("loss", 0) >= 20 else "失误"
            parts.append(f"对手上一步 {prev_rec['label']} 是{err}，"
                         f"给了你机会：{best['san']} 能把局面变成 {best['text']}，"
                         f"而你走 {rec['san']} 之后只有 {eval_after['text']}。")

    refl = (eval_after.get("lines") or [None])[0]
    if refl:
        r_move = chess.Move.from_uci(refl["uci"])
        if is_mate_cp(refl["cp"]) and (refl["cp"] > 0) != (mover == chess.WHITE):
            parts.append(f"这步之后对手有杀棋：{refl['line']}（{refl['text']}）。")
        elif board_after.is_capture(r_move):
            victim = board_after.piece_at(r_move.to_square)
            name = PIECE_CN[victim.piece_type] if victim else "兵"  # 吃过路兵时目标格为空
            if rec.get("capture") and r_move.to_square == chess.parse_square(rec["to"]):
                parts.append(f"对手会 {refl['san']} 吃回来。")
            else:
                parts.append(f"对手可以 {refl['san']} 吃掉你在 {chess.square_name(r_move.to_square)} 的{name}。")
        else:
            parts.append(f"对手的最佳应对是 {refl['san']}。")
        # 沿引擎主线看子力变化（从走这步之前算起，兑子不算损失）
        b = board_after.copy(stack=False)
        start = material_diff(board_before, mover)
        n = 0
        for u in refl["pv_uci"][:6]:
            m = chess.Move.from_uci(u)
            if not b.is_legal(m):
                break
            b.push(m)
            n += 1
        swing = material_diff(b, mover) - start
        if swing <= -2 and n >= 2:
            parts.append(f"按引擎主线 {refl['line']}，算上你这步，你大约会净损失 {-swing} 分子力。")

    if not (cls == "miss" and parts and best["san"] in parts[0]):
        parts.append(f"更好的是 {best['san']}（{best['text']}），主要变化：{best['line']}。")
    else:
        parts.append(f"主要变化：{best['line']}。")
    return "".join(parts)


# ---------------------------------------------------------------- 开局库

_BOOK = None


def _epd(board):
    return " ".join(board.fen().split()[:4])


def opening_book():
    """{局面 EPD: (ECO, 英文名, 中文名)}。按局面而不是着法顺序查，换序也认得出来。"""
    global _BOOK
    if _BOOK is None:
        book = {}
        try:
            from openings import OPENINGS
        except Exception:  # noqa: BLE001  开局库缺失或写坏了，就当没有开局库
            OPENINGS = []
        # 短的先放：经过的中间局面先取短条目的名字，再被以它结尾的条目覆盖
        for eco, en, cn, sans in sorted(OPENINGS, key=lambda o: len(o[3].split())):
            b = chess.Board()
            seq = sans.split()
            for i, san in enumerate(seq):
                try:
                    b.push_san(san)
                except ValueError:
                    break
                key = _epd(b)
                if key not in book or i == len(seq) - 1:
                    book[key] = (eco, en, cn)
        _BOOK = book
    return _BOOK


# ---------------------------------------------------------------- 阶段

def _majors_minors(board):
    return sum(1 for p in board.piece_map().values() if p.piece_type not in (chess.PAWN, chess.KING))


def _backrank_sparse(board):
    w = sum(1 for sq in chess.SquareSet(chess.BB_RANK_1)
            if board.piece_at(sq) and board.piece_at(sq).color == chess.WHITE)
    b = sum(1 for sq in chess.SquareSet(chess.BB_RANK_8)
            if board.piece_at(sq) and board.piece_at(sq).color == chess.BLACK)
    return w < 4 or b < 4


def game_phases(boards, last_book):
    """每个局面属于开局 / 中局 / 残局（参照 lichess Divider 的判断，简化）。"""
    phases, phase = [], "opening"
    for i, b in enumerate(boards):
        mm = _majors_minors(b)
        if phase == "opening" and i > last_book and (mm <= 10 or _backrank_sparse(b)):
            phase = "middlegame"
        if phase != "endgame" and mm <= 6:
            phase = "endgame"
        phases.append(phase)
    return phases


def phase_grade(acc):
    """阶段准确率 -> 用哪个分类图标表示（chess.com 总结页的阶段评价）。"""
    for limit, cls in ((90, "best"), (80, "excellent"), (70, "good"), (60, "inaccuracy"), (50, "mistake")):
        if acc >= limit:
            return cls
    return "blunder"


# ---------------------------------------------------------------- 准确率

def game_accuracy(moves):
    """每方的整局准确率：逐步准确率的平均（唯一着法和开局库着法不算）。
    没用 lichess 的波动加权 + 调和平均：那套对业余对局里的几步大错惩罚很重，分数比 chess.com 低得多。"""
    out = {}
    for color in ("w", "b"):
        accs = [m["accuracy"] for m in moves if m["color"] == color and m["cls"] not in UNCOUNTED]
        out[color] = round(sum(accs) / len(accs), 1) if accs else None
    return out


# ---------------------------------------------------------------- 用时

BAD_TIME = ("mistake", "blunder", "miss")  # 用时分析里算“出错”的分类


def fmt_secs(s):
    s = int(round(s))
    return f"{s} 秒" if s < 60 else f"{s // 60} 分 {s % 60} 秒"


def fmt_clock(s):
    s = int(round(s))
    return f"{s // 60}:{s % 60:02d}"


def _avg_acc(ms):
    counted = [m["accuracy"] for m in ms if m["cls"] not in UNCOUNTED]
    return round(sum(counted) / len(counted), 1) if counted else None


def time_analysis(moves, base, inc):
    """每方的用时统计，并给每步标出长考 / 走得太快 / 时间紧张（写进 move 记录）。
    没有任何用时数据时返回 None。

    - 长考：用时 >= max(该方平均每步用时 x 2, 基础时间 / 40)，10 分钟棋至少 15 秒
    - 太快：不是开局库或唯一着法，用时 <= max(平均 x 0.35, 2 秒)
    - 时间紧张：走这步之前剩余时间 < max(基础时间 x 10%, 20 秒)
    """
    if not any("time_spent" in m for m in moves):
        return None
    out = {"base": base, "inc": inc}
    for color in ("w", "b"):
        mine = [m for m in moves if m["color"] == color and "time_spent" in m]
        if not mine:
            out[color] = None
            continue
        total = sum(m["time_spent"] for m in mine)
        avg = total / len(mine)
        long_t = max(avg * 2, (base or 600) / 40)
        fast_t = max(avg * 0.35, 2.0)
        trouble_t = max(base * 0.1, 20) if base else None
        clock_before = base
        for m in mine:
            if trouble_t is not None and clock_before is not None and clock_before < trouble_t:
                m["time_trouble"] = True
            if m["time_spent"] >= long_t:
                m["time_flag"] = "long"
            elif m["time_spent"] <= fast_t and m["cls"] not in UNCOUNTED:
                m["time_flag"] = "fast"
            if "clock" in m:
                clock_before = m["clock"]

        long_ = [m for m in mine if m.get("time_flag") == "long"]
        trouble = [m for m in mine if m.get("time_trouble")]
        by_phase = {}
        for ph in PHASE_CN:
            in_ph = [m for m in mine if m["phase"] == ph]
            if in_ph:
                t = sum(m["time_spent"] for m in in_ph)
                by_phase[ph] = {"seconds": round(t, 1), "moves": len(in_ph),
                                "share": round(100 * t / total, 1) if total else 0}
        last_clock = next((m["clock"] for m in reversed(mine) if "clock" in m), None)
        st = {
            "total": round(total, 1), "avg": round(avg, 1), "moves": len(mine),
            "long_threshold": round(long_t, 1), "fast_threshold": round(fast_t, 1),
            "trouble_threshold": trouble_t, "final_clock": last_clock,
            "long": [m["ply"] for m in long_],
            "fast_bad": [m["ply"] for m in mine if m.get("time_flag") == "fast" and m["cls"] in BAD_TIME],
            "long_bad": [m["ply"] for m in long_ if m["cls"] in BAD_TIME],
            "trouble": [m["ply"] for m in trouble],
            "trouble_bad": [m["ply"] for m in trouble if m["cls"] in BAD_TIME],
            "n_bad": sum(1 for m in mine if m["cls"] in BAD_TIME),
            "top": [m["ply"] for m in sorted(mine, key=lambda m: -m["time_spent"])[:5]],
            "long_accuracy": _avg_acc(long_),
            "other_accuracy": _avg_acc([m for m in mine if m.get("time_flag") != "long"]),
            "phases": by_phase,
        }
        st["insights"] = time_insights(st, moves, base)
        out[color] = st
    return out


def time_insights(st, moves, base):
    """几条中文的用时点评。"""
    by_ply = {m["ply"]: m for m in moves}

    def labels(plies, n=4):
        more = f" 等 {len(plies)} 步" if len(plies) > n else ""
        return "、".join(f"{by_ply[p]['label']}（{fmt_secs(by_ply[p]['time_spent'])}）" for p in plies[:n]) + more

    tips = []
    top = by_ply[st["top"][0]]
    tips.append(f"用时最多的一步是 {top['label']}，想了 {fmt_secs(top['time_spent'])}"
                f"（平均每步 {fmt_secs(st['avg'])}），结果是“{CLASS_CN[top['cls']]}”。")
    if st["long"]:
        la, oa = st["long_accuracy"], st["other_accuracy"]
        s = f"长考（≥ {fmt_secs(st['long_threshold'])}）{len(st['long'])} 次"
        if la is not None and oa is not None:
            s += f"，长考着法平均准确率 {la}，其余着法 {oa}"
            if la > oa + 3:
                s += "，多想确实有用。"
            elif la < oa - 3:
                s += "，长考反而走得更差，可能是局面本来就难，也可能想的方向不对。"
            else:
                s += "，相差不大。"
        else:
            s += "。"
        tips.append(s)
    if st["long_bad"]:
        tips.append(f"长考之后仍然出错：{labels(st['long_bad'])}。这些局面最值得重点复盘：想了很久还是没看到关键的应对。")
    if st["fast_bad"]:
        tips.append(f"走得太快的失误（≤ {fmt_secs(st['fast_threshold'])}）：{labels(st['fast_bad'])}。"
                    f"走之前多花几秒检查对手的吃子、将军和威胁，很可能就能避免。")
    ph = st["phases"].get("opening")
    if ph and st["total"] >= 60 and ph["share"] >= 30:
        tips.append(f"开局阶段用了 {fmt_secs(ph['seconds'])}（占总用时 {ph['share']:.0f}%），偏多；"
                    f"熟悉的开局可以走快一些，把时间留给中局。")
    if st["trouble"]:
        s = (f"从 {by_ply[st['trouble'][0]]['label']} 起剩余时间不到 {fmt_secs(st['trouble_threshold'])}，"
             f"在时间紧张中走了 {len(st['trouble'])} 步")
        s += f"，其中出错 {len(st['trouble_bad'])} 步：{labels(st['trouble_bad'], 3)}。" if st["trouble_bad"] else "，没有出大错。"
        tips.append(s)
    elif base and st["final_clock"] is not None and st["final_clock"] >= base * 0.3 and st["n_bad"]:
        tips.append(f"结束时还剩 {fmt_clock(st['final_clock'])}，时间充裕，却有 {st['n_bad']} 步失误；"
                    f"关键局面（吃子、将军、对手刚制造了威胁）可以多想一想。")
    return tips


# ---------------------------------------------------------------- 整局分析

def evaluate_positions(pool, boards, depth, seconds, progress=None):
    total = len(boards)
    positions = [None] * total
    done = [0]
    lock = threading.Lock()

    def work(i):
        b = boards[i]
        ev = pool.position_eval(b, depth=depth, seconds=seconds, multipv=3)
        positions[i] = {"fen": b.fen(), "cp": ev["cp"], "text": ev["text"], "lines": ev["lines"]}
        with lock:
            done[0] += 1
            if progress:
                progress(done[0], total)

    with ThreadPoolExecutor(max_workers=pool.size) as ex:
        list(ex.map(work, range(total)))
    return positions


def game_boards(game):
    board = game.board()
    nodes = list(game.mainline())
    boards = [board.copy()]
    for node in nodes:
        board.push(node.move)
        boards.append(board.copy())
    return nodes, boards


def build_review(pgn_text, positions, usernames=()):
    """用已有的引擎数据（每个局面的前几条线路）生成分类、提示和总结。不调用引擎，可以随时重跑。"""
    game = parse_pgn(pgn_text)
    headers = dict(game.headers)
    nodes, boards = game_boards(game)

    # 开局库：只对标准初始局面有效；一旦离开开局库就不再算
    book = opening_book() if boards[0].fen() == chess.STARTING_FEN else {}
    in_book, last_book, opening = bool(book), 0, None
    book_flags = []
    for i in range(1, len(boards)):
        hit = book.get(_epd(boards[i])) if in_book else None
        if hit:
            last_book, opening = i, hit
        else:
            in_book = False
        book_flags.append(bool(hit))
    phases = game_phases(boards, last_book)

    base, inc = parse_time_control(headers.get("TimeControl"))
    last_clock = {chess.WHITE: base, chess.BLACK: base}

    moves = []
    prev_rec = None
    for i, node in enumerate(nodes):
        bb, ba = boards[i], boards[i + 1]
        move = node.move
        mover = bb.turn
        san = bb.san(move)
        lines_before = positions[i]["lines"]
        eval_after = positions[i + 1]
        rec = {
            "ply": i + 1, "san": san, "uci": move.uci(), "label": move_label(bb, san),
            "color": "w" if mover == chess.WHITE else "b",
            "move_number": bb.fullmove_number, "phase": phases[i],
            "from": chess.square_name(move.from_square), "to": chess.square_name(move.to_square),
            "capture": bb.is_capture(move), "check": ba.is_check(),
            "eval_after": {"cp": eval_after["cp"], "text": eval_after["text"]},
        }
        if book_flags[i]:
            rec["opening"] = book[_epd(ba)][2]
        clk = node.clock()
        ts = node_timestamp(node)
        if clk is not None:
            rec["clock"] = round(clk, 1)
        if ts is not None:  # 优先用时间戳：它就是这步的思考时间
            rec["time_spent"] = round(ts, 1)
        elif clk is not None and last_clock[mover] is not None:
            rec["time_spent"] = round(max(0.0, last_clock[mover] - clk + inc), 1)
        if clk is not None:
            last_clock[mover] = clk

        if lines_before:
            cls, loss, extra = classify(bb, move, lines_before, eval_after, prev_rec, book_flags[i])
            rec.update(extra)
            rec.update({"cls": cls, "loss": round(loss, 1), "accuracy": round(move_accuracy(loss), 1),
                        "best": {k: lines_before[0][k] for k in ("san", "uci", "text", "line", "pv_uci")}})
            rec["hint"] = build_hint(rec, bb, ba, lines_before, eval_after, prev_rec)
        else:
            rec.update({"cls": "forced", "loss": 0.0, "accuracy": 100.0, "hint": ""})
        moves.append(rec)
        prev_rec = rec

    # 每方统计
    acc = game_accuracy(moves)
    stats = {}
    for color in ("w", "b"):
        mine = [m for m in moves if m["color"] == color]
        counts = {k: sum(1 for m in mine if m["cls"] == k) for k in CLASS_CN}
        by_phase = {}
        for ph in PHASE_CN:
            in_ph = [m for m in mine if m["phase"] == ph]
            counted = [m for m in in_ph if m["cls"] not in UNCOUNTED]
            if counted:
                a = round(sum(m["accuracy"] for m in counted) / len(counted), 1)
                by_phase[ph] = {"accuracy": a, "grade": phase_grade(a), "moves": len(in_ph)}
            elif in_ph and any(m["cls"] == "book" for m in in_ph):  # 只有开局库和唯一着法
                by_phase[ph] = {"accuracy": None, "grade": "book", "moves": len(in_ph)}
        stats[color] = {"accuracy": acc[color], "counts": counts, "phases": by_phase}

    names = {n.lower() for n in usernames}
    me = None
    if headers.get("White", "").lower() in names:
        me = "w"
    elif headers.get("Black", "").lower() in names:
        me = "b"

    first = {ph: next((i for i, p in enumerate(phases) if p == ph), None) for ph in PHASE_CN}
    time_stats = time_analysis(moves, base, inc)
    return {
        "headers": headers, "start_fen": boards[0].fen(), "moves": moves, "stats": stats, "me": me,
        "opening": {"eco": opening[0], "en": opening[1], "cn": opening[2], "ply": last_book} if opening else None,
        "phase_start": first, "time": time_stats, "review_version": REVIEW_VERSION, "pgn": pgn_text.strip(),
    }


def analyze_game(pool, pgn_text, depth=20, seconds=1.5, progress=None, usernames=()):
    game = parse_pgn(pgn_text)
    _, boards = game_boards(game)
    positions = evaluate_positions(pool, boards, depth, seconds, progress)
    res = build_review(pgn_text, positions, usernames)
    res.update(depth=depth, seconds=seconds, positions=positions)
    return res
