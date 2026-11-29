"""通过本机已登录的 Codex CLI（ChatGPT 账号）和 GPT 对话，解释棋局。"""
import json
import os
import shutil
import subprocess
import tempfile
import threading

from engine_analysis import CLASS_CN, fmt_clock, fmt_secs

SYSTEM_PROMPT = """你是一位耐心的国际象棋教练。学生是业余棋手（等级分约 {elo}），执{side}。
下面是一盘对局和 Stockfish 引擎的逐步分析。规则：
1. 以引擎数据为准，不要自己凭空推算长变化；引擎数据不足以确定时就直说。
2. 用中文、通俗地讲清楚“为什么”：涉及哪些棋子和格子、威胁是什么、战术主题（捉双、牵制、闪击、底线弱点等）或局面要点（出子、王的安全、兵形）。着法用 SAN 记谱。
3. 默认简洁（150-300 字），学生要求详细时再展开。
4. 评估分数是白方视角：正数白优，负数黑优，M3 表示 3 步杀。
5. 不要运行任何命令、不要读写文件，直接回答。

【对局信息】
{headers}

【PGN】
{pgn}

【逐步分析】（步 | 着法 | 分类 | 走后评估 | 引擎首选 | 首选评估 | 这步用时 | 走后剩余）
{table}
{time}"""


def _headers_text(h):
    keys = ["White", "WhiteElo", "Black", "BlackElo", "Result", "TimeControl", "Termination", "Date"]
    return "\n".join(f"{k}: {h[k]}" for k in keys if h.get(k))


def _table(game):
    rows = []
    for m in game["moves"]:
        best = m.get("best") or {}
        spent = fmt_secs(m["time_spent"]) if "time_spent" in m else "-"
        if m.get("time_flag") == "long":
            spent += "（长考）"
        elif m.get("time_flag") == "fast":
            spent += "（很快）"
        clock = fmt_clock(m["clock"]) if "clock" in m else "-"
        rows.append(f"{m['label']} | {CLASS_CN.get(m['cls'], m['cls'])} | {m['eval_after']['text']} | "
                    f"{best.get('san', '-')} | {best.get('text', '-')} | {spent} | {clock}")
    return "\n".join(rows)


def _time_text(game):
    t = game.get("time")
    if not t:
        return ""
    out = ["\n【用时分析】（程序根据棋谱里的时间算出）"]
    for c, side in (("w", "白方"), ("b", "黑方")):
        st = t.get(c)
        if not st:
            continue
        out.append(f"{side}：总用时 {fmt_secs(st['total'])}，平均每步 {fmt_secs(st['avg'])}"
                   + (f"，结束时剩 {fmt_clock(st['final_clock'])}" if st.get("final_clock") is not None else ""))
        out += [f"  - {s}" for s in st.get("insights", [])]
    return "\n".join(out) + "\n"


def _opening_text(game):
    op = game.get("opening")
    return f"\n开局：{op['cn']}（{op['eco']} {op['en']}），前 {op['ply']} 个半步在开局库里" if op else ""


def _board_ascii(fen):
    import chess
    b = chess.Board(fen)
    return str(b)


def system_context(game):
    me = game.get("me") or "w"
    h = game["headers"]
    elo = h.get("WhiteElo" if me == "w" else "BlackElo", "未知")
    return SYSTEM_PROMPT.format(elo=elo, side="白" if me == "w" else "黑",
                                headers=_headers_text(h) + _opening_text(game), pgn=game["pgn"], table=_table(game),
                                time=_time_text(game))


def position_context(game, ply, explore=None):
    """当前正在看的那一步 / 试走局面的详细数据。"""
    out = ["【学生现在正在看的局面】"]
    positions, moves = game["positions"], game["moves"]
    ply = max(0, min(ply, len(moves)))
    if ply == 0:
        out.append("开局初始局面。")
    else:
        m = moves[ply - 1]
        out.append(f"刚走的一步：{m['label']}（{'白' if m['color'] == 'w' else '黑'}方），"
                   f"分类：{CLASS_CN.get(m['cls'], m['cls'])}，胜率损失 {m.get('loss', 0)}%，"
                   f"走前评估 {positions[ply - 1]['text']} → 走后 {m['eval_after']['text']}。")
        if "time_spent" in m:
            flag = {"long": "，属于长考", "fast": "，走得很快"}.get(m.get("time_flag"), "")
            out.append(f"这步用时 {fmt_secs(m['time_spent'])}{flag}"
                       + (f"，走后剩余 {fmt_clock(m['clock'])}" if "clock" in m else "")
                       + ("，当时时间紧张" if m.get("time_trouble") else "") + "。")
        if m.get("hint"):
            out.append(f"程序自动提示：{m['hint']}")
        before = positions[ply - 1]["lines"]
        if before:
            out.append("走这步之前，引擎的前几选择：")
            out += [f"  {l['san']}（{l['text']}）：{l['line']}" for l in before]
    after = positions[ply]
    out.append(f"当前局面 FEN：{after['fen']}")
    out.append("棋盘（大写白子，小写黑子，上方是第 8 横排）：\n" + _board_ascii(after["fen"]))
    if after["lines"]:
        out.append("当前局面引擎的前几选择：")
        out += [f"  {l['san']}（{l['text']}）：{l['line']}" for l in after["lines"]]

    if explore and explore.get("fen"):
        out.append("\n【学生在这个局面基础上自己试走的变化】")
        out.append(f"试走着法：{' '.join(explore.get('moves') or [])}")
        out.append(f"试走后 FEN：{explore['fen']}")
        out.append("棋盘：\n" + _board_ascii(explore["fen"]))
        for l in explore.get("lines") or []:
            out.append(f"  引擎：{l['san']}（{l['text']}）：{l['line']}")
    return "\n".join(out)


