import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:file_picker/file_picker.dart';
import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'package:audioplayers/audioplayers.dart';
import 'package:flutter/material.dart';
import 'package:http/http.dart' as http;
import 'package:path_provider/path_provider.dart';
import 'package:record/record.dart';
import 'package:uuid/uuid.dart';
import 'offline_queue.dart';
import 'live.dart';
import 'device_status.dart';
import 'device_api.dart';
import 'quota_updates.dart';
import 'quota_pilot.dart';
import 'recording_deadline.dart';

const green = Color(0xffffcf83),
    orange = Color(0xffffb771),
    paper = Color(0xff17181b);
void main() => runApp(const Desk());

class Desk extends StatelessWidget {
  const Desk({super.key, this.testRecorder});
  final AudioRecorder? testRecorder;
  @override
  Widget build(BuildContext context) => MaterialApp(
    debugShowCheckedModeBanner: false,
    locale: const Locale('zh', 'CN'),
    supportedLocales: const [Locale('zh', 'CN')],
    localizationsDelegates: GlobalMaterialLocalizations.delegates,
    title: '回响笔记',
    theme: ThemeData(
      colorScheme: ColorScheme.fromSeed(
        brightness: Brightness.dark,
        seedColor: green,
        primary: green,
      ),
      scaffoldBackgroundColor: paper,
      appBarTheme: const AppBarTheme(backgroundColor: paper),
      useMaterial3: true,
    ),
    home:
        testRecorder != null || !const bool.fromEnvironment("ECHO_PILOT_MOBILE")
        ? Home(testRecorder: testRecorder)
        : PilotQuotaScreen(host: host),
  );
}

const labels = {'note': '笔记', 'create_todo': '待办', 'create_reminder': '提醒'};
String stamp(DateTime t) =>
    '${t.month}月${t.day}日 ${t.hour.toString().padLeft(2, '0')}:${t.minute.toString().padLeft(2, '0')}';
String get host =>
    const String.fromEnvironment('ECHO_URL', defaultValue: '') != ''
    ? const String.fromEnvironment('ECHO_URL')
    : Platform.isAndroid
    ? 'http://10.0.2.2:8765'
    : 'http://127.0.0.1:8765';
Future<Map> api(String path, {Map? body, File? file, bool put = false}) async {
  final uri = Uri.parse('$host/api/$path');
  const headers = {'Content-Type': 'application/json'};
  final request = file != null
      ? http.post(
          uri,
          headers: {'X-Echo-Upload': '1'},
          body: await file.readAsBytes(),
        )
      : body == null
      ? http.get(uri)
      : put
      ? http.put(uri, headers: headers, body: jsonEncode(body))
      : http.post(uri, headers: headers, body: jsonEncode(body));
  final res = await request.timeout(
    Duration(
      seconds: file != null
          ? 240
          : body == null
          ? 6
          : 90,
    ),
  );
  final data = jsonDecode(utf8.decode(res.bodyBytes));
  if (res.statusCode >= 400) {
    throw Exception(data['detail'] is String ? data['detail'] : '请检查输入内容');
  }
  return data;
}

class Home extends StatefulWidget {
  const Home({super.key, this.testRecorder});
  final AudioRecorder? testRecorder;
  @override
  State<Home> createState() => _HomeState();
}

class _HomeState extends State<Home> with WidgetsBindingObserver {
  final input = TextEditingController(), search = TextEditingController();
  late final recorder = widget.testRecorder ?? AudioRecorder();
  LiveCapture? live;
  final player = AudioPlayer();
  int page = 0;
  String category = '全部',
      status = '',
      playing = '',
      last = '',
      requestId = '',
      agentText = '',
      agentRequestId = '';
  List entries = [], clips = [];
  int? left;
  int quotaRevision = 0;
  late final quotaUpdates = QuotaUpdates(host, (remaining) {
    quotaRevision++;
    if (mounted && left != remaining) setState(() => left = remaining);
  });
  Timer? queueTimer;
  String? processingClip;
  bool summarizing = false;
  bool draining = false;
  bool autoOrganize = true;
  bool savingRecording = false;
  Future<File> autoSetting() async => File(
    '${(await getApplicationDocumentsDirectory()).path}/echo-record-auto',
  );
  Future<void> loadAutoOrganize() async {
    try {
      final f = await autoSetting();
      if (await f.exists()) {
        final enabled = await f.readAsString() != 'off';
        if (mounted) setState(() => autoOrganize = enabled);
      }
    } catch (_) {}
  }

  Future<void> setAutoOrganize(bool enabled) async {
    setState(() => autoOrganize = enabled);
    try {
      await (await autoSetting()).writeAsString(enabled ? 'on' : 'off');
    } catch (_) {}
  }

  bool foreground = true;
  final retryAt = <String, DateTime>{};
  bool recording = false, paused = false, busy = false, changing = false;
  Map? minutes;
  int elapsed = 0;
  String kind = 'note';
  DateTime? dueAt;
  static const endings = [
    '.mp3',
    '.wav',
    '.m4a',
    '.aac',
    '.flac',
    '.ogg',
    '.webm',
  ];
  Future<void> importAudio() async {
    if (busy || recording) return;
    try {
      final picked = await FilePicker.platform.pickFiles(
        type: FileType.custom,
        allowedExtensions: endings.map((e) => e.substring(1)).toList(),
      );
      if (picked == null) return;
      final f = picked.files.single;
      if (f.size > 104857600 || f.size == 0) {
        message('请选择小于 100 MB 的音频文件');
        return;
      }
      final ext = '.${f.extension?.toLowerCase()}';
      if (f.path == null || !endings.contains(ext)) {
        message('请选择音频文件');
        return;
      }
      final dir = await getApplicationDocumentsDirectory();
      final name = f.name.replaceAll(RegExp(r'[/\\:]'), '_');
      final dest = '${dir.path}/${DateTime.now().millisecondsSinceEpoch}_$name';
      await File(f.path!).copy(dest);
      await scan();
      if (mounted) setState(() => page = 2);
      message('已导入，可以播放或转成文字');
    } catch (_) {
      message('导入失败，请重新选择音频');
    }
  }

