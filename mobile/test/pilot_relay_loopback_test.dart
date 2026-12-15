import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:echo_desk/quota_pilot.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:uuid/uuid.dart';

class _RealHttp extends HttpOverrides {}

void main() {
  final base = Platform.environment['ECHO_TEST_PILOT_LOOPBACK'];
  final admin = Platform.environment['ECHO_TEST_PILOT_ADMIN'];
  for (final zero in [false, true]) {
    testWidgets(
      zero
          ? 'real relay at zero quota stores audio with no ASR or Agent run'
          : 'real relay to Flutter UI to FastAPI stores same audio/id with one charge',
      (t) async {
        await t.binding.setSurfaceSize(const Size(800, 1200));
        addTearDown(() => t.binding.setSurfaceSize(null));
        final origin = Uri.parse(base!);
        expect(origin.host, '127.0.0.1');
        expect(origin.port, isNot(18778));
        final docs = await t.runAsync(
          () => Directory.systemTemp.createTemp('echo-mobile-pilot-test'),
        );
        final relay = await t.runAsync(
          () => HttpServer.bind(InternetAddress.loopbackIPv4, 0),
        );
        const id = '37d612b1-42e6-49f3-8002-d11e7dc221be';
        final token = 'f' * 40;
        final audio = Uint8List(16044);
        final header = ByteData.sublistView(audio);
        void tag(int offset, String s) =>
            audio.setRange(offset, offset + 4, ascii.encode(s));
        tag(0, 'RIFF');
        header.setUint32(4, audio.length - 8, Endian.little);
        tag(8, 'WAVE');
        tag(12, 'fmt ');
        header.setUint32(16, 16, Endian.little);
        header.setUint16(20, 1, Endian.little);
        header.setUint16(22, 1, Endian.little);
        header.setUint32(24, 8000, Endian.little);
        header.setUint32(28, 16000, Endian.little);
        header.setUint16(32, 2, Endian.little);
        header.setUint16(34, 16, Endian.little);
        tag(36, 'data');
        header.setUint32(40, 16000, Endian.little);
        var acked = false;
        await t.runAsync(() async {
          relay!.listen((request) async {
            if (request.headers.value('authorization') != 'Bearer $token') {
              request.response.statusCode = 401;
            } else if (request.uri.path.endsWith('/ack')) {
              final clips = await docs!.list(recursive: true).toList();
              expect(
                clips.where((f) => f.path.endsWith('$id.wav')),
                hasLength(1),
              );
              expect(
                clips.where((f) => f.path.endsWith('$id.wav.echo-job.json')),
                hasLength(1),
              );
              acked = true;
              request.response.statusCode = 204;
            } else if (request.uri.path.endsWith(id)) {
              request.response.headers.contentType = ContentType(
                'audio',
                'wav',
              );
              request.response.add(audio);
            } else {
              request.response.write(
                jsonEncode(
                  acked
                      ? []
                      : [
                          {
                            'id': id,
                            'captured': '2026-12-15T08:00:00Z',
                            'bytes': audio.length,
                          },
                        ],
                ),
              );
            }
            await request.response.close();
          });
        });
        await HttpOverrides.runWithHttpOverrides(() async {
          try {
            final jsonHeaders = {
              'Origin': origin.origin,
              'Content-Type': 'application/json',
            };
            final recovery = await t.runAsync(() async {
              final invite = await http.post(
                origin.resolve('/api/admin/pilot-invite'),
                headers: {...jsonHeaders, 'Authorization': 'Bearer $admin'},
                body: jsonEncode({'label': 'relay test'}),
              );
              expect(invite.statusCode, 200);
              final login = await http.post(
                origin.resolve('/api/pilot/redeem'),
                headers: jsonHeaders,
                body: jsonEncode({
                  'code': jsonDecode(invite.body)['code'],
                  'display_name': '模拟录音验收',
                }),
              );
              expect(login.statusCode, 200);
              if (zero) {
                final headers = {
                  ...jsonHeaders,
                  'Cookie': login.headers['set-cookie']!.split(';').first,
                };
                for (final i in List.generate(10, (i) => i)) {
                  final charge = await http.post(
                    origin.resolve('/api/agent/execute'),
                    headers: headers,
                    body: jsonEncode({
                      'id': const Uuid().v4(),
                      'text': '模拟额度占用 $i',
                    }),
                  );
                  expect(charge.statusCode, 200);
                }
              }
              return jsonDecode(login.body)['recovery_key'] as String;
            });
            await t.pumpWidget(
              MaterialApp(
                home: PilotQuotaScreen(
                  host: base,
                  documentsForTest: () async => docs!,
                ),
              ),
            );
            await t.enterText(find.byType(TextField).first, recovery!);
            await t.tap(find.text('登录'));
            Future<void> appears(String text) async {
              for (
                var i = 0;
                i < 80 && find.text(text).evaluate().isEmpty;
                i++
              ) {
                await t.runAsync(
                  () => Future<void>.delayed(const Duration(milliseconds: 75)),
                );
                await t.pump(const Duration(milliseconds: 75));
              }
              expect(find.text(text), findsOneWidget);
            }

            await appears('AI 整理 · 今天还能用 ${zero ? 0 : 10} 次');
            await t.ensureVisible(find.text('本机模拟设备'));
            await t.tap(find.widgetWithText(TextButton, '连接'));
            await t.pumpAndSettle();
            await t.enterText(
              find.widgetWithText(TextField, '本机地址'),
              'http://127.0.0.1:${relay!.port}',
            );
            await t.enterText(find.widgetWithText(TextField, '设备配对密钥'), token);
            await t.tap(find.widgetWithText(FilledButton, '连接'));
            await t.pumpAndSettle();
            if (zero) {
              await appears('录音已同步 · 等待整理');
            } else {
              await t.drag(find.byType(ListView).first, const Offset(0, 600));
              await t.pumpAndSettle();
              await appears('AI 整理 · 今天还能用 9 次');
            }
            expect(acked, isTrue);
            await t.runAsync(() async {
              final login = await http.post(
                origin.resolve('/api/pilot/login'),
                headers: jsonHeaders,
                body: jsonEncode({'recovery_key': recovery}),
              );
              final headers = {
                'Cookie': login.headers['set-cookie']!.split(';').first,
                'X-Echo-Upload': '1',
              };
              final response = await http.get(
                origin.resolve('/api/voice-notes'),
                headers: headers,
              );
              final notes = jsonDecode(response.body) as List;
              expect(notes, hasLength(1));
              expect(notes.single['id'], id);
              expect(notes.single['source'], 'simulator_relay');
              expect(notes.single['summary'], zero ? null : '模拟录音整理完成');
              if (zero) expect(notes.single['transcript'], isNull);
              final quota = await http.get(
                origin.resolve('/api/agent/quota'),
                headers: headers,
              );
              expect(jsonDecode(quota.body)['remaining'], zero ? 0 : 9);
              if (Platform.environment['ECHO_TEST_DURABLE_JOBS'] == '1') {
                final job = await http.get(
                  origin.resolve('/api/recordings/$id/processing'),
                  headers: headers,
                );
                expect(job.statusCode, zero ? 404 : 200);
                if (!zero) {
                  expect(jsonDecode(job.body)['status'], 'done');
                  expect(jsonDecode(job.body)['attempts'], 1);
                }
              }
              final stored = await http.get(
                origin.resolve('/api/recordings/$id/audio'),
                headers: {...headers, 'X-Echo-Upload': '1'},
              );
              expect(stored.bodyBytes, audio);
            });
          } finally {
            await t.pumpWidget(const SizedBox.shrink());
            await t.pump(const Duration(seconds: 150));
            await t.runAsync(() async {
              await relay!.close(force: true);
              await docs!.delete(recursive: true);
            });
          }
        }, _RealHttp());
      },
      skip:
          base == null ||
          admin == null ||
          Platform.environment['ECHO_TEST_RELAY_MOCK_PROVIDER'] != '1',
    );
  }
}
