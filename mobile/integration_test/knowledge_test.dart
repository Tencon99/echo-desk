import 'dart:typed_data';
import 'dart:async';
import 'package:echo_desk/main.dart' as app;
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:http/http.dart' as http;
import 'package:record/record.dart';
import 'package:uuid/uuid.dart';

Future<Uint8List> fixture(String path) =>
    http.readBytes(Uri.parse('http://127.0.0.1:18791/$path'));

class Sample implements AudioRecorder {
  bool paused = false;
  @override
  Future<bool> hasPermission() async => true;
  @override
  Future<void> pause() async {
    paused = true;
  }

  @override
  Future<void> resume() async {
    paused = false;
  }

  @override
  Future<String?> stop() async => null;
  @override
  Future<void> dispose() async {}
  @override
  Future<Stream<Uint8List>> startStream(RecordConfig config) async {
    final bytes = await fixture('sample');
    return Stream.periodic(const Duration(milliseconds: 80), (i) {
      final start = i * 2560 % bytes.length;
      return Uint8List.fromList(
        [...bytes, ...bytes].sublist(start, start + 2560),
      );
    }).where((_) => !paused);
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  testWidgets('历史问答、引用、融合与实时录音', (t) async {
    expect(app.host, 'http://127.0.0.1:8766');
    const a = '星桥项目评审通过，林悦负责周五交付设计稿。';
    const b = '星桥项目评审通过，周五由林悦交付设计稿，陈晨负责验收。';
    final state = await app.api('state');
    for (final text in [a, b]) {
      if (!state['entries'].any((e) => e['body'] == text)) {
        await app.api(
          'run',
          body: {'id': const Uuid().v4(), 'kind': 'note', 'text': text},
        );
      }
    }
    Future<void> wait(Finder f) async {
      for (int i = 0; i < 300 && f.evaluate().isEmpty; i++) {
        await t.pump(const Duration(milliseconds: 250));
      }
      expect(f, findsWidgets);
      await t.pump(const Duration(milliseconds: 500));
    }

    Future<void> tap(String label) async {
      final f = find.text(label).first;
      await wait(f);
      await t.ensureVisible(f);
      await t.tap(f);
      await t.pump(const Duration(milliseconds: 600));
    }

    await t.pumpWidget(app.Desk(testRecorder: Sample()));
    await t.pumpAndSettle();
    await tap('问便签');
    await t.enterText(find.byType(TextField).last, '星桥项目的设计稿由谁交付？什么时候交付？');
    await tap('查找答案');
    await wait(find.text('引用原文 · 点击查看'));
    await fixture('answer');
    await t.tap(find.textContaining('“').first);
    await wait(find.text('相关便签'));
    await fixture('source');
    await tap('智能融合去重');
    await tap('生成融合预览');
    await wait(find.text('保存为新便签'));
    await fixture('preview');
    await tap('保存为新便签');
    await wait(find.byIcon(Icons.link));
    await fixture('saved');
    await t.binding.handlePopRoute();
    await t.pumpAndSettle();
    await tap('开始录音');
    await wait(find.text('边录边转'));
    await fixture('live');
    await tap('暂停录音');
    await fixture('pause');
    await tap('继续录音');
    await t.pumpWidget(const SizedBox.shrink());
    await t.pumpAndSettle();
  });
}
