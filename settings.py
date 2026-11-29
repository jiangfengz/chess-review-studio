"""复盘服务与课程核对工具共用的本地配置。"""
import json
import os
from pathlib import Path


ROOT = Path(__file__).resolve().parent


def load_config():
    with (ROOT / "config.example.json").open(encoding="utf-8") as stream:
        config = json.load(stream)
    local = ROOT / "config.json"
    if local.is_file():
        with local.open(encoding="utf-8-sig") as stream:
            config.update(json.load(stream))

    # 单独的命令名交给 PATH 查找，带目录的相对路径从项目根目录解析。
    engine = os.path.expanduser(os.environ.get("STOCKFISH_PATH") or config["stockfish_path"])
    config["stockfish_path"] = str(ROOT / engine) if os.path.dirname(engine) else engine
    return config
