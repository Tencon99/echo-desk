import 'dart:convert';
import 'dart:io';

import 'package:echo_desk/quota_pilot.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:uuid/uuid.dart';

class _UseRealSockets extends HttpOverrides {}

/// Opt-in live test. Use only a fresh loopback pilot with throwaway data.
void main() {
  final base = Platform.environment['ECHO_TEST_PILOT_LOOPBACK'];
  final token = Platform.environment['ECHO_TEST_PILOT_ADMIN'];
  testWidgets(
    'loopback login, quota push, device recording delete and no-charge note',
    (tester) async {
      final root = Uri.parse(base!);
      expect(root.host, '127.0.0.1');
      expect(root.port, isNot(18778));
      await tester.binding.setSurfaceSize(const Size(800, 1200));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      final docs = await tester.runAsync(
        () => Directory.systemTemp.createTemp('echo-pilot-loopback'),
      );
      addTearDown(() => docs!.delete(recursive: true));
      await HttpOverrides.runWithHttpOverrides(() async {
        Future<http.Response> post(
          String path,
          Map<String, Object> body, {
          String? account,
          bool admin = false,
        }) {
          return http
              .post(
                root.resolve(path),
                headers: {
                  'Content-Type': 'application/json',
                  'Origin': root.origin,
                  if (admin) 'Authorization': 'Bearer $token',
                  if (account != null) 'X-Echo-Account': account,
                },
                body: jsonEncode(body),
              )
              .timeout(const Duration(seconds: 5));
        }

        final identity = await tester.runAsync(() async {
          final invite = await post('/api/admin/pilot-invite', {
            'label': '移动端验收',
          }, admin: true);
          expect(invite.statusCode, 200);
          final redeemed = await post('/api/pilot/redeem', {
            'code': jsonDecode(invite.body)['code'] as String,
            'display_name': '移动端验收账号',
          });
          expect(redeemed.statusCode, 200);
          return jsonDecode(redeemed.body) as Map<String, dynamic>;
        });
        expect(identity, isNotNull);
        final account = identity!['id'] as String;
        final key = identity['recovery_key'] as String;
        await tester.pumpWidget(
          MaterialApp(
            home: PilotQuotaScreen(
              host: base,
              documentsForTest: () async => docs!,
            ),
          ),
        );
        await tester.enterText(find.byType(TextField).first, key);
        await tester.tap(find.text('登录'));

        Future<void> appears(String text) async {
          for (var i = 0; i < 40 && find.text(text).evaluate().isEmpty; i++) {
            await tester.runAsync(
              () => Future<void>.delayed(const Duration(milliseconds: 100)),
            );
            await tester.pump(const Duration(milliseconds: 100));
          }
          expect(find.text(text), findsOneWidget);
        }

        await appears('AI 整理 · 今天还能用 10 次');
        for (final grant in [true, false]) {
          await tester.runAsync(() async {
            final result = await post(
              '/api/admin/agent-quota',
              {
                'id': const Uuid().v4(),
                'action': grant ? 'grant' : 'reset',
                if (grant) 'amount': 5,
                'reason': '实时推送验收',
              },
              account: account,
              admin: true,
            );
            expect(result.statusCode, 200);
          });
          await appears('AI 整理 · 今天还能用 ${grant ? 15 : 10} 次');
        }

        final deviceId = const Uuid().v4();
        final softwareId = const Uuid().v4();
        final credentials = await tester.runAsync(() async {
          final login = await post('/api/pilot/login', {'recovery_key': key});
          final cookie = login.headers['set-cookie']!.split(';').first;
          final session = {
            'Cookie': cookie,
            'Origin': root.origin,
            'X-Echo-Account': account,
          };
          final bind = await http.post(
            root.resolve('/api/pilot/device-token'),
            headers: {...session, 'Content-Type': 'application/json'},
            body: jsonEncode({'capture': 'board'}),
          );
          expect(bind.statusCode, 201);
          final bridge = {
            'X-Echo-Device-Key': jsonDecode(bind.body)['token'] as String,
          };
          final captured = DateTime.now().toUtc().toIso8601String();
          Future<void> event(String stage) async {
            final status = await http.post(
              root.resolve('/api/device/status'),
              headers: {...bridge, 'Content-Type': 'application/json'},
              body: jsonEncode({
                'state': stage,
                'recording_id': deviceId,
                'captured': captured,
              }),
            );
            expect(status.statusCode, 200);
          }

          Future<void> audio(String id, Map<String, String> headers) async {
            final uri = root
                .resolve('/api/recordings/$id')
                .replace(queryParameters: {'captured': captured});
            final upload = await http.put(
              uri,
              headers: {
                ...headers,
                'Content-Type': 'audio/wav',
                'X-Echo-Upload': '1',
              },
              body: utf8.encode('audio fixture for metadata-only Flutter test'),
            );
            expect(upload.statusCode, 200);
          }

          await event('saving');
          await audio(deviceId, bridge);
          await audio(softwareId, session);
          await event('saved');
          return {...session, 'X-Echo-Upload': '1'};
        });
        await appears('在线 · 1 条设备录音');
        final devicePanel = find.text('设备');
        await tester.tap(devicePanel);
        await tester.pumpAndSettle();
        final deviceCard = find.byKey(ValueKey('device-row-$deviceId'));
        await tester.ensureVisible(deviceCard);
        await tester.tap(deviceCard);
        await tester.pumpAndSettle();
        expect(
          find.byKey(ValueKey('device-recording-details-$deviceId')),
          findsOneWidget,
        );
        await tester.tap(deviceCard);
        await tester.pumpAndSettle();
        expect(
          find.byKey(ValueKey('device-recording-details-$deviceId')),
          findsNothing,
        );
        await tester.tap(deviceCard);
        await tester.pumpAndSettle();
        final delete = find.byKey(ValueKey('delete-$deviceId'));
        await tester.ensureVisible(delete);
        await tester.tap(delete);
        await tester.pumpAndSettle();
        await appears('删除设备录音？');
        await tester.tap(find.text('取消'));
        await tester.pumpAndSettle();
        expect(delete, findsOneWidget);
        await tester.tap(delete);
        await tester.pumpAndSettle();
        await tester.tap(find.text('确认删除'));
        await tester.pumpAndSettle();
        await appears('在线 · 0 条设备录音');
        await tester.runAsync(() async {
          final audio = await http.get(
            root.resolve('/api/recordings/$deviceId/audio'),
            headers: credentials,
          );
          final software = await http.get(
            root.resolve('/api/recordings/$softwareId/audio'),
            headers: credentials,
          );
          expect(audio.statusCode, 404);
          expect(software.statusCode, 200);
        });
        await tester.ensureVisible(devicePanel);
        await tester.tap(devicePanel);
        await tester.pumpAndSettle();

        final input = find.byType(TextField).first;
        await tester.scrollUntilVisible(
          input,
          120,
          scrollable: find.byType(Scrollable).first,
        );
        await tester.enterText(input, '真实服务连接验收便签');
        final save = find.text('保存便签');
        await tester.ensureVisible(save);
        await tester.tap(save, warnIfMissed: false);
        await tester.pump();
        await tester.testTextInput.receiveAction(TextInputAction.done);
        for (
          var i = 0;
          i < 40 &&
              find.widgetWithText(ListTile, '真实服务连接验收便签').evaluate().isEmpty;
          i++
        ) {
          await tester.runAsync(
            () => Future<void>.delayed(const Duration(milliseconds: 100)),
          );
          await tester.pump(const Duration(milliseconds: 100));
        }
        expect(find.widgetWithText(ListTile, '真实服务连接验收便签'), findsOneWidget);

        await tester.runAsync(() async {
          final login = await post('/api/pilot/login', {'recovery_key': key});
          expect(login.statusCode, 200);
          final cookie = login.headers['set-cookie']!.split(';').first;
          final quota = await http
              .get(
                root.resolve('/api/agent/quota'),
                headers: {'Cookie': cookie, 'X-Echo-Account': account},
              )
              .timeout(const Duration(seconds: 5));
          expect(quota.statusCode, 200);
          expect(jsonDecode(quota.body)['remaining'], 10);
        });

        await tester.pumpWidget(const SizedBox.shrink());
        await tester.pump(const Duration(seconds: 40));
        await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 100)),
        );
      }, _UseRealSockets());
    },
    skip: base == null || token == null,
  );
}
