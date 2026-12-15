import 'dart:async';
import 'dart:convert';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:echo_desk/quota_pilot_device.dart';

void main() {
  test('authenticated device events preserve order and start once', () async {
    final events = StreamController<List<int>>();
    final seen = <String>[];
    final completed = Completer<void>();
    var requests = 0;
    final updates = PilotDeviceUpdates(
      Uri.parse('https://pilot.test'),
      {'Cookie': 'test', 'X-Echo-Account': 'A'},
      (event) {
        seen.add(event['state'] as String);
        if (seen.length == 5) completed.complete();
      },
      clientFactory: () => MockClient.streaming((request, body) async {
        requests++;
        expect(request.url.path, '/api/device/events');
        expect(request.headers['cookie'], 'test');
        expect(request.headers['x-echo-account'], 'A');
        return http.StreamedResponse(
          events.stream,
          200,
          headers: {'content-type': 'text/event-stream'},
        );
      }),
    );
    updates.start();
    updates.start();
    for (final step in [
      'recording',
      'saving',
      'transcribing',
      'summarizing',
      'saved',
    ]) {
      events.add(utf8.encode('data: {"state":"$step"}\n\n'));
    }
    await completed.future.timeout(const Duration(seconds: 2));
    updates.stop();
    await events.close();
    expect(requests, 1);
    expect(seen, [
      'recording',
      'saving',
      'transcribing',
      'summarizing',
      'saved',
    ]);
  });
}
