import 'dart:convert';
import 'dart:io';
import "dart:typed_data";

import 'package:echo_desk/main.dart' as app;
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:path_provider/path_provider.dart';
import 'package:record/record.dart';

// Drives the actual record/stop UI without using the owner's microphone.
class FixtureRecorder implements AudioRecorder {
  @override
  Future<bool> hasPermission() async => true;
  @override
  Future<Stream<Uint8List>> startStream(RecordConfig config) async =>
      Stream.value(
        Uint8List(
          const bool.fromEnvironment('ECHO_TEST_QUOTA_ZERO') ? 96000 : 32000,
        ),
      );
  @override
  Future<String?> stop() async => null;

  @override
  Future<void> pause() async {}
  @override
  Future<void> resume() async {}
  @override
  Future<void> dispose() async {}
  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

void main() {
  final binding = IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  const noQuota = bool.fromEnvironment('ECHO_TEST_QUOTA_ZERO');
  testWidgets(noQuota ? '没有额度仍可本地录音与回放' : '联网保存录音默认整理，查看结果与剩余次数', (
    tester,
  ) async {
    expect(app.host, 'http://127.0.0.1:18777');
    final folder = await getApplicationDocumentsDirectory();
    final existing = folder.listSync().map((f) => f.path).toSet();
    final config = File('${folder.path}/echo-record-auto');
    final value = await config.exists() ? await config.readAsString() : null;
    if (value != null) await config.delete();
    addTearDown(() async {
      if (value != null) await config.writeAsString(value);
      for (final f in folder.listSync().whereType<File>()) {
        if (!existing.contains(f.path) &&
            (f.path.endsWith('.wav') || f.path.endsWith('.wav.echo-job.json')))
          await f.delete();
      }
    });
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 18777);
    addTearDown(() => server.close(force: true));
    final recorder = FixtureRecorder();
    var uploads = 0, calls = 0, left = noQuota ? 0 : 10;
    server.listen((req) async {
      final res = req.response..headers.contentType = ContentType.json;
      Map<String, dynamic> out;
      switch (req.uri.path) {
        case '/api/agent/quota':
          out = {'remaining': left};
        case '/api/audio':
          final bytes = await req.fold<List<int>>([], (a, b) => a..addAll(b));
          if (bytes.length != 32044) {
            res.statusCode = 422;
            out = {'detail': '未收到测试音频'};
            break;
          }
          uploads++;
          out = {'transcript': '请在明天确认样机。'};
        case '/api/agent/execute':
          final body = jsonDecode(await utf8.decoder.bind(req).join());
          if (body['text'] != '请在明天确认样机。') {
            res.statusCode = 400;
            out = {'detail': '转写不符'};
            break;
          }
          calls++;
          left--;
          out = {
            'summary': '明天确认样机',
            'todos': ['确认样机'],
            'remaining': left,
          };
        default:
          out = {'left': left, 'entries': []};
      }
      res.write(jsonEncode(out));
      await res.close();
    });
    await tester.pumpWidget(app.Desk(testRecorder: recorder));
    await tester.pumpAndSettle();
    await tester.tap(find.text('开始录音').first);
    await tester.pumpAndSettle();
    expect(find.text('保存后自动整理'), findsOneWidget);
    expect(find.byTooltip('结束并保存'), findsOneWidget);
    await tester.tap(find.byTooltip('结束并保存'));
    if (noQuota) {
      for (
        var i = 0;
        i < 40 && find.byIcon(Icons.play_circle).evaluate().isEmpty;
        i++
      ) {
        await tester.pump(const Duration(milliseconds: 200));
        await Future<void>.delayed(const Duration(milliseconds: 100));
      }
      expect(find.text('今日 AI 额度已用完，仍可录音与回放'), findsOneWidget);
      expect(find.text('录音已保存'), findsOneWidget);
      expect(uploads, 0);
      expect(calls, 0);
      final play = find.byIcon(Icons.play_circle).first;
      await tester.ensureVisible(play);
      await tester.tap(play);
      for (
        var i = 0;
        i < 30 && find.byIcon(Icons.stop_circle).evaluate().isEmpty;
        i++
      ) {
        await tester.pump(const Duration(milliseconds: 75));
        await Future<void>.delayed(const Duration(milliseconds: 75));
      }
      expect(find.text('无法播放这段录音'), findsNothing);
      expect(find.byIcon(Icons.stop_circle), findsOneWidget);
      final recorded = folder.listSync().whereType<File>().singleWhere(
        (f) => !existing.contains(f.path) && f.path.endsWith('.wav'),
      );
      expect(await recorded.length(), 96044);
      final bytes = await binding.takeScreenshot('echo-ios-no-quota');
      final path = const String.fromEnvironment('ECHO_TEST_SCREENSHOT');
      if (path.isNotEmpty) await File(path).writeAsBytes(bytes);
      return;
    }
    for (var i = 0; i < 60 && find.text('摘要已同步').evaluate().isEmpty; i++) {
      await tester.pump(const Duration(milliseconds: 300));
      await Future<void>.delayed(const Duration(milliseconds: 100));
    }
    expect(uploads, 1);
    expect(calls, 1);
    expect(find.text('摘要已同步'), findsOneWidget);
    expect(find.text('剩 9 次'), findsOneWidget);
    await tester.tap(find.text('查看上次摘要与待办').first);
    await tester.pumpAndSettle();
    expect(find.text('明天确认样机'), findsOneWidget);
    expect(find.text('确认样机'), findsOneWidget);
    final bytes = await binding.takeScreenshot('echo-ios-online-automation');
    final path = const String.fromEnvironment('ECHO_TEST_SCREENSHOT');
    if (path.isNotEmpty) await File(path).writeAsBytes(bytes);
    await tester.pumpAndSettle();
  });
}
