import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:echo_desk/main.dart' as app;
import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';

class OfflinePicker extends FilePicker {
  @override
  Future<FilePickerResult?> pickFiles({
    String? dialogTitle,
    String? initialDirectory,
    FileType type = FileType.any,
    List<String>? allowedExtensions,
    Function(FilePickerStatus)? onFileLoading,
    bool allowCompression = true,
    int compressionQuality = 30,
    bool allowMultiple = false,
    bool withData = false,
    bool withReadStream = false,
    bool lockParentWindow = false,
    bool readSequential = false,
  }) async {
    final raw = Uint8List(320000 + 44);
    final b = ByteData.sublistView(raw);
    raw.setAll(0, ascii.encode('RIFF'));
    b.setUint32(4, raw.length - 8, Endian.little);
    raw.setAll(8, ascii.encode('WAVEfmt '));
    b.setUint32(16, 16, Endian.little);
    b.setUint16(20, 1, Endian.little);
    b.setUint16(22, 1, Endian.little);
    b.setUint32(24, 16000, Endian.little);
    b.setUint32(28, 32000, Endian.little);
    b.setUint16(32, 2, Endian.little);
    b.setUint16(34, 16, Endian.little);
    raw.setAll(36, ascii.encode('data'));
    b.setUint32(40, raw.length - 44, Endian.little);
    final name = 'offline-sync-${DateTime.now().microsecondsSinceEpoch}.wav';
    final f = await File(
      '${Directory.systemTemp.path}/$name',
    ).writeAsBytes(raw);
    return FilePickerResult([
      PlatformFile(name: name, path: f.path, size: raw.length),
    ]);
  }
}

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  testWidgets('录音离线缓存，恢复后 Agent 只入库一次', (tester) async {
    expect(app.host, 'http://127.0.0.1:18769');
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 18769);
    addTearDown(() => server.close(force: true));
    FilePicker.platform = OfflinePicker();
    final payloads = <Map>[], entries = <Map>[];
    bool reachable = false;
    int transcribes = 0;
    const backend = String.fromEnvironment('ECHO_TEST_BACKEND');
    final upstream = HttpClient();
    addTearDown(() => upstream.close(force: true));
    Future<Map> forward(String method, String path, [List<int>? body]) async {
      final request = await upstream.openUrl(
        method,
        Uri.parse('$backend$path'),
      );
      if (path == '/api/audio') {
        request.headers.set('X-Echo-Upload', '1');
      } else {
        request.headers.contentType = ContentType.json;
      }
      if (body != null) request.add(body);
      final result = await request.close();
      final content = jsonDecode(await utf8.decoder.bind(result).join()) as Map;
      if (result.statusCode != 200) {
        throw StateError('Upstream HTTP ${result.statusCode}');
      }
      return content;
    }

    server.listen((rq) async {
      final res = rq.response..headers.contentType = ContentType.json;
      Map data = {};
      switch (rq.uri.path) {
        case '/api/state':
          data = backend.isEmpty
              ? {'left': 10 - entries.length, 'entries': entries}
              : await forward('GET', rq.uri.path);
        case '/api/audio':
          final bytes = await rq.fold<List<int>>([], (a, b) => a..addAll(b));
          if (!reachable) {
            res.statusCode = 503;
            data = {'detail': '模拟断网'};
          } else {
            transcribes++;
            data = backend.isEmpty
                ? {'transcript': '请把样机测试加入待办'}
                : await forward('POST', rq.uri.path, bytes);
          }
        case '/api/agent/execute':
          final body = jsonDecode(await utf8.decoder.bind(rq).join()) as Map;
          payloads.add(body);
          if (backend.isNotEmpty) {
            data = await forward(
              'POST',
              rq.uri.path,
              utf8.encode(jsonEncode(body)),
            );
            if (payloads.length == 1) res.statusCode = 503;
            break;
          }
          // Success was committed, but first response was lost.
          if (entries.isEmpty) {
            entries.add({
              'id': body['id'],
              'tool': 'create_todo',
              'body': '样机测试',
              'original': '样机测试',
              'created': DateTime.now().toIso8601String(),
              'done': false,
            });
            res.statusCode = 503;
          }
          data = {
            'summary': '样机测试',
            'trace': [
              {'tool': 'create_todo'},
            ],
          };
      }
      res.write(jsonEncode(data));
      await res.close();
    });
    app.main();
    await tester.pumpAndSettle();
    await tester.tap(find.text('导入音频').first);
    await tester.pumpAndSettle();
    final row = find.ancestor(
      of: find.textContaining('offline-sync-').first,
      matching: find.byType(ListTile),
    );
    expect(row, findsOneWidget);
    await tester.tap(
      find.descendant(of: row, matching: find.byIcon(Icons.play_circle)),
    );
    await tester.pumpAndSettle();
    // A physical audio route is not guaranteed in Simulator. The recording
    // still remains available in the local list with its play control.
    expect(row, findsOneWidget);
    expect(payloads, isEmpty);
    await tester.tap(
      find.descendant(of: row, matching: find.byType(PopupMenuButton<String>)),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.text('联网后生成摘要'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('确认'));
    await tester.pumpAndSettle();
    expect(payloads, isEmpty);
    reachable = true;
    final timeout = DateTime.now().add(const Duration(seconds: 65));
    while (find.text('摘要已同步').evaluate().isEmpty &&
        DateTime.now().isBefore(timeout)) {
      await tester.pump(const Duration(seconds: 1));
      await Future<void>.delayed(const Duration(milliseconds: 300));
    }
    expect(find.text('摘要已同步'), findsWidgets);
    expect(transcribes, 1);
    expect(payloads, hasLength(2));
    expect(payloads.first, payloads.last);
    if (backend.isEmpty) {
      expect(entries, hasLength(1));
    } else {
      final state = await forward('GET', '/api/state');
      final actualEntries = state['entries'] as List;
      expect(
        actualEntries.where(
          (e) => e['tool'] == 'note' && e['body'] == '已整理样机测试',
        ),
        hasLength(1),
      );
      expect(
        actualEntries.where(
          (e) => e['tool'] == 'create_todo' && e['body'] == '样机测试',
        ),
        hasLength(1),
      );
      expect(actualEntries, hasLength(2));
      expect(state['left'], 9);
    }
  });
}
