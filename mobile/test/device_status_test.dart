import 'dart:async';
import 'package:echo_desk/device_api.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:echo_desk/device_status.dart';

void main() {
  testWidgets('renders live Wokwi state and heartbeat timeout', (tester) async {
    Map payload = {'enabled': true, 'capture': 'board', 'state': 'recording'};
    await tester.pumpWidget(
      MaterialApp(home: DeviceStatusPage(fetchStatus: () async => payload)),
    );
    await tester.pumpAndSettle();
    expect(find.text('设备已连接'), findsOneWidget);
    expect(find.textContaining('录音中'), findsOneWidget);
    expect(find.textContaining('板载演示音源'), findsOneWidget);
    payload = {
      'enabled': true,
      'capture': 'board',
      'state': 'summarizing',
      'connection': 'connected',
    };
    await tester.pump(const Duration(seconds: 2));
    await tester.pumpAndSettle();
    expect(find.textContaining('正在整理'), findsOneWidget);
    payload = {
      'enabled': true,
      'capture': 'board',
      'state': 'summarizing',
      'connection': 'stale',
    };
    await tester.tap(find.byTooltip('刷新设备状态'));
    await tester.pumpAndSettle();
    expect(find.text('设备连接中断'), findsOneWidget);
    expect(find.textContaining('正在整理'), findsOneWidget);
    expect(find.text('设备已连接'), findsNothing);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets('Mac capture points to the native recorder, not the browser', (
    tester,
  ) async {
    await tester.pumpWidget(
      MaterialApp(
        home: DeviceStatusPage(
          fetchStatus: () async => {
            'enabled': true,
            'capture': 'mac',
            'state': 'mic_required',
            'connection': 'connected',
          },
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.textContaining('Mac 录音助手启用麦克风'), findsOneWidget);
    expect(find.textContaining('由 Mac 采集声音'), findsOneWidget);
    expect(find.textContaining('板载演示音源'), findsNothing);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets('does not claim connection on network failure', (tester) async {
    await tester.pumpWidget(
      MaterialApp(
        home: DeviceStatusPage(
          fetchStatus: () async => throw StateError('offline'),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('无法连接服务'), findsOneWidget);
    expect(find.text('设备已连接'), findsNothing);
    await tester.pumpWidget(const SizedBox.shrink());
  });
  testWidgets(
    'live state refreshes results and closes into a safe poll fallback',
    (tester) async {
      final device = FixtureDevice();
      addTearDown(device.signal.close);
      const connected = {
        'enabled': true,
        'connection': 'connected',
        'capture': 'board',
      };
      var status = {...connected, 'state': 'ready'};
      await tester.pumpWidget(
        MaterialApp(
          home: DeviceStatusPage(
            fetchStatus: () async => status,
            device: device,
          ),
        ),
      );
      await tester.pumpAndSettle();
      device.signal.add({...connected, 'state': 'recording', 'revision': 1});
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('device-status-live')), findsOneWidget);
      device.clips = [
        {
          'id': 'isolated',
          'captured': '2026-12-15T00:00:00+08:00',
          'transcript': 'isolated sample transcript',
          'summary': 'isolated sample summary',
        },
      ];
      device.signal.add({...connected, 'state': 'saved', 'revision': 2});
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));
      await tester.pumpAndSettle();
      final item = find.byKey(const ValueKey<dynamic>('isolated'));
      expect(item, findsOneWidget);
      await tester.ensureVisible(item);
      await tester.tap(item);
      await tester.pumpAndSettle();
      expect(find.text('isolated sample summary'), findsOneWidget);
      status = {...connected, 'state': 'transcribing'};
      device.signal.addError(StateError('offline'));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('device-status-live')), findsNothing);
      expect(find.byKey(const ValueKey('device-status')), findsOneWidget);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );
  testWidgets('one voice note survives stage changes and delayed rows', (
    tester,
  ) async {
    final device = FixtureDevice();
    addTearDown(device.signal.close);
    const clip = '99998888-7777-6666-5555-444433332222';
    const signal = {
      'enabled': true,
      'connection': 'connected',
      'capture': 'board',
      'recording_id': clip,
      'captured': '2026-12-15T00:00:00+08:00',
    };
    await tester.pumpWidget(
      MaterialApp(
        home: DeviceStatusPage(fetchStatus: () async => signal, device: device),
      ),
    );
    Future<void> publish(String phase, int revision) async {
      device.signal.add({...signal, 'state': phase, 'revision': revision});
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 200));
    }

    final card = find.byKey(const ValueKey<dynamic>(clip));
    await publish('saving', 1);
    expect(card, findsOneWidget);
    expect(
      find.descendant(
        of: card,
        matching: find.textContaining("\u6b63\u5728\u4e0a\u4f20"),
      ),
      findsOneWidget,
    );
    expect(
      find.descendant(
        of: card,
        matching: find.byTooltip("\u64ad\u653e\u8bed\u97f3\u4fbf\u7b7e"),
      ),
      findsNothing,
    );
    await tester.tap(card);
    await tester.pump(const Duration(milliseconds: 300));
    final stale = {
      'id': clip,
      'captured': signal['captured'],
      'stage': 'saving',
      'mime': 'audio/wav',
      'audio_available': true,
    };
    device.clips = [stale];
    await publish('transcribing', 2);
    expect(card, findsOneWidget);
    expect(
      find.descendant(
        of: card,
        matching: find.textContaining("\u6b63\u5728\u8f6c\u5199"),
      ),
      findsOneWidget,
    );
    expect(
      find.descendant(
        of: card,
        matching: find.byTooltip("\u64ad\u653e\u8bed\u97f3\u4fbf\u7b7e"),
      ),
      findsOneWidget,
    );
    await publish('summarizing', 3);
    expect(card, findsOneWidget);
    expect(
      find.descendant(
        of: card,
        matching: find.textContaining("\u6b63\u5728\u6574\u7406"),
      ),
      findsOneWidget,
    );
    device.clips = [
      {
        ...stale,
        'stage': 'saved',
        'transcript': 'voice transcript',
        'summary': 'voice summary',
        'todos': ['voice todo'],
      },
    ];
    await publish('saved', 4);
    expect(card, findsOneWidget);
    expect(find.text('voice summary'), findsOneWidget);
    expect(find.text('voice todo'), findsOneWidget);
    expect(find.text('voice transcript'), findsOneWidget);
    expect(find.byIcon(Icons.check_box_outline_blank), findsOneWidget);
    await tester.pumpWidget(const SizedBox.shrink());
  });
}

class FixtureDevice extends DeviceApi {
  FixtureDevice() : super('http://not-used.test');
  final signal = StreamController<Map>();
  List<Map> clips = [];
  @override
  Stream<Map> events() => signal.stream;
  @override
  Future<List<Map>> list() async => clips;
}
