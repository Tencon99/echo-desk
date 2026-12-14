import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'package:audioplayers/audioplayers.dart';
import 'package:flutter/material.dart';
import 'package:http/http.dart' as http;
import 'package:path_provider/path_provider.dart';
import 'package:record/record.dart';
import 'package:uuid/uuid.dart';

const green = Color(0xff214b3b),
    orange = Color(0xffbc4b25),
    paper = Color(0xfff7f6f0);
void main() => runApp(const Desk());

class Desk extends StatelessWidget {
  const Desk({super.key});
  @override
  Widget build(BuildContext context) => MaterialApp(
    debugShowCheckedModeBanner: false,
    title: '回响笔记',
    theme: ThemeData(
      colorScheme: ColorScheme.fromSeed(seedColor: green, primary: green),
      scaffoldBackgroundColor: paper,
      appBarTheme: const AppBarTheme(backgroundColor: paper),
      useMaterial3: true,
    ),
    home: const Home(),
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
  const Home({super.key});
  @override
  State<Home> createState() => _HomeState();
}

class _HomeState extends State<Home> {
  final input = TextEditingController(), search = TextEditingController();
  final recorder = AudioRecorder(), player = AudioPlayer();
  int page = 0;
  String category = '全部',
      status = '',
      playing = '',
      last = '',
      requestId = '',
      task = '';
  List entries = [], clips = [];
  int? left;
  bool recording = false, paused = false, busy = false, changing = false;
  int elapsed = 0;
  late Timer timer;
  @override
  void initState() {
    super.initState();
    refresh();
    scan();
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
    timer.cancel();
    input.dispose();
    search.dispose();
    recorder.dispose();
    player.dispose();
    super.dispose();
  }

