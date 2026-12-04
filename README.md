# Chess Review Studio · 国际象棋复盘室

把一盘 PGN 棋谱拖进浏览器，用本机 Stockfish 找出局面在哪一步发生了变化。你可以在失误前停下来重走，比较自己的选择和引擎给出的变化，再从实战局面跳到对应的中文开局课。

| 页面 | 可以做什么 |
| --- | --- |
| 复盘 `/` | 导入 PGN，查看双方准确率、用时和关键失误，在棋盘上试走候选着法 |
| 开局库 `/learn` | 从初始棋盘自由走子，推演引擎变化，跳到 22 门中文开局课里的对应讲解或练习 |
| 观赛 `/watch` | 粘贴棋盘截图或手动摆棋，录入双方着法，回看局面并查看 Stockfish 的前三条候选线路 |
| 个人统计 `/stats` | 按执子方、开局、对手和阶段筛选已分析的对局，从统计结果跳回出错的那一步 |

## 快速开始

项目使用 Python、Flask 和 python-chess。以下命令在项目根目录执行，已用 Python 3.11 验证。浏览器前端随项目提供。

**1. 创建虚拟环境并安装依赖**

Windows PowerShell：

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
```

macOS 或 Linux：

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

**2. 安装 Stockfish**

下载并解压适合当前系统的 Stockfish。默认配置会从系统 `PATH` 中查找名为 `stockfish` 的命令。也可以把解压后的引擎文件放进项目的 `bin/` 目录，在本地配置中指定路径。[Stockfish 官方下载](https://stockfishchess.org/download/)

例如，在 Windows 上将引擎命名为 `bin/stockfish.exe`，并在项目根目录新建 `config.json`，写入以下内容即可。也可以复制完整配置模板后再改。[配置模板](config.example.json)

```json
{
  "stockfish_path": "bin/stockfish.exe"
}
```

如果已经把引擎装在别处，可以填写可执行文件的绝对路径，或设置环境变量 `STOCKFISH_PATH`。环境变量优先于配置文件。带目录的相对路径从项目根目录解析。

**3. 启动并复盘第一盘棋**

Windows 双击 `启动.bat`，或在 PowerShell 运行：

```powershell
.\.venv\Scripts\python.exe app.py
```

macOS 或 Linux 运行：

```sh
.venv/bin/python app.py
```

浏览器会打开本机页面，默认地址为 `http://127.0.0.1:8765/`。端口占用时以终端显示的地址为准。给命令加上 `--no-browser` 可以手动打开页面，按 Ctrl+C 可结束服务。

点「新的对局」，拖入四回合将杀示例，选「快速」和「我执白方」，再点「开始分析」。结束后可以看到最后一步将杀、逐步用时和个人统计。另一份示例演示意大利开局。[带用时的将杀示例](examples/timed-mate.pgn) · [意大利开局示例](examples/italian-game.pgn)

## 个人设置与数据

- **自动识别执子方**　把自己的棋谱用户名填入本机 `config.json` 的 `usernames` 数组。默认数组为空，导入时可手动选择执白或执黑。个人统计根据这个选择归属着法。
- **分析速度**　`default_preset` 可取 `fast`、`standard`、`deep`。`presets` 里的 `depth` 和 `seconds` 是每个局面的搜索上限。`engines` 控制并行引擎数，`threads_per_engine` 和 `hash_mb` 分别是每个引擎的线程数和哈希表大小。修改配置后重启服务。
- **本地数据**　复盘结果、原始 PGN 和复盘问答保存在 `对局记录/`。观赛棋谱、开局学习进度和界面偏好保存在当前浏览器。Git 忽略本机配置、对局、引擎和虚拟环境。通过网页手动上传文件时，请自行跳过这些本地内容。[Git 忽略规则](.gitignore)
- **可选 GPT 讲解**　安装并登录本机 Codex CLI 后，可以在复盘页提问。发送问题时，程序会将棋谱（含 PGN 头信息）、局面、引擎分析和问题交给 CLI 使用的服务。普通复盘、开局练习和观赛分析均可离线使用。模型栏默认跟随 CLI，也可在 `gpt_model` 中填写可用模型。

## 课程与资源

完整使用说明包含着法分类、键盘操作、错题练习及课程目录。[使用指南](docs/guide.md)

课程源文件在 `courses/`，格式见开局解析模块。以下命令分别用于离线查开局名称和核对一条课程线路。线路核对会使用本机 Stockfish 并访问 Lichess，设置 `LICHESS_TOKEN` 可查询全网对局库。新报告写入 `tools/reports/`。使用当前虚拟环境的 Python 运行这些命令。[课程格式](opening_courses.py) · [随附的课程核对报告](docs/course-reports/)

```sh
python tools/verify_course.py --name Najdorf
python tools/verify_course.py courses/sicilian.py --line najdorf
```

经典棋子的图形由 Colin M. L. Burnett 创作，开局命名表来自 lichess-org/chess-openings。第三方素材的来源和许可见随附说明。[第三方素材说明](THIRD_PARTY_NOTICES.md)

## 贡献者

开局库自由棋盘、引擎推演与课程匹配功能由 OpenAI Codex 协助开发。

## 许可

本项目的代码和课程内容按 MIT 许可发布。第三方素材仍按各自的许可分发，见上方的第三方素材说明。[MIT 许可全文](LICENSE)
