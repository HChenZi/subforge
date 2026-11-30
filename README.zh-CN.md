<div align="center">

# SubForge

轻量、零 Python 依赖的离线双语字幕引擎与 CLI —— 专注长视频与技术内容的自然断句、上下文精翻与媒体库批量自动化。

[**English**](./README.md) | **简体中文**

[定位与边界](#定位与边界) · [下载安装](../../releases) · [使用步骤](#使用步骤) · [核心特点](#核心特点) · [CLI 与 Agent](#ai-agent-与命令行调用-subforge-cli)

</div>

---

## 定位与边界

SubForge **不是**大而全的 AI 语音或视频配音工作站，而是主动收缩边界、只把一件事做到极致：**以极低资源开销，离线生成具备“精翻级阅读体验”的双语字幕**。

- **专注解决**：技术分享、长视频、播客与个人媒体库场景下的核心痛点——自然断句与排版、专业术语与跨句上下文准确翻译、双层 `.ass` 样式、以及无人值守的批量补全与命令行自动化。
- **刻意不做**：声音克隆、AI 配音（Dubbing）、有声书合成，也不捆绑臃肿的 Python / PyTorch 运行环境。
- **轻量可集成**：基于 Tauri v2 + 零第三方 npm 依赖的 Node.js 编排层 + 原生推理引擎构建，自带独立 `subforge-cli`（支持纯 JSON 输出）并采用 **MIT** 协议，方便嵌入 NAS 媒体库、脚本或商业工作流。

---

## 下载安装

前往 [**Releases**](../../releases) 页面下载对应系统的安装包，无需安装 Python、CUDA 工具包或其它运行依赖。

| 操作系统 | 安装包 | 说明 |
|---|---|---|
| Windows 10 / 11 (64位) | `SubForge_*_x64_en-US.msi` / `x64-setup.exe` | 推荐优先使用 `.msi` 安装包（若 `.exe` 被安全软件拦截临时目录，请改用 `.msi`）。支持 NVIDIA、AMD、Intel 显卡及纯 CPU |
| macOS (Apple Silicon) | `SubForge_*_aarch64.dmg` | 拖入「应用程序」。首次打开若提示无法验证开发者，可在「系统设置 -> 隐私与安全性」中点击「仍要打开」（Intel Mac 暂未提供预编译安装包，可从源码运行） |
| Linux (64位) | `SubForge_*_amd64.AppImage` / `.deb` | AppImage 赋予可执行权限后直接运行，Ubuntu / Debian 也可直接安装 `.deb` |

> **当前测试覆盖说明**：Windows 11 (x64) 已完成本机全流程实测（FFmpeg 提取音频、CrispASR 识别、断句翻译、多格式导出与硬字幕烧录）；macOS (Apple Silicon) 与 Linux (Ubuntu x64) 已通过 GitHub Actions 独立二进制冒烟测试与上游下载源校验，图形界面交互持续完善中，欢迎通过 Issue 反馈各平台使用问题。

---

## 使用步骤

1. **初始化模型环境（仅首次运行需要）**
   启动软件后，界面会根据本机显卡或 CPU 自动匹配推荐的模型组合。国内网络可勾选「Hugging Face 国内镜像」，点击「一键下载并配置推荐套装」等待下载完成。
2. **添加视频或链接**
   将本地音视频文件（或整个文件夹）拖入窗口，或在输入框粘贴 YouTube / Bilibili 视频链接。选择目标语言后，点击「开始生成字幕」。
3. **导出、校对或压制**
   生成的 `.srt` 字幕默认保存在原视频同级目录，主流播放器会自动挂载。如需调整译文，点击任务右侧的「校对」可对照视频画面逐句修改，也可点击「压制硬字幕 MP4」直接导出成片。

---

## 核心特点

- **零 Python / PyTorch 依赖，轻量开箱可用**。区别于动辄捆绑完整 Python 环境与数 GB PyTorch 工具链的重型音视频工作站，SubForge 打包为轻量原生桌面程序与独立 CLI。无论 NVIDIA、AMD、Intel 显卡、Apple Silicon 还是核显轻薄本，均可在界面或命令行一键拉取匹配的原生推理引擎与模型。
- **上下文 + 术语表感知精翻**。逐行孤立翻译容易丢失跨行句意，也容易翻错技术多义词（例如计算机语境下将 `port` 误译为“港口”、`image` 误译为“图片”、内存 `free` 误译为“免费”）。SubForge 每次结合前后约 20 句对话、视频标题/简介与自定义术语表共同翻译，并支持 `polish` 润色与 `audit` 质检。
- **面向阅读体验的断句与确定性 QC**。基于词级时间戳对齐与动态规划断句，按语音停顿与语法边界切分字幕（而非粗糙的配音时间段），避免碎词闪烁或大段遮挡画面，同时完整保留网址、缩写与版本号。
- **低显存轮转调度，多语种多格式导出**。语音识别与翻译分阶段轮流占用显存并支持自动显存/内存混合 Offload，8G 显存乃至纯 CPU 设备均可稳定处理长视频。支持简繁中文、英、日、韩、西、法、德、葡、俄共 10 种语言互译，导出 `.srt`、双层样式 `.ass` 及 `.vtt`。
- **媒体库批量自动化 & Agent 友好**。原生支持目录增量补全（`batch --mode missing`）、YouTube/Bilibili 链接直拉与纯净 `--json` 输出的独立 `subforge-cli`。

---

## 硬件档位参考

软件启动时会自动选择匹配的预设档位，也可根据需求手动切换：

| 硬件配置 | 推荐档位 | 说明 |
|---|---|---|
| 轻薄本 / 核显 / 6G 及以下显存 | 极速 / 低配 | 采用轻量模型，无独立显卡也可正常运行 |
| 8G 显存主流显卡（如 RTX 4060、RX 7600） | 均衡推荐 | 兼顾生成速度与翻译质量，适合大多数日常场景 |
| 8~16G 显存 + 32G 内存 / Apple Silicon Mac | 大师叙事 / 硬核技术 | 将大参数模型自动分配至显存与系统内存协同运行，口语自然度与术语准确度更高 |
| 已配置 Ollama / LM Studio 或云端 API | 外部服务 | 无需下载本地翻译模型，直接接入现有接口 |

---

## 常见问题

**模型下载中断或速度较慢如何处理？**  
内置下载器支持断点续传，重新点击下载即可从中断处继续。国内网络环境建议开启界面上的镜像加速开关。

**长视频处理到一半关闭软件，是否需要重头开始？**  
不需要。超长音频会在语音停顿处自动分段识别，翻译过程也会按批次实时保存进度，重新启动任务后会自动跳过已完成的部分。

**生成的文件保存在什么位置？**  
本地音视频生成的字幕默认保存在原文件所在目录；通过网页链接下载的视频与字幕默认保存在软件数据目录下的 `media` 文件夹中，点击任务列表的「校对」可直接定位。

---

## AI Agent 与命令行调用 (`subforge-cli`)

桌面安装包内置了独立的 `subforge-cli` 可执行文件（与图形界面共享已下载的模型与配置，无需额外部署），也可直接交给 Claude Code、Cursor、Codex、OpenClaw 等 AI Agent 自动调用。项目内附带可直接加载的技能文件 [skills/subforge-cli/SKILL.md](./skills/subforge-cli/SKILL.md)。

传入 `--json` 时，运行日志输出至 `stderr`，`stdout` 仅返回标准 JSON 结果：

```bash
# 查看硬件状态与环境就绪情况
subforge-cli doctor --json

# 一键自动下载推荐引擎与模型套装（国内网络可加 --mirror）
subforge-cli setup --preset auto --mirror --json

# 处理本地视频或在线链接，返回生成字幕文件的路径 JSON
subforge-cli run ./video.mp4 --target-lang zh-CN --ass --json
subforge-cli run "https://www.youtube.com/watch?v=xxxx" --ass --burn --json

# 批量处理媒体库目录
subforge-cli batch --media-root ./videos --mode missing --json
```

<details>
<summary>从源码运行或自行打包桌面端</summary>

从源码运行需要 Node.js `>= 22.0.0`（无第三方 npm 运行时依赖）：

```bash
git clone https://github.com/hchenzi/subforge.git
cd subforge
./subforge-cli gui      # Windows 下可直接运行 subforge-cli.cmd gui
npm test
```

构建跨平台桌面安装包与独立 `subforge-cli` 二进制文件（需 Node.js 22 与 Rust 工具链）：

```bash
cd desktop
npm install
npm run build
```

</details>

---

## 许可证

项目源码采用 [MIT](./LICENSE) 协议开源。软件使用的推理引擎与模型权重均由客户端按需从上游官方仓库直接下载，受各自原有许可证约束。
