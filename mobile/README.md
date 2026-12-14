# 回响笔记移动端

在 Mac 上从仓库根目录运行 `./start.command`，然后进入 mobile 目录。这里使用 Flutter 3.50.0、Xcode 27.2、CocoaPods 和 iPhone 17 模拟器。iOS 模拟器与网页共用 Mac 的本地服务，不需要开发者签名。Android 工程预留了 10.0.2.2 地址，尚未实测。

```sh
flutter pub get
flutter devices
flutter run -d <模拟器编号>
```

- 速记页输入文字，选择类型后保存。记录页下拉刷新，向左滑动待办以完成或恢复。
- 本机录音存入应用 Documents，离线可录制、暂停、继续、结束和播放。请先结束再退出，强制退出时尚未结束的 WAV 可能不完整。卸载会清空沙盒。
- 在 Mac 运行 `./import-wav.command 样本.wav`，把同一份仿真录音送入已启动的 iOS 模拟器。录音页下拉刷新后可回放或选择「转成文字」。此入口只验证音频文件交接，不监听 ESP32 串口。
- 测试前在根目录用 `ECHO_DATA=.data-mobile-test .venv/bin/uvicorn app:app --port 8766` 启动独立服务。模拟器授权麦克风后，在 mobile 目录运行 `flutter test -d <模拟器编号> --dart-define=ECHO_URL=http://127.0.0.1:8766 integration_test/flow_test.dart`。仅使用测试设备与模拟音频。

## 音频集成测试

使用合成样本和独立数据库。测试会真实调用千问，仅在明确需要时运行。将 Mac 合成的内容为「周五下午三点开会，确认产品方案，请记得带上电脑」的 WAV 存为 sample.wav，在只含该文件的目录运行 `python3 -m http.server 8769 --bind 127.0.0.1`。启动 8766 测试服务后，在 mobile 目录运行以下命令。测试用替代文件选择器提供音频，后续使用实际播放、转写、整理与保存逻辑。

```sh
flutter test -d <模拟器编号> --dart-define=ECHO_URL=http://127.0.0.1:8766 integration_test/audio_test.dart
```

跨端待办联调见[硬件说明](../docs/HARDWARE.md)。请使用 Flutter 3.50.0，避免多个 SDK 同时生成依赖配置。
