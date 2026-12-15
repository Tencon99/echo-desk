import 'dart:async';
import 'dart:io';

import 'package:audioplayers/audioplayers.dart';
import 'device_api.dart';

import 'package:flutter/material.dart';

class DeviceStatusPage extends StatefulWidget {
  const DeviceStatusPage({super.key, required this.fetchStatus, this.device});
  final Future<Map> Function() fetchStatus;
  final DeviceApi? device;

  @override
  State<DeviceStatusPage> createState() => _DeviceStatusPageState();
}

class _DeviceStatusPageState extends State<DeviceStatusPage>
    with WidgetsBindingObserver {
  Timer? _timer;
  StreamSubscription<Map>? _events;
  Map? _status;
  bool _refreshing = false, _failed = false, _sse = false;
  bool _active = true,
      _loadingList = true,
      _listError = false,
      _listBusy = false,
      _listAgain = false;
  int _watchId = 0;
  List<Map> _recordings = [];
  final Map<String, Map> _expected = {};
  static const _progressStages = {
    'saving',
    'transcribing',
    'summarizing',
    'saved',
    'error',
    'quota_exhausted',
  };
  static const _priority = {
    'saving': 1,
    'transcribing': 2,
    'summarizing': 3,
    'saved': 4,
    'error': 4,
    'quota_exhausted': 4,
  };

  List<Map> _voiceCards() {
    final resolved = <String, Map>{
      for (final item in _recordings)
        if (item['id'] is String) item['id'] as String: item,
    };
    for (final entry in _expected.entries) {
      final recent = resolved[entry.key];
      if (recent == null) {
        resolved[entry.key] = entry.value;
      } else if ((_priority[entry.value['stage']] ?? 0) >
          (_priority[recent['stage']] ?? 0)) {
        resolved[entry.key] = {...recent, 'stage': entry.value['stage']};
      }
    }
    return resolved.values.toList()..sort(
      (a, b) =>
          (DateTime.tryParse(b['captured']?.toString() ?? '') ??
                  DateTime.fromMillisecondsSinceEpoch(0))
              .compareTo(
                DateTime.tryParse(a['captured']?.toString() ?? '') ??
                    DateTime.fromMillisecondsSinceEpoch(0),
              ),
    );
  }

  AudioPlayer? _player;
  StreamSubscription<void>? _playbackDone;
  String? _playing, _downloading;
  File? _cached;
  String? _audioError;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _watch();
  }

  // 入口先读快照和便签，再订阅推送；watchId 用来忽略上一轮的迟到回调。
  void _watch() {
    _stopWatch();
    _active = true;
    final current = _watchId;
    unawaited(_refresh());
    unawaited(_reload());
    final device = widget.device;
    if (device == null) {
      _startPoll(current);
      return;
    }
    _events = device.events().listen(
      (event) {
        if (!mounted || current != _watchId) return;
        final changed =
            _status?['revision'] != event['revision'] ||
            _status?['state'] != event['state'] ||
            _status?['connection'] != event['connection'];
        _accept(event, sse: true);
        if (changed) unawaited(_reload());
      },
      onError: (Object _) => _startPoll(current),
      onDone: () => _startPoll(current),
      cancelOnError: true,
    );
  }

  // SSE 不可用才轮询，状态和便签列表用不同刷新频率。
  void _startPoll(int current) {
    if (!mounted || current != _watchId || _timer != null) return;
    setState(() => _sse = false);
    unawaited(_refresh());
    var polls = 0;
    _timer = Timer.periodic(const Duration(seconds: 2), (_) {
      unawaited(_refresh());
      if (++polls % 3 == 0) unawaited(_reload());
    });
  }

  // 页面暂停或销毁时取消轮询与订阅，避免后台继续请求。
  void _stopWatch() {
    _active = false;
    _watchId++;
    _timer?.cancel();
    _timer = null;
    unawaited(_events?.cancel());
    _events = null;
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      _watch();
    } else {
      _stopWatch();
    }
  }

  // 接收单次快照并更新 UI；sse 标记输入来源，不是设备状态。
  void _accept(Map next, {bool sse = false}) {
    final old = _status?['revision'], fresh = next['revision'];
    if (old is num && fresh is num && fresh < old && _sse) return;
    setState(() {
      _status = next;
      final id = next['recording_id'];
      final phase = next['phase'] ?? next['state'];
      if (id is String && _progressStages.contains(phase)) {
        _expected[id] = {
          'id': id,
          'stage': phase,
          'audio_available': false,
          'captured':
              next['captured'] ??
              _expected[id]?['captured'] ??
              DateTime.now().toIso8601String(),
        };
        if (_expected.length > 50) _expected.remove(_expected.keys.first);
      }
      _failed = false;
      if (sse) _sse = true;
    });
  }

  Future<void> _refresh() async {
    if (_refreshing) return;
    final current = _watchId;
    setState(() => _refreshing = true);
    try {
      final next = await widget.fetchStatus();
      if (mounted && current == _watchId && !_sse) {
        final changed =
            _status?['revision'] != next['revision'] ||
            _status?['state'] != next['state'];
        _accept(next);
        if (changed) unawaited(_reload());
      }
    } catch (_) {
      if (mounted && current == _watchId && !_sse) {
        setState(() {
          _status = null;
          _failed = true;
        });
      }
    } finally {
      if (mounted) setState(() => _refreshing = false);
      if (mounted && _active && current != _watchId) unawaited(_refresh());
    }
  }

  Future<void> _reload() async {
    final device = widget.device;
    if (device == null || !_active) return;
    if (_listBusy) {
      _listAgain = true;
      return;
    }
    _listBusy = true;
    final current = _watchId;
    try {
      final rows = await device.list();
      if (mounted && current == _watchId) {
        setState(() {
          _recordings = rows;
          for (final row in rows) {
            final id = row['id'];
            if ((_priority[row['stage']] ?? 0) >=
                (_priority[_expected[id]?['stage']] ?? 1)) {
              _expected.remove(id);
            }
          }
          _listError = false;
          _loadingList = false;
        });
      }
    } catch (_) {
      if (mounted && current == _watchId) {
        setState(() {
          _listError = true;
          _loadingList = false;
        });
      }
    } finally {
      _listBusy = false;
      if (_listAgain) {
        _listAgain = false;
        if (mounted && _active) unawaited(_reload());
      }
    }
  }

  Future<void> _removeAudio(File? file) async {
    if (file == null) return;
    try {
      await file.parent.delete(recursive: true);
    } catch (_) {}
  }

  Future<void> _play(String id, String mime) async {
    if (_downloading != null || widget.device == null) return;
    // This screen has play/stop only; do not schedule a position tick every frame.
    final player = _player ??= (AudioPlayer()..positionUpdater = null);
    _playbackDone ??= player.onPlayerComplete.listen((_) {
      if (!mounted) return;
      final played = _cached;
      _cached = null;
      setState(() => _playing = null);
      unawaited(_removeAudio(played));
    });
    setState(() {
      _downloading = id;
      _audioError = null;
    });
    File? pending;
    try {
      await player.stop();
      final previous = _cached;
      _cached = null;
      await _removeAudio(previous);
      if (!mounted) return;
      final isStopping = _playing == id;
      setState(() => _playing = null);
      if (isStopping) return;
      pending = await widget.device!.audio(id, mime);
      if (!mounted) return;
      await player.play(DeviceFileSource(pending.path, mimeType: mime));
      if (!mounted) return;
      _cached = pending;
      pending = null;
      setState(() => _playing = id);
    } catch (_) {
      if (mounted) setState(() => _audioError = '无法播放这段录音，请重试');
    } finally {
      await _removeAudio(pending);
      if (mounted) setState(() => _downloading = null);
    }
  }

  @override
  void dispose() {
    _stopWatch();
    WidgetsBinding.instance.removeObserver(this);
    unawaited(_playbackDone?.cancel());
    unawaited(_player?.dispose());
    unawaited(_removeAudio(_cached));
    super.dispose();
  }

  Widget _clip(Map row) {
    final id = row['id'];
    final mime = row['mime'];
    final stage = row['stage'];
    final hasAudio = row['audio_available'] != false && mime is String;
    final progress = const {
      'saving',
      'transcribing',
      'summarizing',
    }.contains(stage);
    final status = switch (stage) {
      'saving' => "正在上传",
      'transcribing' => "正在转写",
      'summarizing' => "正在整理",
      'saved' => "已同步",
      'error' => "处理未完成",
      'quota_exhausted' => "已保存原音，今日额度不足",
      _ => hasAudio ? "已保存原音" : "等待同步",
    };
    final transcript = row['transcript'];
    final summary = row['summary'];
    final todos = row['todos'];
    final captured = DateTime.tryParse(
      row['captured']?.toString() ?? '',
    )?.toLocal();
    String pad(int value) => value.toString().padLeft(2, '0');
    final date = captured == null
        ? '语音便签'
        : '${captured.month}月${captured.day}日 ${pad(captured.hour)}:${pad(captured.minute)}:${pad(captured.second)}';
    return Card(
      key: ValueKey(id),
      child: ExpansionTile(
        leading: hasAudio
            ? IconButton(
                tooltip: _playing == id ? '停止回放' : '播放语音便签',
                onPressed: id is String && _downloading == null
                    ? () => _play(id, mime)
                    : null,
                icon: _downloading == id
                    ? const SizedBox.square(
                        dimension: 20,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      )
                    : Icon(
                        _playing == id ? Icons.stop_circle : Icons.play_circle,
                      ),
              )
            : progress
            ? const SizedBox(
                width: 48,
                height: 40,
                child: Center(
                  child: SizedBox.square(
                    dimension: 18,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  ),
                ),
              )
            : const SizedBox(width: 48, child: Icon(Icons.graphic_eq)),
        title: Text("语音便签"),
        subtitle: Text('$status · $date'),
        childrenPadding: const EdgeInsets.fromLTRB(16, 0, 16, 16),
        expandedCrossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (summary is String && summary.trim().isNotEmpty)
            _section(Icons.notes, "摘要", [SelectableText(summary)]),
          if (todos is List && todos.whereType<String>().isNotEmpty)
            _section(Icons.check_circle_outline, "待办", [
              for (final item in todos.whereType<String>())
                Padding(
                  padding: const EdgeInsets.only(bottom: 4),
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      const Padding(
                        padding: EdgeInsets.only(top: 2, right: 6),
                        child: Icon(Icons.check_box_outline_blank, size: 15),
                      ),
                      Expanded(child: Text(item)),
                    ],
                  ),
                ),
            ]),
          if (transcript is String && transcript.trim().isNotEmpty)
            _section(Icons.article_outlined, "转写", [
              SelectableText(transcript),
            ]),
          if (summary == null && transcript == null)
            Text(progress ? "内容准备好后会在这里自动显示。" : "暂无文字结果。"),
        ],
      ),
    );
  }

  Widget _section(IconData icon, String title, List<Widget> body) {
    final theme = Theme.of(context);
    return Container(
      margin: const EdgeInsets.only(top: 8),
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(10),
        color: theme.colorScheme.surfaceContainerHigh,
      ),
      padding: const EdgeInsets.all(12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(icon, size: 16, color: theme.colorScheme.primary),
              const SizedBox(width: 7),
              Text(title, style: theme.textTheme.titleSmall),
            ],
          ),
          const SizedBox(height: 5),
          ...body,
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final clips = _voiceCards();
    final enabled = _status?['enabled'] == true;
    final state = _status?['state'];
    final connection = _status?['connection'];
    final phase = _status?['phase'] ?? state;
    final stale = enabled && (connection == 'stale' || state == 'stale');
    final connected =
        enabled &&
        !stale &&
        (connection == 'connected' ||
            (connection == null && state != null && state != 'disconnected'));
    final title = _failed
        ? '无法连接服务'
        : _status == null
        ? '正在查询连接'
        : !enabled
        ? '未启用设备连接'
        : stale
        ? '设备连接中断'
        : connected
        ? '设备已连接'
        : '等待设备连接';
    final phaseText = switch (phase) {
      'ready' || 'waiting' => '准备录音',
      'mic_required' when _status?['capture'] == 'mac' => '请在 Mac 录音助手启用麦克风',
      'mic_required' => '等待麦克风授权',
      'recording' => '录音中',
      'saving' || 'uploading' || 'syncing' => '正在上传',
      'transcribing' => '正在转写',
      'summarizing' => '正在整理',
      'saved' || 'completed' || 'done' => '已同步',
      'quota_exhausted' => '录音已保存，今日 AI 额度不足',
      'error' || 'failed' => '未能处理录音，请重试或查看已保存的录音',
      _ => null,
    };
    final source = switch (_status?['capture']) {
      'board' => 'Wokwi 仿真 · 板载演示音源',
      'mac' => 'Mac 录音 · 由 Mac 采集声音',
      _ => '录音会同步到这里。',
    };
    return Scaffold(
      appBar: AppBar(
        title: const Text('连接设备'),
        actions: [
          IconButton(
            tooltip: '刷新设备状态',
            onPressed: _refreshing
                ? null
                : () {
                    unawaited(_refresh());
                    unawaited(_reload());
                  },
            icon: const Icon(Icons.refresh),
          ),
        ],
      ),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          Card(
            child: ListTile(
              key: ValueKey(_sse ? 'device-status-live' : 'device-status'),
              leading: Icon(connected ? Icons.link : Icons.link_off),
              title: Text(title),
              subtitle: Text(
                [
                  if ((connected ||
                          const {
                            'saving',
                            'uploading',
                            'syncing',
                            'transcribing',
                            'summarizing',
                            'error',
                            'failed',
                            'quota_exhausted',
                            'saved',
                          }.contains(phase)) &&
                      phaseText != null)
                    phaseText,
                  source,
                ].join('\n'),
              ),
            ),
          ),
          if (_failed)
            const Padding(
              padding: EdgeInsets.all(12),
              child: Text('请确认 Echo Desk 服务已启动，然后刷新。'),
            ),
          if (widget.device != null) ...[
            const SizedBox(height: 20),
            Text('语音便签', style: Theme.of(context).textTheme.titleLarge),
            const SizedBox(height: 8),
            if (_audioError case final String message) Text(message),
            if (_listError) const Text('暂时无法更新录音列表，可稍后刷新'),
            if (_loadingList) const Text('正在读取录音…'),
            if (!_loadingList && !_listError && clips.isEmpty)
              const Text('尚无录音'),
            for (final row in clips.take(50)) _clip(row),
          ],
          const SizedBox(height: 20),
          Text('如何连接仿真设备', style: Theme.of(context).textTheme.titleLarge),
          const SizedBox(height: 12),
          const Text('1. 在 Mac 打开 Wokwi 仿真项目。'),
          const SizedBox(height: 8),
          const Text('2. 在 Mac 启动 Echo Desk 的设备演示。'),
          const SizedBox(height: 8),
          const Text('3. 按住设备按钮录音，松手后自动同步和整理。'),
          const SizedBox(height: 16),
          const Text('仿真使用演示音源，无需开启麦克风或蓝牙。'),
        ],
      ),
    );
  }
}
