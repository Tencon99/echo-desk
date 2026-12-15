# Mac 原生录音助手：本机耐久队列（可选）

这是把 **Mac 系统麦克风** 当成模拟输入的另一条通路，不是板端硬件收音，也不是 App 本地配对中继。默认不改现有启动配置。要在隔离验收中开启，可设置一个独立的、当前用户独占的绝对路径（父目录先创建），例如：

```zsh
export ECHO_NATIVE_SPOOL_DIR="$HOME/Library/Application Support/EchoDesk-Mac-Demo-Outbox"
./simulator/native-mac/start.command
```

使用相同目标服务、设备绑定和目录重启时，当前桥接可继续处理此前已完整收音并落盘的 WAV；不同绑定不会自动读到对方录音。只有在原音、转写、可用额度下的已授权整理均成功后才清理本机队列。额度为零时服务端确认原音与转写仍保存，显示次数不足而不丢录音。暂时网络错误每次运行至多重试三次；遇到持久失败在本机留档，不默默丢弃。桥接被强退在录制/刚松手但尚未完成文件落盘的时刻，不承诺恢复未完成的录音。

`node --test simulator/native-mac/bridge.test.mjs` 用合成 WAV 和隔离回环 HTTP 测试断线、重启、绑定隔离、原音保留、额度不足和 UUID 不变，不打开麦克风。