  Future<void> refresh() async {
    try {
      final data = await api('state');
      if (mounted) {
        setState(() {
          entries = data['entries'];
          left = data['left'];
        });
      }
    } catch (_) {
      if (mounted) setState(() => left = null);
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
        : '无法连接服务，请检查本机连接',
  );
  Future<void> scan() async {
    final dir = await getApplicationDocumentsDirectory();
    final files =
        dir
            .listSync()
            .whereType<File>()
            .where((f) => f.path.endsWith('.wav'))
            .toList()
          ..sort((a, b) => b.path.compareTo(a.path));
    if (mounted) setState(() => clips = files);
  }

  Future<void> record() async {
    if (changing) return;
    changing = true;
    try {
      if (recording) {
        await recorder.stop();
        setState(() {
          recording = false;
          paused = false;
        });
        await scan();
        return;
      }
      if (!await recorder.hasPermission()) {
        message('请允许麦克风访问');
        return;
      }
      await player.stop();
      final dir = await getApplicationDocumentsDirectory();
      await recorder.start(
        const RecordConfig(
          encoder: AudioEncoder.wav,
          sampleRate: 16000,
          numChannels: 1,
        ),
        path: '${dir.path}/${DateTime.now().millisecondsSinceEpoch}.wav',
      );
      if (mounted) {
        setState(() {
          recording = true;
          elapsed = 0;
          playing = '';
          page = 2;
        });
      }
    } catch (_) {
      message('无法操作录音，请检查麦克风权限');
    } finally {
      changing = false;
    }
  }

  void fill(String s) {
    setState(() {
      page = 0;
      input.text = s;
      status = '';
    });
  }

  Future<void> submit() async {
    final text = input.text.trim();
    if (text.isEmpty || busy) return;
    FocusScope.of(context).unfocus();
    setState(() => busy = true);
    if (last != text) {
      requestId = const Uuid().v4();
      last = text;
    }
    try {
      final data = await api('run', body: {'text': text, 'id': requestId});
      await refresh();
      if (!mounted) return;
      final tool = data['tool'];
      setState(() {
        input.clear();
        last = '';
        category = tool == 'get_todos' ? '待办' : '全部';
        search.text = tool == 'search_notes' ? data['body'] : '';
        status = '${labels[tool] ?? "查询"} · $tool · ${data["ids"].length} 条';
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
    if (task.isEmpty &&
        !await confirm(
          '整理会议内容',
          file == null ? '将输入内容发送至阿里云，可能产生费用。' : '在 Mac 本机转写并填入速记，原录音保留在手机。',
        )) {
      return;
    }
    setState(() => busy = true);
    try {
      Map data = task.isEmpty
          ? await api(
              file == null ? 'organize' : 'audio',
              body: {'text': input.text.trim()},
              file: file,
            )
          : {'task': task};
      if (file != null && data['transcript'] != null) {
        if (mounted) fill(data['transcript']);
        return;
      }
      for (int n = 0; data['task'] != null; n++) {
        task = data['task'];
        if (n == 120) {
          message('稍后可继续查询');
          return;
        }
        await Future.delayed(const Duration(seconds: 5));
        if (!mounted) return;
        data = await api('organize/$task');
      }
      task = '';
      if (!mounted) return;
      await showModalBottomSheet(
        context: context,
        showDragHandle: true,
        useSafeArea: true,
        builder: (ctx) => ListView(
          padding: const EdgeInsets.all(20),
          children: [
            const Text('会议摘要 · 轻点填入后保存'),
            ListTile(
              title: Text(data['summary']),
              onTap: () {
                Navigator.pop(ctx);
                fill('记录 ${data["summary"]}');
              },
            ),
            for (final t in data['todos'])
              ListTile(
                leading: const Icon(Icons.add_task),
                title: Text(t),
                onTap: () {
                  Navigator.pop(ctx);
                  fill('添加待办 $t');
                },
              ),
          ],
        ),
      );
    } catch (e) {
      failure(e);
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  Future<void> toggle(Map e) async {
    try {
      await api('items/${e["id"]}', body: {'done': !e['done']}, put: true);
      await refresh();
    } catch (err) {
      failure(err);
    }
  }

  Widget tile(Map e) {
    final note = e['tool'] == 'note', done = e['done'] == true;
    final due = e['due'] == null ? null : DateTime.parse(e['due']).toLocal();
    final card = Card(
      color: Colors.white,
      elevation: 0,
      child: ListTile(
        contentPadding: const EdgeInsets.symmetric(horizontal: 14, vertical: 6),
        leading: Icon(
          note
              ? Icons.notes_rounded
              : due == null
              ? Icons.task_alt
              : Icons.alarm,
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
        trailing: note
            ? null
            : Checkbox(value: done, onChanged: (_) => toggle(e)),
      ),
    );
    return note
        ? card
        : Dismissible(
            key: ValueKey(e['id']),
            direction: DismissDirection.endToStart,
            background: Container(
              color: green,
              alignment: Alignment.centerRight,
              padding: const EdgeInsets.all(20),
              child: Text(
                done ? '恢复' : '完成',
                style: const TextStyle(color: Colors.white),
              ),
            ),
            confirmDismiss: (_) async {
              await toggle(e);
              return false;
            },
            child: card,
          );
  }

  Widget audio(File f) => Card(
    color: Colors.white,
    elevation: 0,
    child: ListTile(
      title: Text(stamp(f.lastModifiedSync())),
      subtitle: Text('WAV · ${(f.lengthSync() / 1024).round()} KB'),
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
        onSelected: (v) async {
          if (v == '整理') {
            await organize(f);
          } else if (await confirm('删除录音', '删除后无法恢复')) {
            await player.stop();
            await f.delete();
            await scan();
          }
        },
        itemBuilder: (_) => [
          PopupMenuItem(
            value: '整理',
            enabled: !busy && task.isEmpty,
            child: const Text('本机转写'),
          ),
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
              e['original'].toString().toLowerCase().contains(
                search.text.toLowerCase(),
              ),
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
          Text(left == null ? '离线模式' : '今日剩余 $left 次'),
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
              if (task.isNotEmpty && !busy)
                Row(
                  children: [
                    TextButton(
                      onPressed: () => organize(),
                      child: const Text('继续查询'),
                    ),
                    TextButton(
                      onPressed: () => setState(() => task = ''),
                      child: const Text('放弃查询'),
                    ),
                  ],
                ),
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
                TextField(
                  controller: input,
                  enabled: !busy,
                  minLines: 4,
                  maxLines: 8,
                  decoration: const InputDecoration(
                    filled: true,
                    fillColor: Colors.white,
                    hintText: '写想法，或输入「明天9点提醒我开会」',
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
                      child: const Text('执行'),
                    ),
                  ],
                ),
                Wrap(
                  spacing: 8,
                  children: [
                    for (final s in ['记录', '添加待办', '明天9点提醒我'])
                      ActionChip(
                        label: Text(s),
                        onPressed: () => fill('$s ${input.text}'),
                      ),
                  ],
                ),
                const SizedBox(height: 20),
                FilledButton.icon(
                  style: FilledButton.styleFrom(
                    backgroundColor: orange,
                    minimumSize: const Size.fromHeight(54),
                  ),
                  onPressed: () =>
                      recording ? setState(() => page = 2) : record(),
                  icon: const Icon(Icons.mic),
                  label: Text(recording ? '返回录音' : '离线录音'),
                ),
                const SizedBox(height: 22),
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
                        onSelected: (_) => setState(() => category = s),
                      ),
                  ],
                ),
                if (rows.isEmpty) const Center(child: Text('暂无匹配的记录')),
                ...rows.map((e) => tile(e)),
              ],
              if (page == 2) ...[
                const Center(child: Text('本机录音 · 无需网络')),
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
                      fixedSize: const Size.square(84),
                    ),
                    onPressed: record,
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
                      setState(() => paused = !paused);
                    },
                    child: Text(paused ? '继续录音' : '暂停录音'),
                  ),
                const SizedBox(height: 22),
                Text('已保存 · ${clips.length} 段'),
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
