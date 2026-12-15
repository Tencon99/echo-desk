# 板端离线录音 → App：本机仿真模式

这条路径使用 ESP32 仿真板的 LittleFS 及板载合成 PCM，不读取电脑麦克风。按住录音，松手后先将 WAV 按 UUID 原子存到板端。串口可用时自动重传，收到本机中继的确认才删除板上的副本。桥接将 WAV 持久保存在私有目录，App 暂时不开也可记录。App 只在自己成功缓存后才向桥接确认；同一 UUID 重试不会生成第二条桥接录音。

1. 用官方 ESP32_GENERIC MicroPython v1.23 固件及合成测试 WAV（单声道 16-bit PCM、8 kHz），运行 `simulator/micropython/build_autoboot.py` 生成新的板载固件；命令与接线见 `docs/HARDWARE.md` 的「板端模拟音频」。在独立的 Wokwi 电路配置本机 RFC2217 端口（如 4404）。不能用旧的、不发送 UUID 的固件。
2. Mac 上在已有 pyserial 环境与已安装 simulator Node 依赖的前提下，从仓库根目录启动：

   ```zsh
   export ECHO_BOARD_RELAY_TOKEN="$(openssl rand -hex 24)"
   ECHO_BOARD_APP_RELAY=1 ECHO_BOARD_AUDIO=1 ECHO_FLASH_BOOT=1 \
     ECHO_WOKWI_PORT=4404 ECHO_BOARD_RELAY_PORT=18792 \
     ./simulator/micropython/start.command
   ```

   同一轮测试在 iOS 模拟器 Pairing UI 输入 `http://127.0.0.1:18792` 以及上面生成的值。不把值提交仓库；重启桥接可继续沿用测试值。默认数据是 `~/.echo-board-relay`，也可指定一个绝对路径（仅允许本用户私有目录）。中继只绑定 127.0.0.1，不可用这个地址连接物理 iPhone。它不直传云端；云端同步取决于 App 的账号、网络和处理授权。结束测试按 Ctrl+C。
3. API：请求统一加 `Authorization: Bearer <测试配对 token>`。GET `/device/v1/recordings` 返回 `[{id,captured,bytes}]`，GET `/device/v1/recordings/{id}` 返回 WAV，App 缓存成功后 POST `/device/v1/recordings/{id}/ack`。ACK 幂等，之后中继不再提供 WAV；桥内保留摘要以防遗漏的板端确认导致重复传输。

模拟器内 Flash 的写入跨断链及固件逻辑重建有隔离测试；VS Code 关闭并重新打开仿真是否会保存整个虚拟 Flash 镜像仍须实测。新录音最多两分钟；仿真闪存余量不足时会拒绝新录制或在空间用完前保存，不会覆盖已有待传的 WAV。这不是 BLE 配对，也不是物理硬件持久性或锁屏记录的验收。
