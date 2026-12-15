import 'dart:io';

import 'package:echo_desk/main.dart' as app;
import 'package:echo_desk/device_api.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';

void main() {
  final binding = IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  testWidgets('真实 Wokwi → iPhone：事件订阅与新录音入列表', (tester) async {
    final backend = DeviceApi(app.host);
    final original = (await backend.list()).map((row) => row['id']).toSet();
    app.main();
    await tester.pumpAndSettle();
    await tester.tap(find.text('录音').last);
    await tester.pumpAndSettle();
    await tester.ensureVisible(find.text('连接设备'));
    await tester.tap(find.text('连接设备'));
    for (
      var i = 0;
      i < 30 &&
          find.byKey(const ValueKey('device-status-live')).evaluate().isEmpty;
      i++
    ) {
      await tester.pump(const Duration(milliseconds: 100));
      await Future<void>.delayed(const Duration(milliseconds: 100));
    }
    expect(find.byKey(const ValueKey('device-status-live')), findsOneWidget);
    await File(
      '/tmp/echo-ios-live-ready',
    ).writeAsString(DateTime.now().toIso8601String());
    final observed = <String>{};
    Map? record;
    String? uploadingId;
    for (var i = 0; i < 480 && record == null; i++) {
      await tester.pump(const Duration(milliseconds: 120));
      await Future<void>.delayed(const Duration(milliseconds: 120));
      for (final label in ['录音中', '正在上传', '正在转写', '正在整理', '已同步']) {
        if (find.textContaining(label).evaluate().isEmpty) continue;
        if (observed.add(label) && label == '录音中') {
          await File('/tmp/echo-ios-live-recording.png').writeAsBytes(
            await binding.takeScreenshot('echo-ios-live-recording'),
          );
        }
      }
      if (uploadingId == null && observed.contains("正在上传")) {
        final live = await app.api('device/status');
        final id = live['recording_id'];
        if (id is String && !original.contains(id)) {
          final card = find.byKey(ValueKey(live['recording_id']));
          if (card.evaluate().length == 1 &&
              find
                  .descendant(of: card, matching: find.textContaining("正在上传"))
                  .evaluate()
                  .isNotEmpty) {
            uploadingId = id;
            await File('/tmp/echo-ios-voice-note-uploading.png').writeAsBytes(
              await binding.takeScreenshot('echo-ios-voice-note-uploading'),
            );
          }
        }
      }
      if (i % 12 == 0) {
        final fresh = (await backend.list()).where(
          (r) => !original.contains(r['id']) && r['summary'] is String,
        );
        if (fresh.isNotEmpty) record = fresh.first;
      }
    }
    expect(record, isNotNull, reason: '未收到新的板端录音；观测到：$observed');
    expect(observed, contains('录音中'));
    final row = record!;
    expect(
      uploadingId,
      row['id'],
      reason: 'The same voice-note card must be visible during upload.',
    );
    final tile = find.byKey(ValueKey(row['id']));
    await tester.pumpAndSettle();
    expect(tile, findsOneWidget);
    await tester.ensureVisible(tile);
    await tester.tap(tile);
    await tester.pumpAndSettle();
    expect(find.text(row['transcript'] as String), findsWidgets);
    expect(find.text(row['summary'] as String), findsWidgets);
    final play = find.descendant(of: tile, matching: find.byTooltip('播放语音便签'));
    await tester.tap(play);
    for (var i = 0; i < 40 && find.byTooltip('停止回放').evaluate().isEmpty; i++) {
      await tester.pump(const Duration(milliseconds: 100));
      await Future<void>.delayed(const Duration(milliseconds: 100));
    }
    expect(find.byTooltip('停止回放'), findsOneWidget);
    await File(
      '/tmp/echo-ios-live-result.png',
    ).writeAsBytes(await binding.takeScreenshot('echo-ios-live-result'));
    debugPrint('Visible device stages: $observed');
    debugPrint('Successful board recording id: ${row['id']}');
  }, timeout: const Timeout(Duration(minutes: 3)));
}
