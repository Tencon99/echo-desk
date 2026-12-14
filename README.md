# 回响笔记 · Echo Desk

运行在 Mac 上的单人会议笔记。支持离线录音、会议摘要、待办、提醒和历史检索。

[演示视频](docs/demo.mp4) · [需求与验收](docs/PRD.md) · [开发记录和回滚](docs/工程记录.md)

[手机端运行与验证](mobile/README.md) · [录音保存说明](docs/本机录音.md)

## 本地启动

准备 uv、Node.js 24、npm 和 ffmpeg。本机转写需预先缓存 faster-whisper small 模型。首次运行会联网安装依赖和构建网页。

```sh
./start.command
```

打开 http://127.0.0.1:8765 ，建议使用 Chrome 普通窗口。终端前台运行时按 Ctrl+C 停止。修改依赖后执行 `uv pip install -r requirements.txt`，修改网页后执行 `npm ci && npm run build`，再重启。

## 试用

- 点击「开始录音」，允许麦克风。音频每两秒保存到此浏览器的 IndexedDB。刷新后可回放已写入的分片，最后不足两秒的片段可能丢失。清除站点数据会删除录音，重要内容请导出备份。
- 选择「笔记」「待办」或「提醒」，填写内容后保存。提醒可选择日期和时间，在页面打开时提示。网页支持 ⌘ Enter 保存、⌘ K 搜索。每天可保存 10 条，查询和勾选免费。
- 点击「整理摘要与待办」前先填写本机 .env.local，保存即生效。文字使用百炼 DASHSCOPE_API_KEY。点击「导入音频」选择文件，或从「我的录音」点击「转成文字」，Mac 会在内存中处理并填回文字，单次最多 100 MB。文字整理需再次确认。云端单独计费。摘要与待办可逐项填入编辑框，确认后再保存。
- 新机器首次缓存模型可执行 `.venv/bin/python -c "from faster_whisper import WhisperModel; WhisperModel('small',device='cpu',compute_type='int8')"`。勿将应用暴露到公网，本地单用户模式无登录和磁盘加密。

## 架构

```mermaid
flowchart LR
  A[React] --> B[IndexedDB 录音分片]
  A --> C[FastAPI]
  C --> D[本机意图分类与工具选择]
  D --> E[PostgreSQL 本地目录 .data]
  C -->|确认提交文字| F[千问]
  C -->|本机内存转写| G[Whisper small]
  I[Flutter] --> C
  C -->|确认后保存| E
```

界面按所选类型保存，不改写原文。旧版指令接口仍支持字符 TF-IDF 最近邻分类。云端输出只供预览。数据库以请求 UUID 去重，事务锁串行处理单人额度。运行 `.venv/bin/pytest -q` 验证独立测试库、并发、模拟云端与本机转写边界。

参考阿里云[摘要总结](https://help.aliyun.com/zh/tingwu/large-model-summary)和[要点提炼](https://help.aliyun.com/zh/tingwu/intelligent-summary)接口。MIT 许可。

## 硬件仿真

没有实物时可先运行 `./simulator/run.command --demo`。Wokwi 电路、串口桥、真机接口边界见[硬件接入说明](docs/HARDWARE.md)。
