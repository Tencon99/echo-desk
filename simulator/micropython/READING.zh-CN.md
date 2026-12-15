# 回响设备链路源码导读

## 从按键到一段 WAV

- [main.py:15](main.py#L15) 的 `SimulatedMic` 从板载 LittleFS 读取预先准备好的 `mic.wav`。它不是物理麦克风，也不读取 Mac 麦克风。
- [main.py:42](main.py#L42) 按长按持续的时间决定应采多少 PCM。8 kHz、16 位单声道对应每毫秒 16 字节。没有更多样本时补静音。
- [main.py:57](main.py#L57) 在松手后给样本加 WAV 文件头，通过模拟串口按片发出。长按开始事件和松手停止事件在 [main.py:101](main.py#L101) 附近；运行期间还发送 `PING` 表示设备存活。
- [build_autoboot.py](build_autoboot.py) 把 MicroPython 固件、`main.py` 和可选的 `mic.wav` 放进 Wokwi 使用的合成镜像。开机时 MicroPython 执行 Python 脚本，不是把 Python 直接编成 ESP32 机器码。源文件使用 UTF-8，桥接的 REPL 命令仍保持 ASCII，在板端解码还原脚本。

## 从串口到网页／App

[load.py](load.py) 用 RFC2217 连模拟串口。RFC2217 在本机 TCP 连接上携带串口数据和控制信号，不是 Wokwi ESP32 在使用 Wi‑Fi。

- [board-audio.mjs](../board-audio.mjs)：一次录音使用一个 ID。Mac 桥接重组 WAV，经 HTTP 保存，然后调用转写和整理接口；不是桥接录音。
- [device-mqtt.mjs](../device-mqtt.mjs)：Mac 本机 MQTT 通知设备和处理状态，既不传音频，也不供网页或 App 直接连接。
- [recordings.py](../../recordings.py) 的设备事件接口先返回最近状态，再通过同一个 SSE 响应推送新状态。[Meeting.jsx](../../Meeting.jsx) 用 `EventSource` 接收；[device_api.dart](../../mobile/lib/device_api.dart) 用流式 HTTP 读取同一接口。SSE 单向，客户端要提交数据仍另发 HTTP 请求；推送不可用时再轮询。

这条仿真链路不验证真机配网、物理麦克风或蓝牙。原生 Mac 收音是另一条输入路径，入口可看 [native-mac](../native-mac)。
