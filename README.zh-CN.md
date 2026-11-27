<div align="center">

# SubForge

本地离线运行的 AI 视频双语字幕工具。支持本地音视频与在线视频链接，免费、无时长限制、无需配置编程环境。

[**English**](./README.md) | **简体中文**

[下载安装](../../releases) · [使用步骤](#使用步骤) · [核心特点](#核心特点) · [常见问题](#常见问题)

</div>

---

## 下载安装

前往 [**Releases**](../../releases) 页面下载对应系统的安装包，无需安装 Python、CUDA 工具包或其它运行依赖。

| 操作系统 | 安装包 | 说明 |
|---|---|---|
| Windows 10 / 11 (64位) | `SubForge_x64-setup.exe` | 安装后直接运行，支持 NVIDIA、AMD、Intel 显卡及纯 CPU |
| macOS (Apple Silicon / Intel) | `SubForge_aarch64.dmg` / `x64.dmg` | 拖入「应用程序」。首次打开若提示无法验证开发者，可在「系统设置 -> 隐私与安全性」中点击「仍要打开」 |
| Linux (64位) | `SubForge_amd64.AppImage` | 赋予可执行权限后直接运行 |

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

- **免环境配置，开箱可用**。许多本地开源字幕工具需要自行安装 Python、管理虚拟环境并匹配特定版本的 PyTorch 与显卡驱动。SubForge 打包为独立桌面程序，无论是 NVIDIA、AMD、Intel 显卡、Mac 还是核显轻薄本，均可在界面内一键下载对应组件，无需使用命令行。
- **结合上下文与主题翻译**。逐行孤立翻译容易丢失跨行句意，也容易翻错多义词（例如在计算机语境下将 `port` 误译为“港口”、`image` 误译为“图片”、内存 `free` 误译为“免费”）。SubForge 每次结合前后约 20 句对话以及视频标题、简介共同翻译，保证句意连贯与专业词汇准确。
- **断句自然，排版规整**。按语音停顿与语法结构切分字幕，避免三四个词频繁闪烁或三四行文字堆叠遮挡画面，同时完整保留网址、缩写与版本号。
- **低显存友好，支持多语种与多格式**。语音识别与翻译分阶段轮流使用显存，8G 显存乃至纯 CPU 设备均可稳定运行。支持简繁中文、英、日、韩、西、法、德、葡、俄共 10 种语言互译，可导出 `.srt`、双层样式 `.ass` 及 `.vtt`。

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