  Future<void> chooseTime() async {
    final now = DateTime.now();
    final initial = dueAt != null && dueAt!.isAfter(now)
        ? dueAt!
        : now.add(const Duration(hours: 1));
    final d = await showDatePicker(
      context: context,
      initialDate: initial,
      firstDate: now,
      lastDate: DateTime(now.year + 5),
    );
    if (!mounted || d == null) return;
    final t = await showTimePicker(
      context: context,
      initialTime: TimeOfDay.fromDateTime(initial),
    );
    if (!mounted || t == null) return;
    final value = DateTime(d.year, d.month, d.day, t.hour, t.minute);
    if (!value.isAfter(DateTime.now())) {
      message('请选择未来的时间');
      return;
    }
    setState(() => dueAt = value);
  }

  late Timer timer;
  final recordingDeadline = RecordingDeadline();
  @override
  void initState() {
    super.initState();
    unawaited(loadAutoOrganize());
    WidgetsBinding.instance.addObserver(this);
    quotaUpdates.start();
    refresh();
    unawaited(scan().then((_) => drainQueue()));
    queueTimer = Timer.periodic(const Duration(seconds: 5), (_) {
      unawaited(drainQueue());
    });
    player.onPlayerComplete.listen((_) {
      if (mounted) setState(() => playing = '');
    });
    timer = Timer.periodic(const Duration(seconds: 1), (_) {
      if (recording && !paused) {
        setState(() => elapsed++);
      } else if (DateTime.now().second % 15 == 0) {
        refresh();
      }
    });
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    quotaUpdates.stop();
    queueTimer?.cancel();
    timer.cancel();
    recordingDeadline.cancel();
    input.dispose();
    search.dispose();
    live?.close();
    recorder.dispose();
    player.dispose();
    super.dispose();
  }

  Future<void> refresh() async {
    final revisionAtStart = quotaRevision;
    try {
      final data = await api('state');
      if (mounted) {
        setState(() {
          entries = data['entries'];
          if (quotaRevision == revisionAtStart) left = data['left'];
        });
      }
    } catch (_) {
      // A failed refresh must not erase the latest quota snapshot.
    }
  }

  void message(String s) {
    if (mounted) {
      ScaffoldMessenger.of(context)
        ..hideCurrentSnackBar()
        ..showSnackBar(SnackBar(content: Text(s)));
    }
  }

