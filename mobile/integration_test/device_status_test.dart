import 'dart:io';

import 'package:echo_desk/main.dart' as app;
import 'package:echo_desk/device_api.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';

void main() {
  final binding = IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  testWidgets('录音页进入设备入口并读取 Echo Desk 服务', (tester) async {
    final response = await app.api('device/status');
    expect(response['capture'], 'board');
    app.main();
    await tester.pumpAndSettle();
    await tester.tap(find.text('录音').last);
    await tester.pumpAndSettle();
    await tester.ensureVisible(find.text('连接设备'));
    await tester.tap(find.text('连接设备'));
    await tester.pumpAndSettle();
    expect(find.textContaining('板载演示音源'), findsOneWidget);
    await File(
      '/tmp/echo-ios-device-ready.png',
    ).writeAsBytes(await binding.takeScreenshot('echo-ios-device-ready'));
    final records = await DeviceApi(app.host).list();
    final known = records.firstWhere(
      (row) =>
          row['transcript'] is String &&
          row['summary'] is String &&
          (row['transcript'] as String).contains('产品评审通过') &&
          (row['summary'] as String).contains('核对样机'),
    );
    final tile = find.byKey(ValueKey(known['id']));
    await tester.ensureVisible(tile);
    await tester.tap(tile);
    await tester.pumpAndSettle();
    final transcript = find.text(known['transcript'] as String);
    final summary = find.text(known['summary'] as String);
    expect(transcript, findsOneWidget);
    expect(summary, findsOneWidget);
    final play = find.descendant(of: tile, matching: find.byTooltip('播放语音便签'));
    await tester.ensureVisible(play);
    await tester.tap(play);
    for (var i = 0; i < 35 && find.byTooltip('停止回放').evaluate().isEmpty; i++) {
      await tester.pump(const Duration(milliseconds: 100));
      await Future<void>.delayed(const Duration(milliseconds: 100));
    }
    expect(find.byTooltip('停止回放'), findsOneWidget);
    final bytes = await binding.takeScreenshot('echo-ios-wokwi-device');
    await File('/tmp/echo-ios-wokwi-device.png').writeAsBytes(bytes);
  });
}
