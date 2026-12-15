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

## 两种启动模式

不加试点参数时进入单用户模式，支持手机录音、离线录音队列及本机问答。使用 `--dart-define=ECHO_PILOT_MOBILE=true --dart-define=ECHO_URL=https://<试点地址>` 时进入邀请试用版，覆盖账户登录、设备录音详情与回放、手记、额度推送。试用版 App 也支持手机本机录音与按账号保存队列；允许联网处理的录音会在 App 回到前台时续传。试用版的历史问答仍使用 Web，原来的单用户 App 不共享试用库。

下文较早的单用户录音与问答集成测试仍针对单用户模式。试用版板端录音走[本机仿真中继](../simulator/APP_RELAY.md)，需进入用同一个试用地址构建的 App。没有物理手机 BLE 配对，真机网络及 Android 运行需单独验收。

## 音频集成测试

使用合成样本和独立数据库。测试会真实调用千问，仅在明确需要时运行。将 Mac 合成的内容为「周五下午三点开会，确认产品方案，请记得带上电脑」的 WAV 存为 sample.wav，在只含该文件的目录运行 `python3 -m http.server 8769 --bind 127.0.0.1`。启动 8766 测试服务后，在 mobile 目录运行以下命令。测试用替代文件选择器提供音频，后续使用实际播放、转写、整理与保存逻辑。

```sh
flutter test -d <模拟器编号> --dart-define=ECHO_URL=http://127.0.0.1:8766 integration_test/audio_test.dart
```

跨端待办联调见[硬件说明](../docs/HARDWARE.md)。请使用 Flutter 3.50.0，避免多个 SDK 同时生成依赖配置。

### 断网录音与恢复

1. App 开始录音后，断开它到 Echo Desk 后端的网络，继续说话并停止。录音始终进入手机沙盒；在「录音」页离线回放。
2. 通过保存提示的「联网后整理」或录音菜单的同名项目，确认当前录音加入队列。默认是「仅保存在本机」。音频发送到 Echo Desk 后端供本机转写，只有文字交给千问，不能将开发后端暴露公网。
3. 恢复连接并回到 App 后，队列自动重试。网页在同一后端可看到摘要和工具创建的待办。重试保留相同请求编号和已经转写的内容，不会自己重新开始录音。「取消自动摘要」仅阻止尚未提交的重试。
4. 清理应用数据会删除本机录音及队列；系统杀进程或电话中断下保留完整音频、锁屏持续录制、真机蜂窝切换需另行验收。本轮未承诺后台立即上传。

`flutter test test/offline_queue_test.dart` 覆盖默认关闭、失败重试、重开保留同一请求编号及取消后重新加入。真实飞行模式及锁屏录音需要真机复核。

### 问答与录音验收

在独立空库的 8766 服务上运行，使用两次真实千问调用。iOS 模拟器执行 `flutter test -d <模拟器编号> --dart-define=ECHO_URL=http://127.0.0.1:8766 integration_test/knowledge_test.dart`。测试需要本机 18791 的样本服务，GET /sample 返回 16 kHz 单声道有符号小端 PCM16 合成语音，GET /answer、/source、/preview、/saved、/live、/pause 分别触发模拟器截图。不要使用个人数据。
在 mobile 目录运行 `python3 tool/knowledge_fixture.py <模拟器编号> <截图目录>` 启动样本服务，验收完成后用 Ctrl+C 关闭。

### Wokwi 设备连接查看

在「录音」选择「连接设备」。页面通过编译时 `ECHO_URL` 连接当前 Echo Desk 服务，自动刷新连接、录音、同步和整理状态。iPhone 模拟器可用 Mac 的回环地址；实体手机需要可访问的服务地址及安全部署，不能使用手机自己的 127.0.0.1。此处是 Mac 串口仿真桥接查看，不发起蓝牙配对，也不请求手机麦克风。

设备页通过 SSE 接收 Echo Desk 的连接和录音进度，旧服务或事件连接失败时回退到轮询。服务端录音列表自动更新，可在卡片展开查看转写、摘要和待办。播放按需读取服务端音频，不申请麦克风权限；临时播放文件会清理。邀请试用版仅列出已归到该设备的录音；旧版单用户入口可能显示服务收到的其他来源录音。

真仿真联调：在隔离的板端音源服务启动后，给 iPhone 模拟器的测试传入对应 `--dart-define=ECHO_URL=http://127.0.0.1:18785`，运行 `integration_test/device_live_test.dart`。看到 `/tmp/echo-ios-live-ready` 后，按住仿真设备的录音按钮约 8 秒再松手。只使用板载样本，禁止替换为个人录音。测试读取新录音及播放器状态，不向服务写入数据。

松手进入上传时，设备页立即显示一张「语音便签」，同一便签更新转写、整理、同步状态。音频可用时才能播放，详情分开显示摘要、待办和原文。新服务通过 /api/voice-notes 提供进行中或已保存的便签；旧版本返回 404 时仍可查看过去的录音。

### 邀请制 App 与模拟录音

试点版和默认本地版使用不同入口。运行试点版需传入 `--dart-define=ECHO_PILOT_MOBILE=true` 与 `--dart-define=ECHO_URL=https://<试点域名>`。

- App 使用网页同账号的登录密钥。原生录音不经过浏览器；WAV 和队列按账号隔离。开启「联网后自动整理」后，网络恢复并回到 App 会重试。关闭开关只保存本机，也可为单条录音重新启用。不保证系统杀进程后持续录制或立即后台上传。
- 额度用完仍能保存、播放及同步原音；已同意自动整理的录音在额度恢复后继续。重试复用原录音编号及已有转写。
- 「本机模拟设备」只连接 [Wokwi 本机模拟桥](../simulator/APP_RELAY.md)，不是 BLE 或局域网设备。App 持久化 WAV 和队列后确认接收，再独立向账号后端同步。配对密钥仅保存在当前 App 进程，不会发送到试点后端。
- 最近已播放的设备 WAV 可以从当前账号的 App 缓存回放。首次登录和其他设备的新数据仍需联网。
- `flutter test test/pilot_capture_test.dart test/pilot_device_relay_test.dart test/quota_updates_test.dart` 无需付费服务。新增的 `test/pilot_relay_loopback_test.dart` 只用于隔离的实际后端（替换 ASR 和模型实现），不可指向线上。