  void failure(Object e) => message(
    e.runtimeType == Exception('').runtimeType
        ? e.toString().replaceFirst('Exception: ', '')
        : '暂时连不上，请稍后再试',
  );
  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    foreground = state == AppLifecycleState.resumed;
    if (foreground) {
      recordingDeadline.check();
      quotaUpdates.start();
      unawaited(drainQueue());
    } else {
      quotaUpdates.stop();
    }
  }

  String queueLabel(File f) {
    if (processingClip == f.path) return summarizing ? '正在生成摘要' : '正在转成文字';
    try {
      switch (OfflineJob(f).read()?['state']) {
        case 'done':
          return '摘要已同步';
        case 'queued':
          return retryAt.containsKey(f.path) ? '未完成，将自动重试' : '等待联网生成';
      }
    } catch (_) {
      return '队列状态不可读';
    }
    return '录音已保存';
  }

  Future<void> setAutoSummary(File f, {bool ask = true}) async {
    if (processingClip == f.path) return;
    final job = OfflineJob(f);
    if (job.read()?['state'] == 'queued') {
      job.disable();
    } else {
      if (ask &&
          !await confirm(
            '联网后生成摘要？',
            '录音保留在设备。只发送转写文字用于生成摘要和待办，成功计 1 次。不会自动处理其他录音。',
          )) {
        return;
      }
      if (!mounted || processingClip == f.path || !f.existsSync()) return;
      job.enable(const Uuid().v4());
      job.resume();
      retryAt.remove(f.path);
    }
    if (mounted) setState(() {});
    unawaited(drainQueue());
  }

  Future<void> drainQueue() async {
    if (!mounted || !foreground || draining || recording || busy) return;
    draining = true;
    try {
      for (final f in List<File>.from(clips)) {
        if (!mounted || !foreground || recording || busy) break;
        if (retryAt[f.path]?.isAfter(DateTime.now()) ?? false) continue;
        final job = OfflineJob(f);
        try {
          if (job.read()?['state'] != 'queued' || !f.existsSync()) continue;
          setState(() {
            processingClip = f.path;
            summarizing = false;
          });
          await job.process(
            (clip) async =>
                (await api('audio', file: clip))['transcript'] as String,
            (id, text) async {
              if (mounted) setState(() => summarizing = true);
              final out = await api(
                'agent/execute',
                body: {'id': id, 'text': text},
              );
              final pending = job.read();
              if (pending != null && pending['id'] == id && f.existsSync()) {
                job.write({
                  ...pending,
                  'review': {
                    for (final k in ['summary', 'todos', 'ids']) k: out[k],
                  },
                });
              }
              if (mounted) {
                setState(() {
                  minutes = out;
                  left = out['remaining'];
                });
              }
            },
          );
          retryAt.remove(f.path);
          if (mounted) unawaited(refresh());
        } catch (_) {
          retryAt[f.path] = DateTime.now().add(const Duration(seconds: 20));
        } finally {
          if (mounted) setState(() => processingClip = null);
        }
      }
    } finally {
      draining = false;
    }
  }

  Future<void> scan() async {
    final dir = await getApplicationDocumentsDirectory();
    final files =
        dir
            .listSync()
            .whereType<File>()
            .where((f) => endings.any(f.path.toLowerCase().endsWith))
            .toList()
          ..sort((a, b) => b.path.compareTo(a.path));
    if (mounted) setState(() => clips = files);
  }

  Future<void> record({bool hitLimit = false}) async {
    if (changing || (!recording && processingClip != null)) return;
    changing = true;
    try {
      if (recording) {
        recordingDeadline.cancel();
        final automatic = autoOrganize;
        setState(() => savingRecording = true);
        final stopped = await recorder.stop();
        final savedPath = live?.path ?? stopped;
        live?.close();
        live = null;
        setState(() {
          recording = false;
          elapsed = 0;
          paused = false;
        });
        await scan();
        if (savedPath != null && mounted && File(savedPath).existsSync()) {
          final file = File(savedPath);
          if (hitLimit) message('这条录音已满 2 分钟，自动保存。');
          if (automatic) {
            // A successful reachability check is required before enabling a job.
            // An offline save is local-only until the user opts in for this clip.
            final available = await api('agent/quota')
                .timeout(const Duration(seconds: 3))
                .then<int?>(
                  (quota) => quota['remaining'] as int?,
                  onError: (_) => null,
                );
            if (!mounted) return;
            if (available == 0) {
              setState(() => left = 0);
              message('今日 AI 额度已用完，录音已保存在本机，可以回放');
              return;
            }
            if (available != null && available > 0) {
              try {
                await setAutoSummary(file, ask: false);
                return;
              } catch (_) {
                message('录音已保存，可稍后重新整理');
                return;
              }
            }
          }
          ScaffoldMessenger.of(context)
            ..hideCurrentSnackBar()
            ..showSnackBar(
              SnackBar(
                content: const Text('录音已保存在本机'),
                action: SnackBarAction(
                  label: '联网后整理',
                  onPressed: () async {
                    try {
                      await setAutoSummary(File(savedPath));
                    } catch (_) {
                      message('无法保存自动摘要设置');
                    }
                  },
                ),
              ),
            );
        }
        return;
      }
      if (!await recorder.hasPermission()) {
        message('请允许麦克风访问');
        return;
      }
      await player.stop();
      final dir = await getApplicationDocumentsDirectory();
      final path = '${dir.path}/${DateTime.now().millisecondsSinceEpoch}.wav';
      final stream = await recorder.startStream(
        const RecordConfig(
          encoder: AudioEncoder.pcm16bits,
          sampleRate: 16000,
          numChannels: 1,
        ),
      );
      live = LiveCapture(path, host, () {
        if (mounted) setState(() {});
      });
      live!.listen(stream);
      recordingDeadline.start(() {
        if (mounted && recording) unawaited(record(hitLimit: true));
      });
      if (mounted) {
        setState(() {
          recording = true;
          elapsed = 0;
          playing = '';
          page = 2;
        });
      }
    } catch (_) {
      if (!recording && live != null) {
        live!.close();
        live = null;
        await recorder.stop();
      }
      message('无法操作录音，请检查麦克风权限');
    } finally {
      changing = false;
      if (mounted && savingRecording) setState(() => savingRecording = false);
    }
  }

  void fill(String s, [String type = "note"]) {
    setState(() {
      page = 0;
      kind = type;
      input.text = s;
      status = '';
    });
  }

  Future<void> submit() async {
    final text = input.text.trim();
    if (busy) return;
    if (text.isEmpty) {
      message('先写点内容吧');
      return;
    }
    if (kind == 'create_reminder' &&
        (dueAt == null || !dueAt!.isAfter(DateTime.now()))) {
      await chooseTime();
      return;
    }
    final payload = {
      'text': text,
      'kind': kind,
      if (kind == 'create_reminder') 'when': dueAt!.toUtc().toIso8601String(),
    };
    final key = jsonEncode(payload);
    FocusScope.of(context).unfocus();
    setState(() => busy = true);
    if (last != key) {
      requestId = const Uuid().v4();
      last = key;
    }
    try {
      final data = await api('run', body: {...payload, 'id': requestId});
      await refresh();
      if (!mounted) return;
      final tool = data['tool'];
      setState(() {
        input.clear();
        last = '';
        category = tool == 'get_todos' ? '待办' : '全部';
        search.text = tool == 'search_notes' ? data['body'] : '';
        status = '${labels[tool]}已保存';
        kind = 'note';
        dueAt = null;
        if (labels[tool] == null) page = 1;
      });
    } catch (e) {
      failure(e);
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  Future<bool> confirm(String title, String detail) async =>
      await showDialog<bool>(
        context: context,
        builder: (ctx) => AlertDialog(
          title: Text(title),
          content: Text(detail),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(ctx, false),
              child: const Text('取消'),
            ),
            FilledButton(
              onPressed: () => Navigator.pop(ctx, true),
              child: const Text('确认'),
            ),
          ],
        ),
      ) ??
      false;
  Future<void> organize([File? file]) async {
    if (busy) return;
    final text = input.text.trim();
    if (file == null && text.isEmpty) {
      message('先写下会议内容，或导入录音转成文字');
      return;
    }
    if (file != null &&
        text.isNotEmpty &&
        !await confirm('替换当前草稿？', '转出的文字将替换还没保存的内容。')) {
      return;
    }
    if (file == null &&
        !await confirm('整理会议内容', '只发送这段文字用于整理，不发送原音。会生成摘要并创建明确的待办，成功计 1 次。')) {
      return;
    }
    if (!mounted || busy) return;
    setState(() => busy = true);
    try {
      if (file != null) {
        final data = await api('audio', file: file);
        if (mounted) fill(data['transcript'] as String);
        return;
      }
      if (agentText != text || agentRequestId.isEmpty) {
        agentText = text;
        agentRequestId = const Uuid().v4();
      }
      final data = await api(
        'agent/execute',
        body: {'id': agentRequestId, 'text': agentText},
      );
      if (!mounted) return;
      setState(() {
        minutes = data;
        left = data['remaining'];
      });
      await refresh();
      if (mounted) await review(data);
    } catch (e) {
      failure(e);
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  Future<void> review(Map data) async {
    final todos = data['todos'];
    await showModalBottomSheet(
      context: context,
      showDragHandle: true,
      useSafeArea: true,
      builder: (ctx) => ListView(
        padding: const EdgeInsets.all(20),
        children: [
          const Text(
            '已同步整理结果',
            style: TextStyle(
              fontSize: 21,
              color: green,
              fontWeight: FontWeight.bold,
            ),
          ),
          for (final e
              in entries
                  .where(
                    (e) =>
                        e['tool'] == 'note' &&
                        (data['ids'] ?? []).contains(e['id']),
                  )
                  .take(1))
            TextButton.icon(
              icon: const Icon(Icons.sticky_note_2_outlined),
              label: const Text('打开便签与整理建议'),
              onPressed: () {
                Navigator.pop(ctx);
                detail(e);
              },
            ),
          ListTile(title: Text(data['summary']?.toString() ?? '')),
          if (todos is List)
            for (final todo in todos.whereType<String>())
              ListTile(leading: const Icon(Icons.task_alt), title: Text(todo)),
        ],
      ),
    );
  }

  Future<void> toggle(Map e) async {
    try {
      await api('items/${e["id"]}', body: {'done': !e['done']}, put: true);
      await refresh();
    } catch (err) {
      failure(err);
    }
  }

  String topic = '';
  Future<void> updateNote(Map note, Map changes) async {
    try {
      await api('notes/${note["id"]}', body: changes, put: true);
      await refresh();
      if (mounted) setState(() => topic = '');
    } catch (error) {
      message('$error');
    }
  }

  Future<void> knowledge({List<String>? pair}) async {
    final fuse = pair != null;
    if (pair != null) {
      final existing = entries.where(
        (e) =>
            e['source_ids'] is List &&
            (e['source_ids'] as List).toSet().containsAll(pair),
      );
      if (existing.isNotEmpty) {
        message('这两条便签已融合');
        await detail(existing.first);
        return;
      }
    }
    String query = '', error = '';
    Map? answer;
    bool working = false;
    String? retry;
    final target = await showModalBottomSheet<String>(
      context: context,
      useSafeArea: true,
      isScrollControlled: true,
      showDragHandle: true,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, paint) {
          Future<void> run() async {
            if (working || (!fuse && query.trim().isEmpty)) return;
            FocusScope.of(ctx).unfocus();
            paint(() {
              working = true;
              error = '';
            });
            try {
              if (fuse && answer != null) {
                final saved = await api(
                  'notes/save-fusion/${answer!["id"]}',
                  body: {},
                );
                await refresh();
                if (ctx.mounted) Navigator.pop(ctx, saved['id']);
                return;
              }
              retry ??= const Uuid().v4();
              final res = await api(
                'agent/execute',
                body: {
                  'mode': fuse ? 'fuse' : 'ask',
                  'consent': true,
                  'id': retry,
                  'text': fuse ? '融合去重' : query.trim(),
                  if (fuse) 'pair': pair,
                },
              );
              answer = res;
              if (mounted) setState(() => left = res['remaining']);
            } catch (e) {
              error = e.toString().replaceFirst('Exception: ', '');
            } finally {
              if (ctx.mounted) paint(() => working = false);
            }
          }

          return FractionallySizedBox(
            heightFactor: .87,
            child: ListView(
              padding: EdgeInsets.fromLTRB(
                22,
                0,
                22,
                32 + MediaQuery.viewInsetsOf(ctx).bottom,
              ),
              children: [
                Row(
                  children: [
                    const Icon(Icons.auto_awesome, color: green),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Text(
                        fuse ? '融合与去重' : '问问我的便签',
                        style: const TextStyle(
                          fontSize: 22,
                          fontWeight: FontWeight.bold,
                        ),
                      ),
                    ),
                    IconButton(
                      onPressed: () => Navigator.pop(ctx),
                      icon: const Icon(Icons.close),
                    ),
                  ],
                ),
                const SizedBox(height: 12),
                if (fuse && answer == null)
                  for (final e in entries.where((e) => pair.contains(e['id'])))
                    Card(
                      child: Padding(
                        padding: const EdgeInsets.all(14),
                        child: Text(
                          e['body'],
                          maxLines: 4,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                    ),
                if (!fuse)
                  TextField(
                    enabled: !working,
                    onChanged: (v) => paint(() {
                      query = v;
                      retry = null;
                      answer = null;
                      error = '';
                    }),
                    maxLength: 500,
                    minLines: 2,
                    maxLines: 4,
                    decoration: const InputDecoration(
                      hintText: '上次产品评审定了什么？',
                      filled: true,
                      border: OutlineInputBorder(),
                    ),
                  ),
                if (answer == null)
                  Text(
                    fuse
                        ? '用两条便签的文字生成预览，成功计 1 次。原件保留。'
                        : '将问题与最多 6 段相关文字用于回答，成功计 1 次。',
                    style: const TextStyle(color: Colors.white70),
                  ),
                if (answer != null) ...[
                  Card(
                    color: const Color(0xff293235),
                    child: Padding(
                      padding: const EdgeInsets.all(18),
                      child: SelectableText(
                        answer!['summary'],
                        style: const TextStyle(fontSize: 17, height: 1.6),
                      ),
                    ),
                  ),
                  const SizedBox(height: 18),
                  Text(
                    fuse ? '原始便签' : '引用原文 · 点击查看',
                    style: const TextStyle(color: green),
                  ),
                  for (final r in answer!['refs'])
                    ListTile(
                      contentPadding: EdgeInsets.zero,
                      title: Text(
                        '“${r["quote"]}”',
                        maxLines: 4,
                        overflow: TextOverflow.ellipsis,
                      ),
                      trailing: const Icon(Icons.arrow_forward_ios, size: 15),
                      onTap: () => Navigator.pop(ctx, r['id']),
                    ),
                ],
                if (error.isNotEmpty)
                  Text(error, style: const TextStyle(color: orange)),
                const SizedBox(height: 18),
                if (working)
                  const LinearProgressIndicator()
                else if (answer == null || fuse)
                  FilledButton(
                    onPressed: (!fuse && query.trim().isEmpty) ? null : run,
                    child: Text(
                      fuse ? (answer == null ? '生成融合预览' : '保存为新便签') : '查找答案',
                    ),
                  ),
              ],
            ),
          );
        },
      ),
    );
    if (target != null && mounted) {
      await refresh();
      if (!mounted) return;
      final match = entries.where((e) => e['id'] == target);
      if (match.isNotEmpty) {
        await detail(match.first);
      } else {
        message('暂时无法打开来源');
      }
    }
  }

  Future<void> detail(Map e) async {
    final base = 'notes/${e["id"]}';
    final matches = api('$base/similar');
    final pinned = e['pinned'] == true;
    final action = await showModalBottomSheet<Map>(
      context: context,
      isScrollControlled: true,
      useSafeArea: true,
      showDragHandle: true,
      builder: (ctx) => FractionallySizedBox(
        heightFactor: .84,
        child: ListView(
          padding: const EdgeInsets.fromLTRB(22, 0, 22, 42),
          children: [
            Row(
              children: [
                Expanded(
                  child: Text(
                    '便签 · ${stamp(DateTime.parse(e["created"]).toLocal())}',
                  ),
                ),
                TextButton(
                  onPressed: () => Navigator.pop(ctx, {'pinned': !pinned}),
                  child: Text(pinned ? '📌 取消置顶' : '置顶'),
                ),
              ],
            ),
            if (e['source_ids'] != null)
              for (final x in entries.where(
                (x) => e['source_ids'].contains(x['id']),
              ))
                ListTile(
                  leading: const Icon(Icons.link, color: green),
                  title: Text(
                    x['body'],
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                  onTap: () => Navigator.pop(ctx, {'source': x}),
                ),
            SelectableText(
              e['body'],
              style: const TextStyle(fontSize: 19, height: 1.65),
            ),
            if (e['original'] != e['body'])
              ExpansionTile(
                title: const Text('查看原文'),
                children: [SelectableText(e['original'])],
              ),
            const Divider(height: 36),
            Text(
              e['suggestion'] == null ? '分类' : '✧ 建议归入「${e["suggestion"]}」',
              style: const TextStyle(color: green),
            ),
            Wrap(
              spacing: 7,
              children: [
                for (final t in {
                  '产品设计',
                  '会议纪要',
                  '工作项目',
                  '学习成长',
                  '生活随记',
                  if ((e['topic'] ?? '') != '') e['topic'],
                })
                  ChoiceChip(
                    label: Text(t),
                    selected: e['topic'] == t,
                    onSelected: (yes) =>
                        Navigator.pop(ctx, {'topic': yes ? t : ''}),
                  ),
              ],
            ),
            const Divider(height: 36),
            const Text(
              '相关便签',
              style: TextStyle(fontWeight: FontWeight.bold, fontSize: 18),
            ),
            ExpansionTile(
              tilePadding: EdgeInsets.zero,
              title: const Text('选择其他便签融合', style: TextStyle(color: green)),
              children: [
                for (final x in entries.where(
                  (x) => x['tool'] == 'note' && x['id'] != e['id'],
                ))
                  ListTile(
                    title: Text(
                      x['body'],
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                    ),
                    onTap: () => Navigator.pop(ctx, {'fuse': x['id']}),
                  ),
              ],
            ),
            FutureBuilder<Map>(
              future: matches,
              builder: (context, s) {
                if (s.hasError) return const Text('暂时无法查找相关便签');
                if (!s.hasData) return const LinearProgressIndicator();
                final related = entries.where(
                  (x) => s.data!['ids'].contains(x['id']),
                );
                if (related.isEmpty) return const Text('暂时没有内容相近的便签');
                return Column(
                  children: [
                    for (final x in related)
                      Card(
                        child: Padding(
                          padding: const EdgeInsets.all(16),
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Text(x['body']),
                              FilledButton.tonal(
                                onPressed: () =>
                                    Navigator.pop(ctx, {'fuse': x['id']}),
                                child: const Text('智能融合去重'),
                              ),
                              TextButton.icon(
                                icon: const Icon(Icons.call_merge),
                                label: const Text('合并为新便签 · 保留原文'),
                                onPressed: () =>
                                    Navigator.pop(ctx, {'merge': x['id']}),
                              ),
                            ],
                          ),
                        ),
                      ),
                  ],
                );
              },
            ),
          ],
        ),
      ),
    );
    if (!mounted || action == null) return;
    if (action['source'] != null) {
      await detail(action['source']);
      return;
    }
    if (action['fuse'] != null) {
      await knowledge(pair: [e['id'], action['fuse']]);
      return;
    }
    if (action.containsKey('merge')) {
      try {
        final result = await api('$base/merge/${action["merge"]}', body: {});
        await refresh();
        if (!mounted) return;
        setState(() {
          topic = '';
          category = '全部';
          search.clear();
        });
        message('已合并，原便签仍保留');
        await detail(entries.firstWhere((x) => x['id'] == result['id']));
      } catch (error) {
        message('$error');
      }
    } else {
      await updateNote(e, action);
    }
  }

  Widget sticky(Map e) {
    final pinned = e['pinned'] == true;
    final hint = e['suggestion'];
    return Card(
      key: ValueKey(e['id']),
      margin: const EdgeInsets.only(bottom: 12),
      color: pinned ? const Color(0xff403323) : const Color(0xff252629),
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(20),
        side: BorderSide(color: pinned ? green : Colors.white10),
      ),
      child: InkWell(
        borderRadius: BorderRadius.circular(20),
        onTap: () => detail(e),
        child: Padding(
          padding: const EdgeInsets.fromLTRB(18, 6, 10, 16),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                children: [
                  Expanded(
                    child: Text(
                      '${(e["topic"] ?? "") == "" ? "便签" : e["topic"]}  ·  ${stamp(DateTime.parse(e["created"]).toLocal())}',
                      style: TextStyle(
                        fontSize: 13,
                        color: pinned ? green : Colors.white60,
                      ),
                    ),
                  ),
                  IconButton(
                    tooltip: pinned ? '取消置顶' : '置顶',
                    onPressed: () => updateNote(e, {'pinned': !pinned}),
                    icon: pinned
                        ? const Text('📌')
                        : const Icon(Icons.push_pin_outlined, size: 19),
                  ),
                ],
              ),
              Text(
                e['body'],
                maxLines: 5,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(fontSize: 17, height: 1.55),
              ),
              if (hint != null)
                Padding(
                  padding: const EdgeInsets.only(top: 12, right: 8),
                  child: TextButton.icon(
                    style: TextButton.styleFrom(
                      backgroundColor: Colors.white.withValues(alpha: .05),
                      alignment: Alignment.centerLeft,
                    ),
                    onPressed: () => updateNote(e, {'topic': hint}),
                    icon: const Icon(Icons.auto_awesome, size: 16),
                    label: Text('建议归入「$hint」  ＋'),
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }

  Widget tile(Map e) {
    if (e["tool"] == "note") return sticky(e);
    final done = e['done'] == true;
    final due = e['due'] == null ? null : DateTime.parse(e['due']).toLocal();
    final card = Card(
      color: const Color(0xff26282d),
      elevation: 0,
      child: ListTile(
        contentPadding: const EdgeInsets.symmetric(horizontal: 14, vertical: 6),
        leading: Icon(
          due == null ? Icons.task_alt : Icons.alarm,
          color: orange,
        ),
        title: Text(
          e['body'],
          style: TextStyle(
            decoration: done ? TextDecoration.lineThrough : null,
          ),
        ),
        subtitle: Text(
          '${labels[e["tool"]]} · ${stamp(due ?? DateTime.parse(e["created"]).toLocal())}',
          style: TextStyle(
            color: due != null && !done && due.isBefore(DateTime.now())
                ? orange
                : null,
          ),
        ),
        trailing: Checkbox(value: done, onChanged: (_) => toggle(e)),
      ),
    );
    return Dismissible(
      key: ValueKey(e['id']),
      direction: DismissDirection.endToStart,
      background: Container(
        color: green,
        alignment: Alignment.centerRight,
        padding: const EdgeInsets.all(20),
        child: Text(done ? '恢复' : '完成', style: const TextStyle(color: paper)),
      ),
      confirmDismiss: (_) async {
        await toggle(e);
        return false;
      },
      child: card,
    );
  }

  Map? savedReview(File f) {
    try {
      return OfflineJob(f).read()?['review'] as Map?;
    } catch (_) {
      return null;
    }
  }

  Widget audio(File f) => Card(
    color: const Color(0xff26282d),
    elevation: 0,
    child: ListTile(
      title: Text(
        f.uri.pathSegments.last.contains('_')
            ? f.uri.pathSegments.last.split('_').skip(1).join('_')
            : '录音 · ${stamp(f.lastModifiedSync())}',
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
      ),
      subtitle: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: [
          Text(queueLabel(f)),
          if (savedReview(f) case final Map data)
            TextButton(
              onPressed: () => review(data),
              child: const Text('回看摘要'),
            ),
          TextButton(
            onPressed: busy || recording ? null : () => organize(f),
            child: const Text('转成文字'),
          ),
        ],
      ),
      leading: IconButton(
        icon: Icon(
          playing == f.path ? Icons.stop_circle : Icons.play_circle,
          color: orange,
        ),
        onPressed: recording
            ? null
            : () async {
                try {
                  await player.stop();
                  if (playing == f.path) {
                    setState(() => playing = '');
                    return;
                  }
                  await player.play(DeviceFileSource(f.path));
                  setState(() => playing = f.path);
                } catch (_) {
                  message('无法播放这段录音');
                }
              },
      ),
      trailing: PopupMenuButton<String>(
        enabled: processingClip != f.path && !recording,
        onSelected: (v) async {
          if (v == '自动摘要') {
            try {
              await setAutoSummary(f);
            } catch (_) {
              message('无法保存自动摘要设置');
            }
          } else if (v == '整理') {
            await organize(f);
          } else if (await confirm('删除录音', '删除后无法恢复')) {
            await player.stop();
            if (processingClip == f.path) return;
            final queued = OfflineJob(f);
            queued.disable();
            await f.delete();
            if (queued.sidecar.existsSync()) await queued.sidecar.delete();
            await scan();
          }
        },
        itemBuilder: (_) => [
          if (queueLabel(f) != '摘要已同步')
            PopupMenuItem(
              value: '自动摘要',
              child: Text(queueLabel(f) == '仅保存在本机' ? '联网后生成摘要' : '取消自动摘要'),
            ),
          PopupMenuItem(value: '整理', enabled: !busy, child: const Text('转成文字')),
          const PopupMenuItem(value: '删除', child: Text('删除录音')),
        ],
      ),
    ),
  );
  @override
  Widget build(BuildContext context) {
    final rows = entries
        .where(
          (e) =>
              (category == '全部' || labels[e['tool']] == category) &&
              (topic == '' || topic == e['topic']) &&
              "${e['original']} ${e['body']} ${e['topic']}"
                  .toString()
                  .toLowerCase()
                  .contains(search.text.toLowerCase()),
        )
        .toList();
    final due = entries.where(
      (e) =>
          e['due'] != null &&
          !e['done'] &&
          DateTime.parse(e['due']).isBefore(DateTime.now()),
    );
    return Scaffold(
      appBar: AppBar(
        title: const Row(
          children: [
            Icon(Icons.graphic_eq, color: orange),
            SizedBox(width: 8),
            Text('回响笔记', style: TextStyle(fontWeight: FontWeight.bold)),
          ],
        ),
        actions: [
          TextButton.icon(
            onPressed: () => knowledge(),
            icon: const Icon(Icons.auto_awesome, size: 16),
            label: const Text('问便签'),
          ),
          if (left != null)
            Center(
              child: Tooltip(
                message: '生成摘要和待办计 1 次，手动保存不扣',
                child: Text(
                  'AI 整理 · 剩 $left 次',
                  semanticsLabel: '今天还能使用 AI 整理 $left 次',
                ),
              ),
            ),
          const SizedBox(width: 18),
        ],
      ),
      body: SafeArea(
        child: RefreshIndicator(
          onRefresh: () async {
            await refresh();
            await scan();
          },
          child: ListView(
            key: ValueKey(page),
            keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
            physics: const AlwaysScrollableScrollPhysics(),
            padding: const EdgeInsets.all(18),
            children: [
              if (busy) const LinearProgressIndicator(),
              if (due.isNotEmpty)
                ListTile(
                  leading: const Icon(Icons.alarm, color: orange),
                  title: Text(due.first['body']),
                  onTap: () => toggle(due.first),
                ),
              if (page == 0) ...[
                const Text(
                  '此刻，想记点什么？',
                  style: TextStyle(fontSize: 26, fontWeight: FontWeight.w700),
                ),
                const SizedBox(height: 18),
                Wrap(
                  spacing: 8,
                  children: [
                    for (final e in labels.entries)
                      ChoiceChip(
                        showCheckmark: false,
                        label: Text(e.value),
                        selected: kind == e.key,
                        onSelected: busy
                            ? null
                            : (_) => setState(() => kind = e.key),
                      ),
                  ],
                ),
                if (kind == 'create_reminder')
                  TextButton.icon(
                    onPressed: chooseTime,
                    icon: const Icon(Icons.schedule),
                    label: Text(dueAt == null ? '选择提醒时间' : stamp(dueAt!)),
                  ),
                const SizedBox(height: 10),
                TextField(
                  controller: input,
                  enabled: !busy,
                  minLines: 4,
                  maxLines: 8,
                  decoration: InputDecoration(
                    filled: true,
                    fillColor: const Color(0xff26282d),
                    hintText: kind == 'note'
                        ? '写下灵感、会议重点或一段想法…'
                        : kind == 'create_todo'
                        ? '接下来要做什么？'
                        : '想提醒自己做什么？',
                    border: OutlineInputBorder(
                      borderSide: BorderSide.none,
                      borderRadius: BorderRadius.all(Radius.circular(18)),
                    ),
                  ),
                ),
                Row(
                  children: [
                    TextButton.icon(
                      onPressed: busy ? null : () => organize(),
                      icon: const Icon(Icons.subject),
                      label: const Text('整理摘要与待办'),
                    ),
                    const Spacer(),
                    FilledButton(
                      onPressed: busy ? null : submit,
                      child: Text(
                        kind == 'note'
                            ? '保存笔记'
                            : kind == 'create_todo'
                            ? '添加待办'
                            : '设置提醒',
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 12),
                Row(
                  children: [
                    Expanded(
                      child: FilledButton.icon(
                        style: FilledButton.styleFrom(
                          backgroundColor: orange,
                          foregroundColor: paper,
                          minimumSize: const Size(0, 52),
                        ),
                        onPressed: () =>
                            recording ? setState(() => page = 2) : record(),
                        icon: const Icon(Icons.mic),
                        label: Text(recording ? '返回录音' : '开始录音'),
                      ),
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: OutlinedButton.icon(
                        style: OutlinedButton.styleFrom(
                          minimumSize: const Size(0, 52),
                        ),
                        onPressed: recording || busy ? null : importAudio,
                        icon: const Icon(Icons.folder_open),
                        label: const Text('导入音频'),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 22),
                if (minutes != null)
                  Row(
                    children: [
                      TextButton.icon(
                        onPressed: busy ? null : () => review(minutes!),
                        icon: const Icon(Icons.subject),
                        label: const Text('查看上次摘要与待办'),
                      ),
                      const Spacer(),
                      IconButton(
                        tooltip: '关闭摘要',
                        onPressed: () => setState(() => minutes = null),
                        icon: const Icon(Icons.close),
                      ),
                    ],
                  ),
                Text(status.isEmpty ? '最近记录' : status),
                ...entries.take(4).map((e) => tile(e)),
              ],
              if (page == 1) ...[
                TextField(
                  controller: search,
                  onChanged: (_) => setState(() {}),
                  decoration: const InputDecoration(
                    prefixIcon: Icon(Icons.search),
                    hintText: '搜索记录',
                  ),
                ),
                Wrap(
                  spacing: 6,
                  children: [
                    for (final s in ['全部', ...labels.values])
                      ChoiceChip(
                        showCheckmark: false,
                        label: Text(s),
                        selected: category == s,
                        onSelected: (_) => setState(() {
                          category = s;
                          topic = '';
                        }),
                      ),
                  ],
                ),
                Wrap(
                  spacing: 6,
                  children: [
                    for (final t
                        in entries
                            .map((e) => e['topic'] ?? '')
                            .where((t) => t != '')
                            .toSet())
                      FilterChip(
                        label: Text(t),
                        selected: t == topic,
                        onSelected: (v) => setState(() {
                          category = '笔记';
                          topic = v ? t : '';
                        }),
                      ),
                  ],
                ),
                const SizedBox(height: 12),
                if (rows.isEmpty) const Center(child: Text('暂无匹配的记录')),
                ...rows.map((e) => tile(e)),
              ],
              if (page == 2) ...[
                if (processingClip != null)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 16),
                    child: Column(
                      children: [
                        Text(queueLabel(File(processingClip!))),
                        const LinearProgressIndicator(),
                      ],
                    ),
                  ),
                AnimatedContainer(
                  duration: const Duration(milliseconds: 350),
                  margin: const EdgeInsets.only(bottom: 20),
                  height: 102,
                  decoration: BoxDecoration(
                    borderRadius: BorderRadius.circular(24),
                    gradient: LinearGradient(
                      colors: [
                        const Color(0xff203739),
                        recording && !paused
                            ? const Color(0xff58412c)
                            : const Color(0xff242941),
                      ],
                    ),
                  ),
                  child: Row(
                    mainAxisAlignment: MainAxisAlignment.center,
                    children: [
                      for (int j = 0; j < 32; j++)
                        AnimatedContainer(
                          duration: const Duration(milliseconds: 80),
                          margin: const EdgeInsets.symmetric(horizontal: 2),
                          width: 3,
                          height: recording && !paused
                              ? 3 + (live?.levels[j] ?? 0) * 70
                              : 3.0,
                          decoration: BoxDecoration(
                            color: recording ? green : Colors.white38,
                            borderRadius: BorderRadius.circular(6),
                          ),
                        ),
                    ],
                  ),
                ),

                if (recording && live != null)
                  Card(
                    color: const Color(0xff223336),
                    child: Padding(
                      padding: const EdgeInsets.all(16),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            paused ? '已暂停' : live!.status,
                            style: const TextStyle(color: green),
                          ),
                          if (live!.transcript.isNotEmpty)
                            Text(
                              live!.transcript.length > 120
                                  ? live!.transcript.substring(
                                      live!.transcript.length - 120,
                                    )
                                  : live!.transcript,
                              style: const TextStyle(fontSize: 17, height: 1.5),
                            ),
                        ],
                      ),
                    ),
                  ),
                Center(
                  child: Text(
                    recording
                        ? (paused ? '已暂停' : '录音中')
                        : savingRecording
                        ? '正在保存录音'
                        : '轻点麦克风开始录音',
                  ),
                ),
                const Center(child: Text('单条录音最长 2 分钟')),
                const SizedBox(height: 16),
                Center(
                  child: Text(
                    '${(elapsed ~/ 60).toString().padLeft(2, "0")}:${(elapsed % 60).toString().padLeft(2, "0")}',
                    style: const TextStyle(
                      fontSize: 48,
                      fontWeight: FontWeight.w300,
                    ),
                  ),
                ),
                Center(
                  child: IconButton.filled(
                    style: IconButton.styleFrom(
                      backgroundColor: orange,
                      foregroundColor: paper,
                      fixedSize: const Size.square(84),
                    ),
                    onPressed: savingRecording || processingClip != null
                        ? null
                        : record,
                    tooltip: recording ? '结束并保存' : '开始录音',
                    icon: Icon(recording ? Icons.stop : Icons.mic, size: 38),
                  ),
                ),
                if (recording)
                  TextButton(
                    onPressed: () async {
                      if (paused) {
                        await recorder.resume();
                      } else {
                        await recorder.pause();
                      }
                      if (!mounted || !recording) return;
                      setState(() {
                        paused = !paused;
                        live?.paused = paused;
                      });
                    },
                    child: Text(paused ? '继续录音' : '暂停录音'),
                  ),
                SwitchListTile.adaptive(
                  contentPadding: EdgeInsets.zero,
                  title: const Text('保存后自动整理'),
                  subtitle: Text(
                    left == 0 ? '今日 AI 额度已用完，仍可录音与回放' : '只发送转写文字，成功用 1 次额度',
                  ),
                  value: autoOrganize,
                  onChanged: savingRecording ? null : setAutoOrganize,
                ),
                if (minutes != null)
                  TextButton.icon(
                    onPressed: () => review(minutes!),
                    icon: const Icon(Icons.subject),
                    label: const Text('查看上次摘要与待办'),
                  ),
                OutlinedButton.icon(
                  icon: const Icon(Icons.developer_board_outlined),
                  label: const Text('连接设备'),
                  onPressed: () => Navigator.of(context).push(
                    MaterialPageRoute<void>(
                      builder: (_) => DeviceStatusPage(
                        fetchStatus: () => api('device/status'),
                        device: DeviceApi(host),
                      ),
                    ),
                  ),
                ),
                const SizedBox(height: 12),
                Row(
                  children: [
                    Text('我的录音 · ${clips.length}'),
                    const Spacer(),
                    TextButton.icon(
                      onPressed: recording || busy ? null : importAudio,
                      icon: const Icon(Icons.folder_open),
                      label: const Text('导入音频'),
                    ),
                  ],
                ),
                ...clips.map((f) => audio(f)),
              ],
            ],
          ),
        ),
      ),
      bottomNavigationBar: NavigationBar(
        selectedIndex: page,
        onDestinationSelected: (i) {
          FocusScope.of(context).unfocus();
          setState(() => page = i);
        },
        destinations: const [
          NavigationDestination(icon: Icon(Icons.edit_note), label: '速记'),
          NavigationDestination(icon: Icon(Icons.inbox_outlined), label: '记录'),
          NavigationDestination(icon: Icon(Icons.graphic_eq), label: '录音'),
        ],
      ),
    );
  }
}
