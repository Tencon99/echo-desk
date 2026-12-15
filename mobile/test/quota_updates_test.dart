import 'dart:async';
import 'dart:convert';

import 'package:echo_desk/quota_updates.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

void main() {
  test('pushes grant and reset without duplicate SSE or timer', () async {
    final stream = StreamController<List<int>>();
    final seen = <int>[];
    var calls = 0;
    final updates = QuotaUpdates(
      'http://test',
      seen.add,
      clientFactory: () => MockClient.streaming((request, _) async {
        calls++;
        expect(request.url.path, '/api/agent/quota/events');
        return http.StreamedResponse(
          stream.stream,
          200,
          headers: {'content-type': 'text/event-stream'},
        );
      }),
    );
    updates.start();
    updates.start();
    await Future<void>.delayed(Duration.zero);
    for (final remaining in [10, 15, 10]) {
      stream.add(utf8.encode('data: {"remaining":$remaining}\n\n'));
    }
    await Future<void>.delayed(Duration.zero);
    expect(seen, [10, 15, 10]);
    expect(calls, 1);
    updates.stop();
    stream.add(utf8.encode('data: {"remaining":99}\n\n'));
    await stream.close();
    expect(seen, [10, 15, 10]);
  });

  test('falls back to quota snapshot on old server', () async {
    final done = Completer<int>();
    final paths = <String>[];
    final updates = QuotaUpdates(
      'http://test',
      done.complete,
      retryDelay: const Duration(milliseconds: 10),
      headers: {'Cookie': 'echo_pilot_session=test'},
      clientFactory: () => MockClient((request) async {
        expect(request.headers['Cookie'], 'echo_pilot_session=test');
        paths.add(request.url.path);
        return request.url.path.endsWith('/events')
            ? http.Response('', 404)
            : http.Response('{"remaining":7}', 200);
      }),
    );
    updates.start();
    expect(await done.future, 7);
    updates.stop();
    expect(paths, ['/api/agent/quota/events', '/api/agent/quota']);
  });
}