EFFORT_CN = {"low": "低", "medium": "中", "high": "高", "xhigh": "超高", "max": "最高"}
SKIP_EFFORTS = {"ultra"}  # ultra 会自动拆任务给子代理，不适合聊天


def list_models(default_model, default_effort):
    """读 Codex 的模型缓存，返回可选模型及各自支持的推理档位。"""
    home = os.environ.get("CODEX_HOME") or os.path.join(os.path.expanduser("~"), ".codex")
    models = []
    try:
        with open(os.path.join(home, "models_cache.json"), encoding="utf-8") as f:
            data = json.load(f)
        for m in sorted(data.get("models", []), key=lambda m: m.get("priority", 99)):
            if m.get("visibility") != "list" or not m.get("slug"):
                continue
            efforts = [e["effort"] for e in m.get("supported_reasoning_levels", [])
                       if e.get("effort") and e["effort"] not in SKIP_EFFORTS]
            models.append({"slug": m["slug"], "name": m.get("display_name") or m["slug"],
                           "description": m.get("description", ""),
                           "efforts": efforts or [default_effort],
                           "default_effort": m.get("default_reasoning_level") or default_effort})
    except (OSError, ValueError, KeyError, TypeError):
        pass
    if not any(m["slug"] == default_model for m in models):
        models.insert(0, {"slug": default_model, "name": default_model or "Codex CLI 默认模型", "description": "config.json 里的默认模型",
                          "efforts": ["low", "medium", "high", "xhigh"], "default_effort": default_effort})
    return models


class CodexChat:
    def __init__(self, model="", effort="high", timeout=600):
        self.model, self.effort, self.timeout = model, effort, timeout
        self.exe = shutil.which("codex")
        # 在临时工作目录中调用 CLI，并使用只读沙盒。
        self.workdir = os.path.join(tempfile.gettempdir(), "chess_review_gpt")
        os.makedirs(self.workdir, exist_ok=True)
        self._locks = {}
        self._locks_guard = threading.Lock()

    def available(self):
        return self.exe is not None

    def _lock(self, key):
        with self._locks_guard:
            return self._locks.setdefault(key, threading.Lock())

    def models(self):
        return list_models(self.model, self.effort)

    def resolve(self, model=None, effort=None):
        """校验前端传来的模型和档位，不合法就退回默认值。"""
        models = {m["slug"]: m for m in self.models()}
        m = models.get(model) or models[self.model]
        if effort in m["efforts"]:
            e = effort
        elif m["slug"] == self.model and self.effort in m["efforts"]:
            e = self.effort
        else:
            e = m["default_effort"] if m["default_effort"] in m["efforts"] else m["efforts"][0]
        return m["slug"], e

    def ask(self, key, thread_id, prompt, model=None, effort=None):
        """发送一条消息。thread_id 为空时新开对话。返回 (回答, thread_id)。"""
        model, effort = model or self.model, effort or self.effort
        if not self.exe:
            raise RuntimeError("没找到 codex 命令。请确认 Codex CLI 已安装并登录（npm i -g @openai/codex，然后 codex login）。")
        common = ["-c", f"model_reasoning_effort={effort}", "--skip-git-repo-check", "--json"]
        if model:
            common.extend(["-m", model])
        with self._lock(key):
            fd, out_file = tempfile.mkstemp(suffix=".txt", dir=self.workdir)
            os.close(fd)
            try:
                if thread_id:
                    args = [self.exe, "exec", "resume", thread_id, *common, "-c", "sandbox_mode=read-only"]
                else:
                    args = [self.exe, "exec", *common, "--sandbox", "read-only"]
                args += ["-o", out_file, "-"]
                p = subprocess.run(args, input=prompt.encode("utf-8"), cwd=self.workdir,
                                   capture_output=True, timeout=self.timeout,
                                   creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
                new_id = thread_id
                for line in p.stdout.decode("utf-8", "replace").splitlines():
                    if '"thread_id"' in line:
                        try:
                            new_id = json.loads(line).get("thread_id") or new_id
                        except ValueError:
                            pass
                with open(out_file, encoding="utf-8") as f:
                    answer = f.read().strip()
                if p.returncode != 0 or not answer:
                    err = p.stderr.decode("utf-8", "replace").strip().splitlines()[-5:]
                    raise RuntimeError("GPT 调用失败：" + (" / ".join(err) or f"退出码 {p.returncode}"))
                return answer, new_id
            except subprocess.TimeoutExpired:
                raise RuntimeError(f"GPT 超过 {self.timeout} 秒没有回答，请稍后重试。")
            finally:
                try:
                    os.remove(out_file)
                except OSError:
                    pass
