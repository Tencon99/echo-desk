# Echo Desk 硬件仿真与接口交接

## 现在接在哪里

```
Wokwi ESP32 GPIO27（录音／停止键）＋GPIO26（红色状态灯）
 → UART 文本事件（VS Code Wokwi RFC2217，127.0.0.1:4401）
 → Mac 本地桥接 simulator/serial_bridge.py
 → 独立 Chrome 中的 Echo Desk「开始录音」
 → Chrome 虚拟麦克风播放 WAV → MediaRecorder → IndexedDB
```

串口桥复用现有录音页。网页模拟用新 PostgreSQL 库、独立浏览器配置和随机本机端口，正式网页 8765 不受影响。WAV 可以用 Mac 合成的中文测试音频，也可传入自己选的 WAV；录音不自动上传，不记录真实麦克风。S3 的 I²S 录音不在这套测试覆盖内。

## 串口协议 v1

115200 baud，ASCII 每行一个事件，终止符 LF 或 CRLF。ESP32 启动打印 `ECHO/1 READY`；同一按键首次按下打印 `ECHO/1 START`，再次按下打印 `ECHO/1 STOP`。固件做 40ms 消抖，25 秒自动停录。桥只接受这三行，忽略其他日志，重复 START/STOP 不重复操作，遇到 READY 时先结束未完成录音。为了保存可回放的样本，短按结束时，浏览器实际录音最少保留 3.5 秒；这与真实按键时长测量不同。

## 无 Wokwi 账号也可先验证前后端

在 Echo Desk 项目根目录（已经本地构建网页、安装 Python 依赖）运行：

```sh
./simulator/run.command --demo
# 想看实际测试浏览器时：
ECHO_SHOW=1 ./simulator/run.command --demo
```

脚本回放模拟 START/STOP，刷新后回放录音，调用 Mac 上的 Whisper small 实际转写，再保存并回读笔记。模型缓存方法见根目录 README。测试截图在 `simulator/.generated/echo-desk-demo.png`。默认不请求云服务。仅测试内置合成语音时可用 `ECHO_SUMMARY=1 ./simulator/run.command --demo` 验证真实千问摘要和待办，此选项会发送合成文本并消耗额度。

## 用 Wokwi 的按钮控制录音（已验收，无需编译）

Mac 的 Wokwi Community License 已激活。因 PlatformIO 镜像的 Xtensa 工具链下载失败，MVP 用预编译 MicroPython 1.23 固件加载同一套按钮状态机，串口协议、WAV 输入、网页录音链路不变。

