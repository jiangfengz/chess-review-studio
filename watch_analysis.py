"""观赛录棋和候选线路讲解。从观赛起点按顺序校验实战和推演着法。"""
import re

import chess

from engine_analysis import PIECE_CN, PIECE_VALUE, move_label


def push_step(board, move):
    san = board.san(move)
    label = move_label(board, san)
    board.push(move)
    return {"uci": move.uci(), "san": san, "label": label, "fen": board.fen()}


def watch_board(moves, steps=None, start_fen=chess.STARTING_FEN):
    if not isinstance(moves, list):
        raise ValueError("观赛棋谱格式无效。")
    if not isinstance(start_fen, str) or len(start_fen.split()) != 6:
        raise ValueError("起始局面格式无效。")
    try:
        board = chess.Board(start_fen)
    except ValueError:
        raise ValueError("起始局面格式无效，请检查局面设置。") from None
    status = board.status()
    if status & (chess.STATUS_NO_WHITE_KING | chess.STATUS_NO_BLACK_KING | chess.STATUS_TOO_MANY_KINGS):
        raise ValueError("请给白方和黑方各摆一个王。")
    if status & chess.STATUS_PAWNS_ON_BACKRANK:
        raise ValueError("兵不能放在第 1 或第 8 横排。")
    if status & (chess.STATUS_TOO_MANY_WHITE_PAWNS | chess.STATUS_TOO_MANY_BLACK_PAWNS |
                 chess.STATUS_TOO_MANY_WHITE_PIECES | chess.STATUS_TOO_MANY_BLACK_PIECES):
        raise ValueError("每方最多有 8 个兵、16 个棋子。")
    if status & chess.STATUS_BAD_CASTLING_RIGHTS:
        raise ValueError("请检查易位权，王和对应的车须在原位。")
    if status & chess.STATUS_INVALID_EP_SQUARE:
        raise ValueError("吃过路兵目标格与兵的位置或行棋方不符。")
    if status & chess.STATUS_OPPOSITE_CHECK:
        raise ValueError("未轮到走棋的一方正在被将军，请检查摆位和行棋方。")
    if status != chess.STATUS_VALID:
        raise ValueError("这个局面无法在实战中出现，请检查摆位和行棋方。")
    for token in moves:
        if not isinstance(token, str):
            raise ValueError("观赛棋谱含有无效着法。")
        move = board.parse_uci(token)
        if not move or board.is_game_over(claim_draw=False):
            raise ValueError("观赛棋谱含有无效着法。")
        if steps is None:
            board.push(move)
        else:
            steps.append(push_step(board, move))
    return board


def enter_moves(board, entry, steps):
    if not isinstance(entry, str):
        raise ValueError("请输入棋谱记号。")
    # 接受直播常用的「1.e4 e5 2.Nf3」，先在请求内全部校验，成功后才交给页面。
    tokens = re.sub(r"\d+\.(?:\.\.)?", " ", entry).split()
    if not tokens:
        raise ValueError("请输入着法，例如 e4 或 Nf3。")
    for token in tokens:
        if board.is_game_over(claim_draw=False):
            raise ValueError("棋局已经结束，无法继续录入。")
        try:
            move = board.parse_san(token.rstrip("!?").replace("0-0-0", "O-O-O").replace("0-0", "O-O"))
            if not move:
                raise ValueError()
        except ValueError:
            side = "白方" if board.turn else "黑方"
            raise ValueError(f"第 {board.fullmove_number} 回合轮到{side}，无法走「{token}」。") from None
        steps.append(push_step(board, move))


def move_idea(board, move):
    """根据此步前后的棋盘说明可以核对的战术、子力活动和中心控制。"""
    src, dst = move.from_square, move.to_square
    square = chess.square_name(dst)
    piece = board.piece_type_at(src)
    name = PIECE_CN[piece]
    after = board.copy(stack=False)
    after.push(move)
    if after.is_checkmate():
        return f"{name}走到 {square} 将杀，对方没有合法应手"
    if board.is_castling(move):
        return ("短易位" if board.is_kingside_castling(move) else "长易位") + "，王离开中路，车也随之靠近中央"
    if move.promotion:
        idea = f"兵在 {square} 升变为{PIECE_CN[move.promotion]}"
    elif board.is_capture(move):
        victim = chess.PAWN if board.is_en_passant(move) else board.piece_type_at(dst)
        idea = f"{name}在 {square} 吃过路兵" if board.is_en_passant(move) else f"{name}在 {square} 吃掉对方的{PIECE_CN[victim]}"
    elif board.is_check():
        idea = f"{name}走到 {square}，解除对王的将军"
    elif (piece in (chess.KNIGHT, chess.BISHOP) and chess.square_rank(src) == (0 if board.turn else 7)
          and chess.square_rank(dst) != chess.square_rank(src)):
        idea = f"把底线的{name}发展到 {square}"
    elif piece == chess.PAWN and dst in (chess.D4, chess.E4, chess.D5, chess.E5):
        idea = f"用兵占据中心格 {square}"
    elif piece == chess.ROOK and not after.pieces(chess.PAWN, board.turn) & chess.BB_FILES[chess.square_file(dst)]:
        idea = f"把车放到 {square}，该列没有己方兵阻挡"
    else:
        idea = f"{name}从 {chess.square_name(src)} 走到 {square}"
    if after.is_check():
        return idea + "，同时将军，对方必须应将"
    attacks = after.attacks(dst)
    new_targets = [sq for sq in attacks & after.occupied_co[not board.turn]
                   if PIECE_VALUE[after.piece_type_at(sq)] >= 3 and sq not in board.attacks(src)]
    if new_targets:
        target = max(new_targets, key=lambda sq: PIECE_VALUE[after.piece_type_at(sq)])
        return idea + f"，瞄准 {chess.square_name(target)} 的{PIECE_CN[after.piece_type_at(target)]}"
    if board.is_attacked_by(not board.turn, src) and not after.is_attacked_by(not board.turn, dst):
        return idea + f"，离开对方正在攻击的 {chess.square_name(src)} 格"
    new_cover = attacks & after.occupied_co[board.turn] & ~board.attacks(src)
    defended = [sq for sq in new_cover if after.is_attacked_by(not board.turn, sq)
                and after.piece_type_at(sq) != chess.KING]
    if defended:
        target = max(defended, key=lambda sq: PIECE_VALUE[after.piece_type_at(sq)])
        return idea + f"，为受攻的 {chess.square_name(target)} {PIECE_CN[after.piece_type_at(target)]}增加保护"
    if piece == chess.PAWN:
        for sq in after.pieces(chess.BISHOP, board.turn):
            opened = (after.attacks(sq) & ~board.attacks(sq)) & ~after.occupied_co[board.turn]
            if len(opened) >= 2:
                return idea + f"，打开 {chess.square_name(sq)} 象的斜线"
    center = [chess.square_name(sq) for sq in (chess.D4, chess.E4, chess.D5, chess.E5) if sq in attacks]
    if center:
        return idea + "，控制 " + "、".join(center)
    return idea


def describe_line(board, line):
    cursor = board.copy(stack=False)
    steps, ideas = [], []
    for token in line["pv_uci"]:
        move = chess.Move.from_uci(token)
        if not cursor.is_legal(move):
            break
        if len(steps) < 3:
            ideas.append(move_idea(cursor, move))
        steps.append(push_step(cursor, move))
    return {"score": line["text"], "depth": line.get("depth"), "steps": steps, "ideas": ideas}
