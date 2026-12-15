import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';
import 'package:audioplayers/audioplayers.dart';
import 'package:flutter/material.dart';
import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:http/http.dart' as http;
import 'package:path_provider/path_provider.dart';
import 'package:uuid/uuid.dart';
import 'quota_updates.dart';
import 'quota_pilot_device.dart';

/// The pilot intentionally bypasses the legacy, shared on-device draft store.
class PilotQuotaScreen extends StatefulWidget {
  const PilotQuotaScreen({super.key, required this.host});
  final String host;
  @override
  State<PilotQuotaScreen> createState() => _PilotQuotaScreenState();
}

class _PilotQuotaScreenState extends State<PilotQuotaScreen>
    with WidgetsBindingObserver {
  final keyInput = TextEditingController();
  final noteInput = TextEditingController();
  String? pendingText, pendingId;
  bool savingNote = false;
  String noteError = '';
  String? cookie, name;
  int? remaining;
  int generation = 0;
  List<String> notes = [];
  bool busy = false;
  String error = '';
  QuotaUpdates? quota;
  PilotDeviceUpdates? device;
  Map<String, dynamic> deviceStatus = {};
  List<Map<String, dynamic>> voiceNotes = [];
  AudioPlayer? player;
  StreamSubscription<void>? playComplete;
  String? playing, loadingAudio, expandedDeviceRecording;
  Directory? audioDirectory;
  String voiceError = '';
  bool voiceLoaded = false;
  final deleting = <String>{};
  static const processingStages = {'saving', 'transcribing', 'summarizing'};
  int _voiceRequest = 0;
  String? accountId;
  String? voiceSignature;
  Map<String, String> get sessionHeaders => {
    'Cookie': ?cookie,
    'X-Echo-Account': ?accountId,
  };
  Uri endpoint(String path) => Uri.parse('${widget.host}/api/$path');

  Future<http.Response> request(
    String method,
    Uri uri, {
    Map<String, String> headers = const {},
    String? body,
  }) async {
    final client = http.Client();
    try {
      final req = http.Request(method, uri)
        ..followRedirects = false
        ..headers.addAll(headers);
      if (body != null) req.body = body;
      final stream = await client.send(req).timeout(const Duration(seconds: 8));
      return await http.Response.fromStream(
        stream,
      ).timeout(const Duration(seconds: 8));
    } finally {
      client.close();
    }
  }

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    quota?.stop();
    device?.stop();
    unawaited(playComplete?.cancel());
    unawaited(
      clearAudio().whenComplete(() async {
        await player?.dispose();
      }),
    );
    keyInput.dispose();
    noteInput.dispose();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      quota?.start();
      device?.start();
      if (cookie != null) unawaited(loadVoiceNotes());
    } else {
      quota?.stop();
      device?.stop();
    }
  }

  Future<void> login() async {
    if (busy || keyInput.text.trim().isEmpty) return;
    final uri = endpoint('pilot/login');
    final isLocal = ['localhost', '127.0.0.1', '::1'].contains(uri.host);
    if (uri.scheme != 'https' && !isLocal) {
      setState(() => error = '试点登录需要 HTTPS，请不要通过普通 HTTP 发送登录密钥。');
      return;
    }
    setState(() {
      busy = true;
      error = '';
    });
    final token = ++generation;
    try {
      final r = await request(
        'POST',
        uri,
        headers: {'Content-Type': 'application/json', 'Origin': uri.origin},
        body: jsonEncode({'recovery_key': keyInput.text.trim()}),
      ).timeout(const Duration(seconds: 8));
      if (!mounted || token != generation) return;
      final found = RegExp(
        r'(?:^|,\s*)(echo_pilot_session=[A-Za-z0-9_-]+)',
      ).firstMatch(r.headers['set-cookie'] ?? '')?.group(1);
      if (r.statusCode != 200 || found == null) {
        setState(() => error = '登录失败，请检查密钥和试点服务地址。');
        return;
      }
      final data = jsonDecode(r.body) as Map;
      keyInput.clear();
      cookie = found;
      accountId = (data['account'] ?? data)['id']?.toString();
      setState(
        () => name = (data['account'] ?? data)['display_name'] as String,
      );
      quota = QuotaUpdates(widget.host, (n) {
        if (mounted && token == generation) setState(() => remaining = n);
      }, headers: sessionHeaders)..start();
      device = PilotDeviceUpdates(Uri.parse(widget.host), sessionHeaders, (
        snapshot,
      ) {
        if (!mounted || token != generation) return;
        setState(() => deviceStatus = snapshot);
        final next =
            '${snapshot['recording_id']}/${snapshot['revision']}/${snapshot['state']}';
        if (next != voiceSignature) {
          voiceSignature = next;
          unawaited(loadVoiceNotes());
        }
      })..start();
      unawaited(loadVoiceNotes());
      unawaited(loadNotes());
    } catch (_) {
      if (mounted && token == generation) {
        setState(() => error = '暂时无法登录，请稍后重试。');
      }
    } finally {
      if (mounted && token == generation) setState(() => busy = false);
    }
  }

  Future<void> loadNotes() async {
    final session = cookie;
    final token = generation;
    if (session == null) return;
    try {
      final r = await request(
        'GET',
        endpoint('state'),
        headers: sessionHeaders,
      ).timeout(const Duration(seconds: 8));
      if (!mounted || token != generation) return;
      if (r.statusCode == 401) {
        logout();
      } else if (r.statusCode == 200) {
        final data = jsonDecode(r.body) as Map;
        setState(() {
          remaining ??= data['left'] as int?;
          notes = (data['entries'] as List)
              .whereType<Map>()
              .map((n) => (n['body'] ?? '').toString())
              .where((s) => s.isNotEmpty)
              .toList();
        });
      }
    } catch (_) {}
  }

  void logout() {
    final retired = cookie;
    final headers = sessionHeaders;
    generation++;
    quota?.stop();
    quota = null;
    device?.stop();
    device = null;
    unawaited(clearAudio());
    accountId = null;
    voiceSignature = null;
    noteInput.clear();
    pendingText = pendingId = null;
    cookie = null;
    setState(() {
      name = null;
      remaining = null;
      notes = [];
      voiceNotes = [];
      voiceLoaded = false;
      deleting.clear();
      deviceStatus = {};
      playing = loadingAudio = expandedDeviceRecording = null;
      voiceError = '';
      noteError = '';
      savingNote = false;
      error = '';
      busy = false;
    });
    if (retired != null) {
      unawaited(
        request(
              'POST',
              endpoint('pilot/logout'),
              headers: {...headers, 'Origin': endpoint('pilot/logout').origin},
            )
            .timeout(const Duration(seconds: 8))
            .then<void>((_) {}, onError: (Object _) {}),
      );
    }
  }

  /// 普通手写便签不触发智能整理；同一内容的网络重试复用请求编号。
  Future<void> saveTextNote() async {
    final body = noteInput.text.trim();
    if (cookie == null || savingNote || body.isEmpty) return;
    final token = generation;
    if (pendingText != body || pendingId == null) {
      pendingText = body;
      pendingId = const Uuid().v4();
    }
    setState(() {
      savingNote = true;
      noteError = '';
    });
    final uri = endpoint('run');
    try {
      final r = await request(
        'POST',
        uri,
        headers: {
          ...sessionHeaders,
          'Content-Type': 'application/json',
          'Origin': uri.origin,
        },
        body: jsonEncode({'id': pendingId, 'kind': 'note', 'text': body}),
      );
      if (!mounted || token != generation) return;
      if (r.statusCode == 401) {
        logout();
      } else if (r.statusCode == 200) {
        pendingText = pendingId = null;
        if (noteInput.text.trim() == body) noteInput.clear();
        await loadNotes();
      } else {
        setState(() => noteError = '没有保存成功，请重试。');
      }
    } catch (_) {
      if (mounted && token == generation) {
        setState(() => noteError = '暂时连不上服务，笔记仍在输入框中。');
      }
    } finally {
      if (mounted && token == generation) setState(() => savingNote = false);
    }
  }

  /// 不保留跨账号缓存；登录代数和请求序号共同拦住迟到的旧响应。
  Future<void> loadVoiceNotes() async {
    if (cookie == null) return;
    final token = generation;
    final requestId = ++_voiceRequest;
    try {
      final r = await request(
        'GET',
        endpoint('voice-notes'),
        headers: {...sessionHeaders, 'X-Echo-Upload': '1'},
      );
      if (!mounted || token != generation || requestId != _voiceRequest) return;
      if (r.statusCode == 401) {
        logout();
      } else if (r.statusCode == 200) {
        final body = jsonDecode(r.body) as List;
        setState(() {
          voiceNotes = body.whereType<Map<String, dynamic>>().toList();
          voiceLoaded = true;
          voiceError = '';
        });
      } else {
        setState(() => voiceError = '暂时无法读取语音便签，下拉重试。');
      }
    } catch (_) {
      if (mounted && token == generation && requestId == _voiceRequest) {
        setState(() => voiceError = '暂时无法读取语音便签，下拉重试。');
      }
    }
  }

  /// 原生播放器需要本地文件；只为当前播放创建私有临时目录。
  Future<void> clearAudio() async {
    final directory = audioDirectory;
    audioDirectory = null;
    try {
      await player?.release();
    } finally {
      if (directory != null) {
        try {
          await directory.delete(recursive: true);
        } on FileSystemException {
          // The operating system may already have purged its cache.
        }
      }
    }
  }

  Future<void> replay(String id) async {
    if (cookie == null || loadingAudio != null) return;
    if (playing == id) {
      await clearAudio();
      if (mounted) setState(() => playing = null);
      return;
    }
    if (!RegExp(r'^[0-9a-fA-F-]{36}$').hasMatch(id)) return;
    final token = generation;
    final credentials = sessionHeaders;
    final client = http.Client();
    setState(() {
      loadingAudio = id;
      playing = null;
      voiceError = '';
    });
    try {
      await clearAudio();
      if (!mounted || token != generation) return;
      final reply = await client
          .send(
            http.Request('GET', endpoint('recordings/$id/audio'))
              ..followRedirects = false
              ..headers.addAll({...credentials, 'X-Echo-Upload': '1'}),
          )
          .timeout(const Duration(seconds: 8));
      final mime = reply.headers['content-type']?.split(';').first ?? '';
      if (reply.statusCode != 200 || !mime.startsWith('audio/')) {
        throw const FormatException();
      }
      const limit = 25 * 1024 * 1024;
      if ((reply.contentLength ?? 0) > limit) throw const FormatException();
      final bytes = BytesBuilder(copy: false);
      await for (final chunk in reply.stream.timeout(
        const Duration(seconds: 8),
      )) {
        if (!mounted || token != generation) return;
        if (bytes.length + chunk.length > limit) throw const FormatException();
        bytes.add(chunk);
      }
      if (!mounted || token != generation) return;
      Source source;
      if (kIsWeb) {
        source = BytesSource(bytes.takeBytes(), mimeType: mime);
      } else {
        final cache = await getTemporaryDirectory();
        final dir = await cache.createTemp('echo-pilot-audio-');
        if (!mounted || token != generation) {
          await dir.delete(recursive: true);
          return;
        }
        audioDirectory = dir;
        final extension = switch (mime) {
          'audio/mpeg' => 'mp3',
          'audio/mp4' => 'm4a',
          'audio/webm' => 'webm',
          'audio/ogg' => 'ogg',
          'audio/aac' => 'aac',
          _ => 'wav',
        };
        final file = await File(
          '${dir.path}/recording.$extension',
        ).writeAsBytes(bytes.takeBytes());
        if (!mounted || token != generation) return;
        source = DeviceFileSource(file.path, mimeType: mime);
      }
      if (player == null) {
        player = AudioPlayer();
        playComplete = player!.onPlayerComplete.listen((_) {
          if (mounted) setState(() => playing = null);
          unawaited(clearAudio());
        });
      }
      await player!.play(source);
      if (!mounted || token != generation) {
        await clearAudio();
        return;
      }
      setState(() => playing = id);
    } catch (_) {
      if (mounted && token == generation) {
        await clearAudio();
        if (mounted && token == generation) {
          setState(() => voiceError = '录音暂时无法播放，请重试。');
        }
      }
    } finally {
      client.close();
      if (mounted && token == generation) setState(() => loadingAudio = null);
    }
  }

  /// 确认后删除服务端原音及此录音生成的便签，不触碰独立待办。
  Future<void> deleteDeviceRecording(String id) async {
    if (deleting.contains(id) || cookie == null) return;
    final token = generation;
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('删除设备录音？'),
        content: const Text('原始录音和对应语音便签会从所有设备移除，无法恢复。独立待办会保留。'),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context, false),
            child: const Text('取消'),
          ),
          TextButton(
            style: TextButton.styleFrom(
              foregroundColor: Theme.of(context).colorScheme.error,
            ),
            onPressed: () => Navigator.pop(context, true),
            child: const Text('确认删除'),
          ),
        ],
      ),
    );
    if (confirmed != true ||
        !mounted ||
        token != generation ||
        deleting.contains(id))
      return;
    setState(() => deleting.add(id));
    try {
      if (playing == id) {
        await clearAudio();
        if (!mounted || token != generation) return;
        setState(() => playing = null);
      }
      final uri = endpoint(
        'recordings/${Uri.encodeComponent(id)}',
      ).replace(queryParameters: const {'source': 'device'});
      final response = await request(
        'DELETE',
        uri,
        headers: {
          ...sessionHeaders,
          'Origin': uri.origin,
          'X-Echo-Upload': '1',
        },
      );
      if (!mounted || token != generation) return;
      if (response.statusCode == 401) {
        logout();
        return;
      }
      if (response.statusCode == 204) {
        // 使删除前的旧列表响应失效，不让它重新显示已删除的记录。
        _voiceRequest++;
        setState(() {
          voiceNotes.removeWhere((note) => note['id'] == id);
          if (expandedDeviceRecording == id) expandedDeviceRecording = null;
        });
        await Future.wait([loadNotes(), loadVoiceNotes()]);
      } else {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(
              response.statusCode == 409 ? '录音仍在处理中，完成后才能删除。' : '删除未成功，请重试。',
            ),
          ),
        );
      }
    } catch (_) {
      if (mounted && token == generation) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(const SnackBar(content: Text('删除未成功，请重试。')));
      }
    } finally {
      if (mounted && token == generation) setState(() => deleting.remove(id));
    }
  }

  bool isDeviceRecording(Map<String, dynamic> note) =>
      note['from_device'] == true && note['audio_available'] == true;

  Widget deviceSection() {
    final recordings = voiceNotes.where(isDeviceRecording).toList();
    final connection = deviceStatus['connection'];
    final online = connection == 'connected';
    final status = connection == null ? '正在连接服务' : (online ? '在线' : '离线');
    final stage = stageLabel(deviceStatus['state']);
    final deviceName =
        (deviceStatus['device_name'] ?? deviceStatus['name'] ?? '回响设备')
            .toString();
    return Card(
      child: ExpansionTile(
        key: const PageStorageKey('pilot-device-details'),
        leading: Icon(online ? Icons.link : Icons.devices_other),
        title: const Text('设备'),
        subtitle: Text(
          voiceLoaded ? '$status · ${recordings.length} 条设备录音' : status,
        ),
        childrenPadding: const EdgeInsets.fromLTRB(12, 0, 12, 12),
        children: [
          ListTile(
            title: Text(deviceName),
            subtitle: Text(stage.isEmpty ? status : '$status · $stage'),
            trailing: IconButton(
              tooltip: '刷新设备录音',
              onPressed: loadVoiceNotes,
              icon: const Icon(Icons.refresh),
            ),
          ),
          if (!voiceLoaded && voiceError.isEmpty) const Text('正在读取设备录音…'),
          if (voiceLoaded && recordings.isEmpty)
            const Padding(padding: EdgeInsets.all(12), child: Text('还没有设备录音')),
          for (final note in recordings) deviceRecordingCard(note),
        ],
      ),
    );
  }

  Widget deviceRecordingCard(Map<String, dynamic> note) {
    final id = note['id'].toString();
    final summary = (note['summary'] ?? '').toString().trim();
    final transcript = (note['transcript'] ?? '').toString().trim();
    final todos = (note['todos'] as List? ?? []).whereType<String>();
    final title = summary.isNotEmpty
        ? summary
        : transcript.isNotEmpty
        ? transcript
        : '语音便签';
    final expanded = expandedDeviceRecording == id;
    final date = dateLabel((note['captured'] ?? '').toString());
    final scheme = Theme.of(context).colorScheme;
    return Card(
      margin: const EdgeInsets.symmetric(vertical: 4),
      clipBehavior: Clip.antiAlias,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Semantics(
            expanded: expanded,
            child: ListTile(
              key: ValueKey('device-row-$id'),
              dense: true,
              leading: Container(
                decoration: BoxDecoration(
                  color: scheme.secondaryContainer,
                  borderRadius: BorderRadius.circular(10),
                ),
                padding: const EdgeInsets.all(8),
                child: const Icon(Icons.graphic_eq, size: 18),
              ),
              title: Text(title, maxLines: 1, overflow: TextOverflow.ellipsis),
              subtitle: date.isEmpty ? null : Text(date),
              trailing: Icon(expanded ? Icons.expand_less : Icons.expand_more),
              onTap: () {
                final old = expandedDeviceRecording;
                setState(() => expandedDeviceRecording = expanded ? null : id);
                if (old != null && playing == old) unawaited(replay(old));
              },
            ),
          ),
          if (expanded) ...[
            const Divider(height: 1),
            Padding(
              key: ValueKey('device-recording-details-$id'),
              padding: const EdgeInsets.fromLTRB(14, 10, 14, 14),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Wrap(
                    spacing: 8,
                    children: [
                      TextButton.icon(
                        onPressed: loadingAudio != null || deleting.contains(id)
                            ? null
                            : () => replay(id),
                        icon: Icon(
                          playing == id ? Icons.stop : Icons.play_arrow,
                        ),
                        label: Text(playing == id ? '停止播放' : '播放录音'),
                      ),
                      TextButton.icon(
                        key: ValueKey('delete-$id'),
                        onPressed:
                            deleting.contains(id) ||
                                loadingAudio == id ||
                                processingStages.contains(note['stage'])
                            ? null
                            : () => deleteDeviceRecording(id),
                        icon: Icon(Icons.delete_outline, color: scheme.error),
                        label: Text(deleting.contains(id) ? '正在删除' : '删除录音'),
                      ),
                    ],
                  ),
                  if (summary.isNotEmpty) ...[
                    Text('摘要', style: Theme.of(context).textTheme.labelLarge),
                    Text(summary),
                  ],
                  if (transcript.isNotEmpty)
                    ExpansionTile(
                      tilePadding: EdgeInsets.zero,
                      title: const Text('转写原文'),
                      children: [
                        Align(
                          alignment: Alignment.centerLeft,
                          child: Text(transcript),
                        ),
                      ],
                    ),
                  if (todos.isNotEmpty) ...[
                    Text('待办', style: Theme.of(context).textTheme.labelLarge),
                    for (final todo in todos) Text('• $todo'),
                  ],
                ],
              ),
            ),
          ],
        ],
      ),
    );
  }

  String stageLabel(Object? stage) => switch (stage) {
    'recording' => '录音中',
    'saving' => '正在上传',
    'transcribing' => '正在转写',
    'summarizing' => '正在整理',
    'saved' => '已同步',
    'error' => '未完成',
    'quota_exhausted' => '今日整理次数已用完',
    _ => '',
  };

  String dateLabel(String raw) {
    final date = DateTime.tryParse(raw)?.toLocal();
    if (date == null) return '';
    String pad(int n) => n.toString().padLeft(2, '0');
    return '${date.month}月${date.day}日 ${pad(date.hour)}:${pad(date.minute)}';
  }

  Widget voiceCard(Map<String, dynamic> note, {bool allowDelete = false}) {
    final id = note['id'].toString();
    final summary = (note['summary'] ?? '').toString();
    final transcript = (note['transcript'] ?? '').toString();
    final todos = (note['todos'] as List? ?? []).whereType<String>();
    return Card(
      child: ExpansionTile(
        key: ValueKey(id),
        title: Text(
          summary.isEmpty ? '语音便签' : summary,
          maxLines: 2,
          overflow: TextOverflow.ellipsis,
        ),
        subtitle: Text(
          [
            if (note['captured'] case final String iso) dateLabel(iso),
            stageLabel(note['stage']),
          ].where((part) => part.isNotEmpty).join(' · '),
        ),
        trailing: note['audio_available'] == true
            ? Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  IconButton(
                    tooltip: playing == id ? '停止播放' : '播放录音',
                    onPressed: loadingAudio != null || deleting.contains(id)
                        ? null
                        : () => replay(id),
                    icon: Icon(playing == id ? Icons.stop : Icons.play_arrow),
                  ),
                  if (allowDelete && !processingStages.contains(note['stage']))
                    IconButton(
                      key: ValueKey('delete-$id'),
                      tooltip: deleting.contains(id) ? '正在删除' : '删除录音',
                      onPressed: deleting.contains(id) || loadingAudio == id
                          ? null
                          : () => deleteDeviceRecording(id),
                      icon: const Icon(Icons.delete_outline),
                    ),
                  const Icon(Icons.expand_more, semanticLabel: '点标题查看内容'),
                ],
              )
            : null,
        childrenPadding: const EdgeInsets.all(16),
        expandedCrossAxisAlignment: CrossAxisAlignment.start,
        children: [
          if (summary.isNotEmpty) Text('摘要：$summary'),
          if (transcript.isNotEmpty) Text('转写：$transcript'),
          for (final todo in todos) Text('待办：$todo'),
          if (summary.isEmpty && transcript.isEmpty && todos.isEmpty)
            const Text('整理完成后可在这里查看结果。'),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(
      title: const Text('回响笔记 · 试点'),
      actions: [
        if (name != null)
          TextButton(onPressed: logout, child: const Text('退出')),
      ],
    ),
    body: name == null
        ? ListView(
            padding: const EdgeInsets.all(24),
            children: [
              const Text('在试点网页领取登录密钥，再用同一账号登录。'),
              TextField(
                controller: keyInput,
                obscureText: true,
                enableSuggestions: false,
                autocorrect: false,
                decoration: const InputDecoration(labelText: '登录密钥'),
              ),
              FilledButton(
                onPressed: busy ? null : login,
                child: Text(busy ? '登录中…' : '登录'),
              ),
              if (error.isNotEmpty) Text(error),
            ],
          )
        : RefreshIndicator(
            onRefresh: () async {
              await Future.wait([loadNotes(), loadVoiceNotes()]);
            },
            child: ListView(
              physics: const AlwaysScrollableScrollPhysics(),
              padding: const EdgeInsets.all(24),
              children: [
                Text(name!),
                Text(
                  remaining == null
                      ? '正在读取 AI 整理次数'
                      : 'AI 整理 · 今天还能用 $remaining 次',
                ),
                const Text('生成摘要和待办计 1 次，手动保存不扣。'),
                const Divider(),
                deviceSection(),
                const Divider(),
                const Text('语音便签'),
                if (voiceError.isNotEmpty) Text(voiceError),
                for (final note in voiceNotes.where(
                  (note) => !isDeviceRecording(note),
                ))
                  voiceCard(note),
                const Divider(),
                const Text('我的便签'),
                TextField(
                  controller: noteInput,
                  minLines: 2,
                  maxLines: 5,
                  maxLength: 16000,
                  decoration: const InputDecoration(labelText: '写一条便签'),
                ),
                FilledButton(
                  onPressed: savingNote ? null : saveTextNote,
                  child: Text(savingNote ? '保存中…' : '保存便签'),
                ),
                if (noteError.isNotEmpty) Text(noteError),
                for (final note in notes) ListTile(title: Text(note)),
              ],
            ),
          ),
  );
}
