# Echo Desk 硬件仿真与接口交接

先选模式：当前设备 Demo 是**长按录音、松手上传**。用固定输入验证请看「板端模拟音频」；用 Mac 麦克风请看「Mac 原生录音」。下面标记为旧版的双击流程不是当前设备 Demo。

## 设备、App 与网页如何协作

```mermaid
sequenceDiagram
    participant Board as Wokwi ESP32
    participant Bridge as 本机桥
    participant API as FastAPI
    participant Worker as 独立 Worker
    participant Web as 网页
    participant App as Flutter App
    Board->>Bridge: 松手后经 RFC2217 同步板载 WAV 和录音编号
    Bridge->>API: 上传原音并登记设备状态
    Note over Bridge,App: 本地联调也可由 App 从桥拉取，缓存后上传同一编号
    API-->>Web: 推送可回放与处理状态
    API-->>App: 返回同一账号的录音与状态
    API->>Worker: 邀请试点从 PostgreSQL 领取任务
    Worker->>API: 写入转写、摘要和待办
    API-->>Web: 推送任务完成
    API-->>App: 返回最新便签及处理结果
```

本机桥负责模拟蓝牙传输流程。仿真板与桥实际通过 RFC2217 串口通信，不会建立真实 BLE 连接；桥上传和 App 缓存上传是两种入口。当前仓库不包含实体硬件验收。

## 旧版：通过浏览器模拟录音

```
Wokwi ESP32 GPIO27（录音／停止键）＋GPIO26（红色状态灯）
 → UART 文本事件（VS Code Wokwi RFC2217，127.0.0.1:4401）
 → Mac 本地桥接 simulator/serial_bridge.py
 → 独立 Chrome 中的 Echo Desk「开始录音」
 → Chrome 虚拟麦克风播放 WAV → MediaRecorder → IndexedDB
```

串口桥复用现有录音页。网页模拟用新 PostgreSQL 库、独立浏览器配置和随机本机端口，正式网页 8765 不受影响。WAV 可以用 Mac 合成的中文测试音频，也可传入自己选的 WAV；录音不自动上传，不记录真实麦克风。S3 的 I²S 录音不在这套测试覆盖内。

## 串口协议 v1

115200 baud，ASCII 每行一个事件，终止符 LF 或 CRLF。ESP32 启动打印 `ECHO/1 READY`；同一按键首次按下打印 `ECHO/1 START`，再次按下打印 `ECHO/1 STOP`。固件在按键下降沿立即响应并忽略 65ms 内的抖动，25 秒自动停录。桥接收这三种事件及 PING 心跳，忽略其他日志，重复 START/STOP 不重复操作，遇到 READY 时先结束未完成录音。为了保存可回放的样本，短按结束时，浏览器实际录音最少保留 3.5 秒；这与真实按键时长测量不同。

## 无 Wokwi 账号也可先验证前后端

在 Echo Desk 项目根目录（已经本地构建网页、安装 Python 依赖）运行：

```sh
./simulator/run.command --demo
# 想看实际测试浏览器时：
ECHO_SHOW=1 ./simulator/run.command --demo
```

脚本回放模拟 START/STOP，刷新后回放录音，调用 Mac 上的 Whisper small 实际转写，再保存并回读笔记。模型缓存方法见根目录 README。测试截图在 `simulator/.generated/echo-desk-demo.png`。默认不请求云服务。仅测试内置合成语音时可用 `ECHO_SUMMARY=1 ./simulator/run.command --demo` 验证真实千问摘要和待办，此选项会发送合成文本并消耗额度。

## 旧版：双击按钮控制浏览器录音

Mac 的 Wokwi Community License 已激活。因 PlatformIO 镜像的 Xtensa 工具链下载失败，MVP 用预编译 MicroPython 1.23 固件加载同一套按钮状态机，串口协议、WAV 输入、网页录音链路不变。

