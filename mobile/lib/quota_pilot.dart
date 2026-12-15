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
import 'package:record/record.dart';
import 'pilot_capture.dart';
import 'pilot_device_relay.dart';
import 'pilot_processing.dart';
import 'recording_deadline.dart';
import 'quota_updates.dart';
import 'quota_pilot_device.dart';

/// The pilot intentionally bypasses the legacy, shared on-device draft store.
class PilotQuotaScreen extends StatefulWidget {
  const PilotQuotaScreen({
    super.key,
    required this.host,
    this.documentsForTest,
  });
  final String host;
  final Future<Directory> Function()? documentsForTest;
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
  bool unlimited = false;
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
  static const processingStages = {
    'saving',
    'queued',
    'transcribing',
    'summarizing',
  };
  int _voiceRequest = 0;
  AudioRecorder? phoneRecorder;
  final captureLimit = RecordingDeadline();
  Timer? retryUploads;
  bool capturing = false, changingCapture = false, syncingCaptures = false;
  bool captureForeground = true;
  bool organizeCapture = true;
  PilotDeviceRelay? simulatorRelay;
  Timer? relayPolling;
  bool fetchingRelay = false, relayOnline = false;
  String relayError = '';
  List<PilotCapture> captures = [];
  String captureNotice = '';
  String? capturePlaying;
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
    retryUploads?.cancel();
    relayPolling?.cancel();
    captureLimit.cancel();
    unawaited(phoneRecorder?.dispose());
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
    captureForeground = state == AppLifecycleState.resumed;
    if (captureForeground) {
      captureLimit.check();
      quota?.start();
      device?.start();
      if (cookie != null) {
        unawaited(loadVoiceNotes());
        unawaited(loadNotes());
        unawaited(syncCaptures());
        unawaited(readSimulatorRelay());
      }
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
      setState(() {
        final account = (data['account'] ?? data) as Map;
        name = account['display_name'] as String;
        unlimited =
            account['plan'] == 'pro' && account['ai_daily_limit'] == null;
      });
      quota = QuotaUpdates(
        widget.host,
        (n) {
          if (mounted && token == generation) {
            final becameAvailable = (remaining ?? 0) <= 0 && n > 0;
            setState(() => remaining = n);
            if (becameAvailable) unawaited(syncCaptures());
          }
        },
        headers: sessionHeaders,
        onUnlimited: (value) {
          if (mounted && token == generation && value != unlimited) {
            setState(() => unlimited = value);
            if (value) unawaited(syncCaptures());
          }
        },
      )..start();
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
      unawaited(readCaptures());
      retryUploads?.cancel();
      retryUploads = Timer.periodic(const Duration(seconds: 7), (timer) {
        if (!captureForeground) return;
        if (timer.tick % 4 == 0 ||
            captures.any(
              (item) =>
                  item.usesServer &&
                  item.status == 'queued' &&
                  (item.serverStatus != 'failed' || item.retryRequested),
            )) {
          unawaited(syncCaptures());
        }
        if (timer.tick % 4 == 0 ||
            voiceNotes.any(
              (note) => processingStages.contains(note['stage']),
            )) {
          unawaited(loadVoiceNotes());
        }
      });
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
    // 录音过程中不切换账号，避免把未结束的文件归给其他账号。
    if (capturing || changingCapture) return;
    retryUploads?.cancel();
    relayPolling?.cancel();
    simulatorRelay = null;
    relayOnline = false;
    relayError = '';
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
      captures = [];
      captureNotice = '';
      capturePlaying = null;
      remaining = null;
      unlimited = false;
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

  // Cache only device recordings explicitly played in this account session.
  Future<File?> playbackCacheFile(String id) async {
    final scope = accountId;
    if (scope == null ||
        !voiceNotes.any(
          (note) => note['id'] == id && isDeviceRecording(note),
        )) {
      return null;
    }
    final accountDirectory = await captureDirectory(scope);
    final media = Directory('${accountDirectory.path}/device-cache');
    try {
      await media.create(recursive: true);
      return File('${media.path}/$id.wav');
    } on FileSystemException {
      return null;
    }
  }

  Future<void> playCloudSource(String id, Source source, int token) async {
    if (!mounted || token != generation) return;
    if (player == null) {
      player = AudioPlayer();
      playComplete = player!.onPlayerComplete.listen((_) {
        if (mounted)
          setState(() {
            playing = null;
            capturePlaying = null;
          });
        unawaited(clearAudio());
      });
    }
    await player!.play(source);
    if (!mounted || token != generation) {
      await clearAudio();
      return;
    }
    setState(() => playing = id);
  }

  Future<void> replay(String id) async {
    if (cookie == null || loadingAudio != null) return;
    if (playing == id) {
      await clearAudio();
      if (mounted)
        setState(() {
          playing = null;
          capturePlaying = null;
        });
      return;
    }
    if (!RegExp(r'^[0-9a-fA-F-]{36}$').hasMatch(id)) return;
    final token = generation;
    final credentials = sessionHeaders;
    final client = http.Client();
    setState(() {
      loadingAudio = id;
      playing = null;
      capturePlaying = null;
      voiceError = '';
    });
    try {
      await clearAudio();
      if (!mounted || token != generation) return;
      final disk = await playbackCacheFile(id);
      if (disk != null && await disk.exists() && await disk.length() > 0) {
        if (!mounted || token != generation) return;
        await playCloudSource(id, DeviceFileSource(disk.path), token);
        return;
      }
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
      if (disk != null &&
          source is DeviceFileSource &&
          (mime == 'audio/wav' || mime == 'audio/x-wav')) {
        try {
          final copy = await File(source.path).copy('${disk.path}.part');
          if (!mounted || token != generation) {
            await copy.delete();
            return;
          }
          final cached = await copy.rename(disk.path);
          final items =
              disk.parent
                  .listSync(followLinks: false)
                  .whereType<File>()
                  .where((file) => file.path.endsWith('.wav'))
                  .toList()
                ..sort(
                  (a, b) =>
                      b.lastModifiedSync().compareTo(a.lastModifiedSync()),
                );
          for (final old in items.skip(8)) {
            if (old.path != cached.path) await old.delete();
          }

          await clearAudio();
          source = DeviceFileSource(cached.path, mimeType: mime);
        } on FileSystemException {
          // The original temporary copy is still available for playback.
        }
      }
      await playCloudSource(id, source, token);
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
  Future<void> deleteDeviceRecording(String id, {bool relayed = false}) async {
    if (deleting.contains(id) || cookie == null) return;
    final token = generation;
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('删除设备录音？'),
        content: Text(
          relayed
              ? '删除录音后无法回放，已生成的便签和待办仍会保留。'
              : '原始录音和对应语音便签会从所有设备移除，无法恢复。独立待办会保留。',
        ),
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
      final uri = endpoint('recordings/${Uri.encodeComponent(id)}').replace(
        queryParameters: {'source': relayed ? 'simulator_relay' : 'device'},
      );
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
        try {
          final cached = await playbackCacheFile(id);
          if (cached != null && await cached.exists()) await cached.delete();
          final scope = accountId;
          if (relayed && scope != null) {
            final dir = await captureDirectory(scope);
            final local = PilotCapture(File('${dir.path}/$id.wav'));
            if (local.source == 'simulator_relay') {
              local.job.disable();
              if (await local.clip.exists()) await local.clip.delete();
              if (await local.job.sidecar.exists())
                await local.job.sidecar.delete();
            }
          }
        } on FileSystemException {
          // Remote deletion is already confirmed.
        }
        if (!mounted || token != generation) return;
        setState(() {
          voiceNotes.removeWhere((note) => note['id'] == id);
          if (expandedDeviceRecording == id) expandedDeviceRecording = null;
        });
        await Future.wait([loadNotes(), loadVoiceNotes(), readCaptures()]);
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
      (note['from_device'] == true || note['source'] == 'simulator_relay') &&
      note['audio_available'] == true;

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
                            : () => deleteDeviceRecording(
                                id,
                                relayed: note['source'] == 'simulator_relay',
                              ),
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
    'queued' => '等待整理',
    'done' => '已同步',
    'failed' => '未完成',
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
                          : () => deleteDeviceRecording(
                              id,
                              relayed: note['source'] == 'simulator_relay',
                            ),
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

  Future<void> configureSimulatorRelay() async {
    final address = TextEditingController(text: 'http://127.0.0.1:18792');
    final key = TextEditingController();
    final turn = generation;
    var failed = false;
    final dialog = DialogRoute<PilotDeviceRelay>(
      context: context,
      builder: (context) => StatefulBuilder(
        builder: (context, setDialog) {
          return AlertDialog(
            title: const Text('连接本机模拟设备'),
            content: SingleChildScrollView(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  TextField(
                    controller: address,
                    decoration: const InputDecoration(labelText: '本机地址'),
                  ),
                  TextField(
                    controller: key,
                    obscureText: true,
                    autocorrect: false,
                    enableSuggestions: false,
                    decoration: const InputDecoration(labelText: '设备配对密钥'),
                  ),
                  if (failed) const Text('请填写回环地址和有效配对密钥。'),
                  const Text('录音先保存在 App，再与当前账号同步。'),
                ],
              ),
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(context),
                child: const Text('取消'),
              ),
              FilledButton(
                onPressed: () {
                  try {
                    Navigator.pop(
                      context,
                      PilotDeviceRelay(
                        Uri.parse(address.text.trim()),
                        key.text.trim(),
                      ),
                    );
                  } catch (_) {
                    setDialog(() => failed = true);
                  }
                },
                child: const Text('连接'),
              ),
            ],
          );
        },
      ),
    );
    final setup = await Navigator.of(context, rootNavigator: true).push(dialog);
    unawaited(
      dialog.completed.whenComplete(() {
        address.dispose();
        key.dispose();
      }),
    );
    if (!mounted || turn != generation || setup == null) return;
    setState(() {
      simulatorRelay = setup;
      relayOnline = false;
      relayError = '';
    });
    relayPolling?.cancel();
    relayPolling = Timer.periodic(
      const Duration(seconds: 5),
      (_) => unawaited(readSimulatorRelay()),
    );
    await readSimulatorRelay();
  }

  Future<void> readSimulatorRelay() async {
    final relay = simulatorRelay;
    final scope = accountId;
    final turn = generation;
    if (relay == null || scope == null || fetchingRelay || !captureForeground)
      return;
    bool active() =>
        mounted &&
        turn == generation &&
        simulatorRelay == relay &&
        captureForeground;
    fetchingRelay = true;
    try {
      await relay.collect(await captureDirectory(scope), active: active);
      if (!active()) return;
      setState(() {
        relayOnline = true;
        relayError = '';
      });
      await readCaptures();
      unawaited(syncCaptures());
    } catch (_) {
      if (active()) {
        await readCaptures();
        unawaited(syncCaptures());
        if (active())
          setState(() {
            relayOnline = false;
            relayError = '暂时无法读取模拟设备，请检查配对和连接。';
          });
      }
    } finally {
      fetchingRelay = false;
    }
  }

  Widget simulatorRelayControls() => Row(
    children: [
      Expanded(
        child: Text(
          simulatorRelay == null
              ? '本机模拟设备'
              : relayOnline
              ? '模拟桥已连接'
              : '模拟桥未连接',
        ),
      ),
      TextButton(
        onPressed: simulatorRelay == null
            ? configureSimulatorRelay
            : () {
                relayPolling?.cancel();
                setState(() {
                  simulatorRelay = null;
                  relayOnline = false;
                  relayError = '';
                });
              },
        child: Text(simulatorRelay == null ? '连接' : '断开'),
      ),
    ],
  );

  Future<Directory> captureDirectory(String scope) async {
    final documents =
        await (widget.documentsForTest?.call() ??
            getApplicationDocumentsDirectory());
    final key = base64Url.encode(utf8.encode(scope));
    return Directory('${documents.path}/echo-pilot-capture/$key');
  }

  Future<void> readCaptures() async {
    final scope = accountId;
    final turn = generation;
    if (scope == null) return;
    try {
      final found = await PilotCapture.list(await captureDirectory(scope));
      if (mounted && turn == generation) setState(() => captures = found);
    } catch (_) {
      if (mounted && turn == generation) {
        setState(() => captureNotice = '暂时无法读取本机录音。');
      }
    }
  }

  Future<void> toggleCapture({bool hitLimit = false}) async {
    final scope = accountId;
    if (scope == null || changingCapture) return;
    final turn = generation;
    setState(() {
      changingCapture = true;
      captureNotice = '';
    });
    final recorder = phoneRecorder ??= AudioRecorder();
    try {
      if (capturing) {
        captureLimit.cancel();
        final path = await recorder.stop();
        if (!mounted || turn != generation) return;
        setState(() => capturing = false);
        if (path == null ||
            !await File(path).exists() ||
            await File(path).length() <= 44) {
          setState(() => captureNotice = '没有录到声音，请重试。');
          return;
        }
        final file = File(path);
        final trimmed = await enforceWavDuration(file);
        if (!mounted || turn != generation) return;
        if (hitLimit || trimmed)
          setState(() => captureNotice = '这条录音已满 2 分钟，自动保存。');
        final item = PilotCapture(file);
        if (organizeCapture) item.job.enable(item.id);
        await readCaptures();
        unawaited(syncCaptures());
      } else {
        if (!await recorder.hasPermission()) {
          if (mounted) setState(() => captureNotice = '请在系统设置中允许使用麦克风。');
          return;
        }
        if (!mounted || turn != generation) return;
        await clearAudio();
        final dir = await captureDirectory(scope);
        await dir.create(recursive: true);
        if (!mounted || turn != generation) return;
        final id = const Uuid().v4();
        await recorder.start(
          const RecordConfig(
            encoder: AudioEncoder.wav,
            sampleRate: 16000,
            numChannels: 1,
          ),
          path: '${dir.path}/$id.wav',
        );
        if (mounted && turn == generation) {
          setState(() {
            capturing = true;
            capturePlaying = null;
            playing = null;
          });
          captureLimit.start(() {
            if (mounted && capturing) unawaited(toggleCapture(hitLimit: true));
          });
        }
      }
    } catch (_) {
      if (mounted && turn == generation) {
        final stillRecording = await recorder.isRecording().catchError(
          (_) => false,
        );
        if (mounted && turn == generation) {
          setState(() {
            capturing = stillRecording;
            captureNotice = '录音操作未完成，请重试。';
          });
        }
      }
    } finally {
      if (mounted && turn == generation)
        setState(() => changingCapture = false);
    }
  }

  Future<void> syncCaptures() async {
    final scope = accountId;
    final turn = generation;
    if (scope == null ||
        !captureForeground ||
        syncingCaptures ||
        cookie == null)
      return;
    syncingCaptures = true;
    final auth = sessionHeaders;
    bool active() => mounted && turn == generation && captureForeground;
    Future<Map<String, dynamic>> relay(
      String method,
      String path, {
      String content = 'application/json',
      List<int>? audio,
      Object? json,
      bool processing = false,
    }) async {
      if (!active()) throw StateError('会话已切换');
      final uri = endpoint(path);
      final client = http.Client();
      try {
        final req = http.Request(method, uri)
          ..followRedirects = false
          ..headers.addAll({
            ...auth,
            'Origin': uri.origin,
            'X-Echo-Upload': '1',
            'Content-Type': content,
          });
        if (audio != null) req.bodyBytes = audio;
        if (json != null) req.body = jsonEncode(json);
        final r = await client
            .send(req)
            .then(http.Response.fromStream)
            .timeout(const Duration(seconds: 130));
        if (!active()) throw StateError('会话已切换');
        if (r.statusCode == 401) logout();
        if (processing && r.statusCode == 404) {
          final body = jsonDecode(r.body);
          if (body is Map && body['detail'] == 'Not Found') {
            throw const PilotProcessingUnavailable();
          }
          if (method == 'GET') return {};
        }
        if (r.statusCode != 200 && !(processing && r.statusCode == 202)) {
          throw HttpException('录音同步失败', uri: uri);
        }
        return Map<String, dynamic>.from(jsonDecode(r.body) as Map);
      } finally {
        client.close();
      }
    }

    try {
      final pending = await PilotCapture.list(await captureDirectory(scope));
      for (final item in pending.reversed) {
        if (!active()) break;
        if (item.status != 'queued') continue;
        if (item.serverStatus == 'failed' && !item.retryRequested) continue;
        if (item.isUploaded &&
            !item.usesServer &&
            !unlimited &&
            (remaining == null || remaining == 0))
          continue;
        try {
          await item.synchronize(
            active: active,
            canOrganize: () =>
                unlimited || (remaining != null && remaining! > 0),
            upload: () async {
              final captured = (await item.clip.lastModified())
                  .toUtc()
                  .toIso8601String();
              await relay(
                'PUT',
                'recordings/${item.id}?captured=${Uri.encodeQueryComponent(captured)}${item.source == 'simulator_relay' ? '&source=simulator_relay' : ''}',
                content: 'audio/wav',
                audio: await item.clip.readAsBytes(),
              );
            },
            processOnServer: (id, {required submit, retry = false}) async {
              final response = await relay(
                submit ? 'POST' : 'GET',
                'recordings/$id/processing',
                json: submit ? {if (retry) 'retry': true} : null,
                processing: true,
              );
              if (response.isEmpty) return null;
              final snapshot = PilotProcessingSnapshot.fromJson(id, response);
              final balance = snapshot.remaining;
              if (balance != null && mounted && turn == generation) {
                setState(() => remaining = balance);
              }
              return snapshot;
            },
            transcribe: (file) async =>
                (await relay(
                      'POST',
                      'audio',
                      content: 'audio/wav',
                      audio: await file.readAsBytes(),
                    ))['transcript']
                    as String,
            organize: (id, text) async {
              await relay(
                'PUT',
                'recordings/$id/transcript',
                json: {'text': text},
              );
              final finished = await relay(
                'POST',
                'agent/execute',
                json: {'id': id, 'text': text},
              );
              if (mounted &&
                  turn == generation &&
                  finished['remaining'] is int) {
                setState(() => remaining = finished['remaining'] as int);
              }
            },
          );
          if (active()) {
            await Future.wait([readCaptures(), loadVoiceNotes(), loadNotes()]);
          }
        } catch (_) {
          if (active()) setState(() => captureNotice = '录音已留在本机，稍后会重新尝试同步。');
        }
      }
    } catch (_) {
      if (active()) setState(() => captureNotice = '暂时无法读取本机录音。');
    } finally {
      syncingCaptures = false;
    }
  }

  Future<void> playCapture(PilotCapture item) async {
    if (capturing || changingCapture) return;
    final turn = generation;
    try {
      final wasPlaying = capturePlaying == item.id;
      await clearAudio();
      if (!mounted || turn != generation) return;
      setState(() {
        capturePlaying = null;
        playing = null;
      });
      if (wasPlaying) return;
      if (player == null) {
        player = AudioPlayer();
        playComplete = player!.onPlayerComplete.listen((_) {
          if (mounted)
            setState(() {
              capturePlaying = null;
              playing = null;
            });
          unawaited(clearAudio());
        });
      }
      await player!.play(
        DeviceFileSource(item.clip.path, mimeType: 'audio/wav'),
      );
      if (mounted && turn == generation)
        setState(() => capturePlaying = item.id);
    } catch (_) {
      if (mounted && turn == generation)
        setState(() => captureNotice = '无法播放本机录音。');
    }
  }

  Widget phoneCaptureSection() => Column(
    crossAxisAlignment: CrossAxisAlignment.start,
    children: [
      const SizedBox(height: 12),
      FilledButton.icon(
        onPressed: changingCapture ? null : toggleCapture,
        icon: Icon(capturing ? Icons.stop : Icons.mic_none),
        label: Text(capturing ? '结束并保存' : '录一条语音便签'),
      ),
      const Text('单条录音最长 2 分钟'),
      SwitchListTile(
        contentPadding: EdgeInsets.zero,
        value: organizeCapture,
        onChanged: changingCapture
            ? null
            : (value) => setState(() => organizeCapture = value),
        title: const Text('联网后自动整理'),
      ),
      if (!unlimited && remaining == 0) const Text('今天的整理次数已用完，仍可录音和回放。'),
      if (captureNotice.isNotEmpty) Text(captureNotice),
      for (final item in captures.where((item) => item.status != 'done'))
        ListTile(
          contentPadding: EdgeInsets.zero,
          leading: IconButton(
            tooltip: capturePlaying == item.id ? '停止播放' : '播放本机录音',
            onPressed: capturing ? null : () => playCapture(item),
            icon: Icon(
              capturePlaying == item.id ? Icons.stop : Icons.play_arrow,
            ),
          ),
          title: Text(
            MaterialLocalizations.of(
              context,
            ).formatShortDate(item.clip.lastModifiedSync()),
          ),
          subtitle: Text(switch (item.serverStatus) {
            'queued' => '已同步 · 等待处理',
            'transcribing' => '正在转写',
            'summarizing' => '正在整理',
            'failed' when item.serverError == 'quota_exhausted' =>
              '录音已同步 · 等待整理额度',
            'failed' when item.serverError == 'no_speech' => '没听清这条录音，可回放确认',
            'failed' => '整理未完成，录音仍可回放',
            _ =>
              item.status == 'queued'
                  ? (item.isUploaded ? '录音已同步 · 等待整理' : '等待同步')
                  : '保存在本机',
          }),
          trailing: item.usesServer
              ? (item.serverStatus == 'failed' && item.serverRetryable
                    ? TextButton(
                        onPressed:
                            item.retryRequested ||
                                (!unlimited && (remaining ?? 0) == 0)
                            ? null
                            : () {
                                item.requestRetry();
                                setState(() {});
                                unawaited(syncCaptures());
                              },
                        child: const Text('重新整理'),
                      )
                    : null)
              : TextButton(
                  onPressed: () {
                    if (item.status == 'queued') {
                      item.job.disable();
                    } else {
                      item.job.resume();
                      item.job.enable(item.id);
                      unawaited(syncCaptures());
                    }
                    setState(() {});
                  },
                  child: Text(item.status == 'queued' ? '暂停同步' : '联网后整理'),
                ),
        ),
    ],
  );

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(
      title: const Text('回响笔记 · 试点'),
      actions: [
        if (name != null)
          TextButton(
            onPressed: capturing || changingCapture ? null : logout,
            child: const Text('退出'),
          ),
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
                  unlimited
                      ? 'Pro · AI 整理不限次数'
                      : remaining == null
                      ? '正在读取 AI 整理次数'
                      : 'AI 整理 · 今天还能用 $remaining 次',
                ),
                phoneCaptureSection(),
                const Divider(),
                deviceSection(),
                simulatorRelayControls(),
                if (relayError.isNotEmpty) Text(relayError),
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