1. 在 VS Code 单独打开 `simulator/micropython` 文件夹，运行 `Wokwi: Start Simulator`。Mac 上已放好固件。新电脑首次运行时，从 [MicroPython 官网](https://micropython.org/download/ESP32_GENERIC/) 下载 ESP32_GENERIC v1.23.0，保存为 `simulator/micropython/micropython.bin`，并在下方路径的 Python 环境安装 `pyserial==3.5`。
2. 在 Echo Desk 根目录运行 `./simulator/micropython/start.command`。脚本将本地 `main.py` 加载到模拟器内存，看到 `Wokwi ESP32 READY` 且测试 Chrome 打开后，点 Wokwi 蓝色 REC / STOP 按钮开始，再点一次停止。可加一个 WAV 路径，默认使用本地合成的测试语音。
3. 验收后 Ctrl+C 停桥，**关掉 Wokwi 仿真标签**。本机观察到 Wokwi 监听 4401 的设备地址是通配地址，单击暂停或停止不会释放；关闭标签才释放。只在可信网络执行，勿设公网或局域网转发。

### 串口与手机联调

已验证 Wokwi MicroPython 的 READY、蓝色按钮的开始和停止、红灯、Chrome 录音、回放、转写、千问摘要、待办和手机左滑后的网页同步。只使用合成语音和独立数据库。Wokwi 社区授权不随仓库分发。

启动 Wokwi 后，从仓库根目录运行以下命令。此模式只处理内置测试音频，自动确认提交合成文字并保存第一条建议待办。按键两次，间隔约 9 秒。

```sh
ECHO_VERIFY=1 ECHO_SUMMARY=1 ECHO_HOLD=1 ./simulator/micropython/start.command
```

等终端输出回放验证通过，复制同一终端输出的随机回环地址。进入 mobile 目录，在另一终端运行以下命令，将尖括号替换为模拟器编号及地址。请勿使用正式库。网页会等待最多十分钟，待勾选结果同步后结束。

```sh
flutter test -d <模拟器编号> --dart-define=ECHO_URL=<本轮录音页地址> integration_test/cross_test.dart
```

如果不测手机，省略 ECHO_HOLD。结束后关闭仿真标签并确认 4401 端口释放。

## Arduino / PlatformIO 备选固件（尚未完成交叉编译）

1. 用 VS Code 打开 `simulator` 子目录。加载官方 Wokwi 扩展（扩展 ID `Wokwi.wokwi-vscode`），首次按 F1 执行 `Wokwi: Request a new License`，完成浏览器授权。授权仅为运行模拟器；不用公开 Echo Desk。
2. 若 `.pio/build/esp32dev/firmware.bin` 不存在，在 Mac 上准备 PlatformIO 和 pyserial，然后编译：

```sh
# 从项目根目录执行
SIM_PY="$HOME/Library/Caches/EchoDesk/simulator-python"
mkdir -p "$HOME/Library/Caches/EchoDesk"
uv venv --python 3.12 "$SIM_PY"
uv pip install --python "$SIM_PY/bin/python" platformio==6.2.0 pyserial==3.5
(cd simulator && PLATFORMIO_CORE_DIR="$HOME/Library/Caches/EchoDesk/PlatformIO" "$SIM_PY/bin/pio" run)
```

3. F1 执行 `Wokwi: Start Simulator`，待仿真启动后，在项目根目录执行 `./simulator/run.command --serial`。可在最后再加音频文件路径。桥接 Chrome 打开后，点电路蓝色按键（或在 Wokwi 按 R）开始，再点一次停止；红灯需随录音状态切换。Echo Desk 里可看到新录音并回放。
4. 重启仿真造成串口断开时，重启桥接。桥接仅连接本机，不配置网络转发，也不需要 Wokwi 的网络网关。结束时在终端按 Ctrl+C，再关闭仿真标签。

[Wokwi 的 ESP32 外设支持](https://docs.wokwi.com/guides/esp32) · [VS Code 安装授权](https://docs.wokwi.com/vscode/getting-started) · [RFC2217 项目配置](https://docs.wokwi.com/vscode/project-config)

## 真机接入的下一阶段

- **不要把串口桥当产品接口。** 它只用来把虚拟按键接进现有页面。真机用 ESP32-S3 + I²S 麦克风录出单声道 16 kHz PCM，在设备侧封装 WAV。把 GPIO 状态和音频采集分成不同模块，先单独验证音质、丢帧和功耗。
- **MVP 建议让手机做中继。** Flutter 先做配对和设备接收，将录音保存到现有本地录音列表；USB 或 Wi-Fi 可先验证收件契约，蓝牙传输、断线续传需用真机验收。不得把当前无鉴权的单用户应用暴露到公网。
- 用户点击「转成文字」时用 `POST /api/audio` 向 Mac 发送音频，返回 transcript。确认后通过 `POST /api/organize` 提交文字生成摘要与待办，编辑后由 `POST /api/run` 分别保存。录音不上传 OSS。
- 如需真正提供给设备直接调用，另做鉴权接收接口；以 device_id + recording_id 去重，先确认文件落盘，再让设备删除原件。手机/硬件接入、真实听悟识别和真机验证都不是本轮结果。

## 回滚

测试库与正式库隔离。停掉模拟终端即可退出，不影响正式运行。开发文件位于 `simulator/`；机密、应用数据库、样本录音和生成截图不进 Git。
