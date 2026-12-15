import 'dart:async';
import 'dart:convert';
import 'package:http/http.dart' as http;

/// 设备事件只在前台订阅；网络中断时读取一次快照，再重连。
class PilotDeviceUpdates {
  PilotDeviceUpdates(
    this.base,
    this.headers,
    this.onUpdate, {
    http.Client Function()? clientFactory,
    this.retryDelay = const Duration(seconds: 5),
  }) : clientFactory = clientFactory ?? http.Client.new;
  final Uri base;
  final Map<String, String> headers;
  final void Function(Map<String, dynamic>) onUpdate;
  final http.Client Function() clientFactory;
  final Duration retryDelay;
  http.Client? _client;
  int _generation = 0;

  void start() {
    if (_client != null) return;
    unawaited(_listen(++_generation));
  }

  void stop() {
    _generation++;
    _client?.close();
    _client = null;
  }

  void _read(String raw, int generation) {
    if (generation != _generation) return;
    try {
      final data = jsonDecode(raw);
      if (data is Map<String, dynamic>) onUpdate(data);
    } on FormatException {
      // A malformed event should not block later updates.
    }
  }

  Future<void> _listen(int generation) async {
    while (_generation == generation) {
      final client = _client = clientFactory();
      try {
        final r = await client
            .send(
              http.Request('GET', base.resolve('/api/device/events'))
                ..followRedirects = false
                ..headers.addAll({...headers, 'Accept': 'text/event-stream'}),
            )
            .timeout(const Duration(seconds: 7));
        if (r.statusCode == 200 &&
            (r.headers['content-type'] ?? '').startsWith('text/event-stream')) {
          await for (final line
              in r.stream
                  .timeout(const Duration(seconds: 35))
                  .transform(utf8.decoder)
                  .transform(const LineSplitter())) {
            if (_generation != generation) return;
            if (line.startsWith('data:')) _read(line.substring(5), generation);
          }
        }
      } catch (_) {
        // A new client below guarantees the interrupted stream is closed.
      } finally {
        client.close();
      }
      if (_generation != generation) return;
      final snapshotClient = _client = clientFactory();
      try {
        final response = await snapshotClient
            .send(
              http.Request('GET', base.resolve('/api/device/status'))
                ..followRedirects = false
                ..headers.addAll(headers),
            )
            .timeout(const Duration(seconds: 7));
        if (response.statusCode == 200) {
          final result = await http.Response.fromStream(
            response,
          ).timeout(const Duration(seconds: 7));
          _read(result.body, generation);
        }
      } catch (_) {
      } finally {
        snapshotClient.close();
      }
      await Future<void>.delayed(retryDelay);
    }
  }
}
