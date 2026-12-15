# 回响笔记 · Echo Desk

回响是一个语音便签 Demo：按住仿真设备说话，松手后上传，网页和手机可以查看同一条便签、回放原音，并看到转写、摘要和待办。没有实物时可用板载合成音源；真实硬件、蓝牙配对和生产部署不在这次验收范围内。

[早期单人模式视频](docs/demo.mp4) · [需求与验收](docs/PRD.md) · [开发记录和回滚](docs/工程记录.md)

[手机端运行与验证](mobile/README.md) · [试用验收清单](docs/PILOT_ACCEPTANCE.md) · [录音保存说明](docs/本机录音.md) · [试点录音队列与恢复](docs/PILOT_PROCESSING.md)

## 选择演示入口

| 模式 | 验收范围 |
| --- | --- |
| 板载音源仿真 | Wokwi 长按、松手上传，网页与手机读取同一条语音便签。使用合成样本，不需要电脑麦克风。 |
| Mac 原生录音 | Wokwi 按键控制 Mac 录音助手；首次需要本人允许麦克风。浏览器不负责收音。 |
| 邀请试用 | 账号隔离、设备便签、个人额度、网页跨设备操作；不等于 Flutter 单人模式的全部功能。 |

从[硬件说明的板载音源章节](docs/HARDWARE.md#板端模拟音频不调用-mac-或浏览器的麦克风)开始。无 Wokwi 授权时先运行自动回归；脚本回放不能代替实际点击仿真板。App 两种模式的入口见[移动端说明](mobile/README.md)。

## 本地启动（单用户）

准备 uv、Node.js 24、npm 和 ffmpeg。本机转写需预先缓存 faster-whisper small 模型。首次运行会联网安装依赖和构建网页。

```sh
./start.command
```

打开 http://127.0.0.1:8765 ，建议使用 Chrome 普通窗口。终端前台运行时按 Ctrl+C 停止。修改依赖后执行 `uv pip install -r requirements.txt`，修改网页后执行 `npm ci && npm run build`，再重启。

## 试用

- 点击「开始录音」，允许麦克风。音频每两秒保存到此浏览器的 IndexedDB。刷新后可回放已写入的分片，最后不足两秒的片段可能丢失。清除站点数据会删除录音，重要内容请导出备份。
- 选择「笔记」「待办」或「提醒」，填写内容后保存。提醒可选择日期和时间，在页面打开时提示。网页支持 ⌘ Enter 保存、⌘ K 搜索。手动保存、查询和勾选不占智能整理额度。
- 点击「整理摘要与待办」前先填写本机 .env.local，保存即生效。文字使用百炼 DASHSCOPE_API_KEY。点击「导入音频」选择文件，或从「我的录音」点击「转成文字」，Mac 会在内存中处理并填回文字。新录音单条最多 2 分钟，到时自动结束并保存。文字整理需再次确认。云端单独计费。确认后由千问 Agent 自行调用白名单工具，产品界面回显摘要与已保存的待办；每天最多 10 次智能整理。
- 新机器首次缓存模型可执行 `.venv/bin/python -c "from faster_whisper import WhisperModel; WhisperModel('small',device='cpu',compute_type='int8')"`。勿将应用暴露到公网，本地单用户模式无登录和磁盘加密。

## 单人模式架构

邀请试点的异步处理链路见[录音队列与恢复](docs/PILOT_PROCESSING.md)。

```mermaid
flowchart LR
  A[React] --> B[IndexedDB 录音分片]
  A --> C[FastAPI]
  C --> D[手动笔记与 Agent 工具]
  D --> E[PostgreSQL 本地目录 .data]
  C -->|确认提交文字| F[千问]
  C -->|本机内存转写| G[Whisper small]
  I[Flutter 录音与离线队列] --> C
  H[Wokwi 设备按键] -->|本机串口桥| A
  D -->|使用 UUID 幂等写入| E
```

界面按所选类型保存，不改写原文。旧版指令接口仍支持字符 TF-IDF 最近邻分类。Agent 可保存便签、搜索历史、创建和查看待办、完成明确指定的待办、设置提醒。产品页只显示状态和结果；开发侧执行记录仅在鉴权后的本机后台查看，不记录模型隐藏推理。数据库以请求 UUID 去重，事务锁限制北京时间每日 10 次 AI 处理。测试使用隔离库。运行 `.venv/bin/pytest -q` 验证独立测试库、并发、模拟云端与本机转写边界。

模型调用参考[阿里云百炼 Function Calling](https://help.aliyun.com/zh/model-studio/qwen-function-calling)。MIT 许可。

## 硬件仿真

没有实物时可先运行 `./simulator/run.command --demo`。Wokwi 电路、串口桥、真机接口边界见[硬件接入说明](docs/HARDWARE.md)。

## Part B 验收

- **Agent 实测**：网页先手动保存「青柠样机周五下午评审」，再输入「查找青柠样机的评审时间，并创建待办：会前确认投影」，点击「整理摘要与待办」。查看摘要与已保存的待办。工具调用只在开发后台查看。真实调用需要有效的千问密钥。
- **额度、重试和权限**：执行 `.venv/bin/pytest -q`。测试使用隔离数据库，不用真实账号和笔记。Free 每天 10 次以北京时间计；同 UUID 重试不重复写入，普通手动保存不消耗 AI 次数。
- **语音链路**：`./simulator/run.command --demo` 使用合成语音验证本机转写。要一并验证真实千问工具调用，可显式运行 `ECHO_SUMMARY=1 ./simulator/run.command --demo`，仅发送合成样本的转写文字，可能产生费用。
- **手机离线**：逐条授权后才排队，保留音频文件，网络恢复时重放同一请求编号；参见 [Flutter 验收](mobile/README.md)。「相关推荐」入口默认开启，不会自动发送文字；展开单条便签后主动查找，可先看完整原文再确认，已有关系可以解除。可选配置见[智能关联](docs/RELATED_NOTES.md)。

## 本机执行后台（可选）

仅开发/验收需要。见 [Harness 管理页](docs/AGENT_ADMIN.md)。普通产品页没有入口，默认不启用。