1. 在 VS Code 单独打开 `simulator/micropython` 文件夹，运行 `Wokwi: Start Simulator`。Mac 上已放好固件。新电脑首次运行时，从 [MicroPython 官网](https://micropython.org/download/ESP32_GENERIC/) 下载 ESP32_GENERIC v1.23.0，保存为 `simulator/micropython/micropython.bin`，并在下方路径的 Python 环境安装 `pyserial==3.5`。
2. 在 Echo Desk 根目录运行 `./simulator/micropython/start.command`。脚本用同一个本机串口加载 `main.py` 并持续接收按键，看到 `Wokwi ESP32 READY` 且测试 Chrome 打开后，点 Wokwi 蓝色 REC / STOP 按钮开始，再点一次停止。可加一个 WAV 路径，默认使用本地合成的测试语音。
3. 验收后 Ctrl+C 停桥，**关掉 Wokwi 仿真标签**。本机观察到 Wokwi 监听 4401 的设备地址是通配地址，单击暂停或停止不会释放；关闭标签才释放。只在可信网络执行，勿设公网或局域网转发。

### 旧版：双击串口与手机联调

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
- 用户点击「转成文字」时用 `POST /api/audio` 向 Mac 发送音频，返回 transcript。确认后通过 `POST /api/agent/execute` 提交文字和唯一请求编号，模型调用工具，服务端事务保存摘要与待办。`POST /api/run` 仅用于用户手动记录。录音不上传 OSS。
- 如需真正提供给设备直接调用，另做鉴权接收接口；以 device_id + recording_id 去重，先确认文件落盘，再让设备删除原件。手机/硬件接入、真实听悟识别和真机验证都不是本轮结果。

## 回滚

测试库与正式库隔离。停掉模拟终端即可退出，不影响正式运行。开发文件位于 `simulator/`；机密、应用数据库、样本录音和生成截图不进 Git。

## 真麦克风演示（需在 Mac 上说话验收）

启动 Wokwi 后，从项目根目录运行 `ECHO_MIC=1 ./simulator/micropython/start.command`。首次按蓝键后，需要在测试 Chrome 中允许麦克风；如 macOS 另外弹权限也需允许。说一句测试话，再按一次结束。网页点「转成文字」使用本机 Whisper，最后如需云端摘要再点「整理摘要与待办」并确认。只有文字会传给千问，音频不出 Mac。此模式不能开启自动验收或自动整理。

Wokwi 不提供真实 BLE。Flutter 以后如需无实物验收，可用测试传输替身模拟扫描、连接、断连和收到音频文件；不等同于官方蓝牙栈、配对或真实传输。

## Wokwi、App 和后台接同一个隔离库

Wokwi 已启动后，在项目根目录运行：

```sh
ECHO_VERIFY=1 ECHO_SUMMARY=1 ECHO_HOLD=1 ECHO_SIM_PORT=18774 ECHO_ADMIN_TOKEN="$(openssl rand -hex 24)" ./simulator/micropython/start.command
```

按 Wokwi 蓝键开始和停止，测试脚本用内置合成语音验收回放、Mac 本机转写、千问整理和创建待办。模拟器用 `--dart-define=ECHO_URL=http://127.0.0.1:18774` 指向同一隔离后端；在手机完成该待办后，脚本校验同一编号的完成状态并截图。后台图片由脚本在临时独立口令下采集；真实用户的常用 8765 端口和数据库不变。自动验收默认用无界面 Chrome，避免抢走 VS Code 焦点；手动看浏览器可加 `ECHO_SHOW=1`，真麦克风模式始终使用可见浏览器。若 Wokwi 暂停，应返回可见仿真标签继续；桥若提示 MicroPython REPL 未就绪，应先重启仿真，再启动桥。没有实际收到 Wokwi 的开始、停止事件，不能把 `--demo` 的脚本回放算成硬件闭环通过。

关闭自动整理不影响录音。复网时，可为离线录音选择一次「生成摘要」。无设备时也可复测浏览器断网录音：`ECHO_OFFLINE=1 ./simulator/run.command --demo`。脚本在浏览器开始录音后切断网络，验证本地保存、离线回放，恢复连接后用 Whisper 实际转写并保存。此测试不调用千问或硅基流动，也不等同 Wokwi 电路测试。

### 真麦克风自动同步
- 演示使用可信本机网络。在仿真前台启动后，运行 `ECHO_MIC=1 ECHO_MIC_AUTO=1 ./simulator/micropython/start.command`。第二项明确允许使用测试句子的转写做自动整理；不加时仍同步音频，但默认不向千问提交。音频只保存于这台 Mac 的独立演示库。
- 前端的连接状态来自串口心跳，并区分等待授权和浏览器已经录到。结束后原音先存浏览器，再按录音 ID 同步到本机服务；含原音、转写和摘要。相同地址另开浏览器也能回放；失败不会删除本机副本。关闭仿真窗口/串口停止后应显示未连接。
- 录音同步和状态接口仅供当前回环地址的单用户服务；未实现跨设备登录和鉴权，不暴露到局域网／公网。若要恢复旧版，回滚应用代码即可，`recordings` 表可以保留，不需要删除记录。

### 仿真镜像开机自启方案
官方 VS Code MicroPython 模式下，原始固件在重开后只进 REPL，本地 main.py 不会自动写入。可在独立的 Wokwi 测试目录使用自启镜像：将 ESP32_GENERIC 1.23 的官方固件和项目 main.py 打包到同一个 4 MiB 镜像，让 MicroPython 从 LittleFS 读到 main.py。生成时检查分区并回读校验；原固件和真实硬件不改。
采用单独 Python 环境安装 `littlefs-python==0.16.0`，运行 `python simulator/micropython/build_autoboot.py <官方固件路径> simulator/micropython/main.py <独立目录>/echo-autoboot.bin`。让独立目录里的 wokwi.toml 使用 echo-autoboot.bin，完全关闭并重开仿真标签；仅按重置可能沿用原镜像。桥接加 `ECHO_FLASH_BOOT=1` 只等待开机 READY 或 PING，不进入 REPL、不打断按键程序。
参考：[Wokwi 的 VS Code MicroPython 启动方式](https://docs.wokwi.com/vscode/vscode-micropython)。

### Mac 原生录音（浏览器不收音）
1. 在仓库根目录运行 `./simulator/native-mac/build.command` 构建并签名原生助手。用 `./simulator/native-mac/prepare-wokwi.command` 在固定工程 `simulator/native-mac/wokwi/` 构建镜像；若缺官方 ESP32_GENERIC 固件，可把本地官方固件绝对路径作为唯一参数。镜像只用于长按／松手事件，不包含板载音频。
2. VS Code 始终打开 `simulator/native-mac/wokwi/`，运行 **Wokwi: Start Simulator**。固件改动后在同一路径重建，停掉该仿真标签并从同一项目重开，使 VS Code 重新读取镜像；不要同时启动两个占用 4403 的仿真项目。从仓库根目录运行 `./simulator/native-mac/start.command`。只占本机 4403（Wokwi）及 18783（查看页），不替换板载 4404 / 18785 或其他服务，不复用其数据库。
3. 打开 **Echo Desk · Mac 录音助手**，本人点击「启用麦克风」并允许系统请求。程序启动或连接设备都不会收音；保持助手和 Wokwi 页面开启，在蓝键长按期间说话，松手即停止。http://127.0.0.1:18783 是本机接收上传和供用户查看的同一个服务。浏览器不用打开也能录音、上传与处理；打开后可查看连接状态和同一张语音便签、回放原音，查看转写与整理结果。
4. 默认只在 Mac 保存并转写，不发送文字给模型。明确要自动整理时，在第 2 步改用 `ECHO_MIC_AUTO=1 ./simulator/native-mac/start.command`；只有转写文字会发给千问，原音不出 Mac。单段最多 2 分钟，到上限后自动结束并保存；退出桥接关闭收音。
5. `ECHO_NATIVE_MAC=1 ECHO_SUMMARY=1 ECHO_SIM_PORT=18784 ./simulator/run.command --demo` 的合成样本回归覆盖原音回读、本机转写、千问整理和单次配额，不申请麦克风，不代表真人语音验收。

Mac 真麦克风需本人明确授权；板载合成音源模式不使用麦克风。

### 板端模拟音频（不调用 Mac 或浏览器的麦克风）
这个模式把合成 WAV 放入 Wokwi 的 ESP32 LittleFS，作为板端虚拟麦克风的固定输入。蓝键 START/STOP 触发状态，固件只采集开始到结束时间窗内的 8 kHz PCM，STOP 后由板端固件封装 WAV、经 RFC2217 分片上传。Mac 仅负责转发，后端保存、自动转写和整理，网页跟踪状态、展示文字和回放。这不是物理 I²S、不是实时环境收音，也不测麦克风音质。
在原自启镜像构建命令加 `--audio <合成语音 WAV 路径>`，打开独立仿真工程。之后运行 `ECHO_FLASH_BOOT=1 ECHO_BOARD_AUDIO=1 ECHO_WOKWI_PORT=4404 ECHO_SIM_PORT=18785 ./simulator/micropython/start.command`。该测试模式把转写文字交给千问；仅用于合成的非私人样本。

### 设备入口、连接状态和额度
网页点顶部「设备」，Flutter 点「录音 → 连接设备」。Wokwi 通过串口连本机桥，不是蓝牙扫描。启动仿真后保持标签可见；隐藏标签时仿真可能暂停。网页区分未连接、心跳暂失以及仍在后端处理的转写/摘要；客户端读取同一服务。真实 iPhone 不能把 Mac 的 127.0.0.1 当自己的，演示只验同机模拟器，不暴露本机无外部鉴权的服务。
单设备无需 MQTT：串口传设备事件与音频，服务通过 HTTP 保存，并向网页推送状态。多设备命令与断线状态再考虑 MQTT，音频仍优先 HTTP。

### 设备连接与状态通道（本机验收）

`ECHO_BOARD_AUDIO=1 ECHO_FLASH_BOOT=1 ECHO_DEVICE_MQTT=1` 的板端模式中，Wokwi 仍通过 RFC2217 串口连接 Mac。Mac 桥接发布心跳与录音阶段到仅监听回环地址的 MQTT broker，服务端订阅后再经同一状态 API/SSE 给网页与 App。双方 MQTT 身份和口令仅保存在进程中，不留存在线状态、不开放外网端口。录音 WAV 由板端提供，文件走本地 HTTP 上传与回放，MQTT 不传音频。默认不启用 MQTT 时，仍可直接联调串口与服务端。

这不是模拟 ESP32 经过 Wi-Fi 直接连接 Mac，也不是 BLE 配对；真机的网络、设备鉴权和重连需另验。按住设备按钮录音，松手后结束、上传并自动整理（25 秒自动停止）。上文提到的两次点击是旧固件或其他演示模式，不是当前板端验收交互。看见电路但没有新心跳时，打开 VS Code 的 Wokwi 电路并点绿色运行。模拟麦使用内置测试音轨，浏览器和 Mac 不收音。

松手时使用同一录音 ID 先保存一张语音便签，随后以同 ID 接收音频并更新转写和整理状态。`/api/voice-notes` 返回阶段、是否已有原音、摘要和待办；网页和 App 以录音 ID 更新，而不是每个阶段新增一条。独立待办仍可在任务列表管理。上传未完成不显示播放按钮。
