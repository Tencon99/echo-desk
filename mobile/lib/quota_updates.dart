import 'dart:async';
import 'dart:convert';

import 'package:http/http.dart' as http;

/// One foreground stream. A short, bounded-backoff polling path covers old
/// servers and networks that buffer or interrupt event streams.
class QuotaUpdates {
  QuotaUpdates(
    this.base,
    this.onQuota, {
    http.Client Function()? clientFactory,
    this.headers = const {},
    this.onUnlimited,
    this.retryDelay = const Duration(seconds: 5),
  }) : clientFactory = clientFactory ?? (() => http.Client());
  final String base;
  final void Function(int) onQuota;
  final void Function(bool)? onUnlimited;
  final http.Client Function() clientFactory;
  final Duration retryDelay;
  final Map<String, String> headers;
  http.Client? _client;
  int _generation = 0;

  void start() {
    if (_client != null) return;
    final client = _client = clientFactory();
    unawaited(_listen(client, ++_generation));
  }

  void stop() {
    ++_generation;
    _client?.close();
    _client = null;
  }

  void _publish(String json, int token) {
    if (token != _generation) return;
    try {
      final item = jsonDecode(json);
      final value = item is Map ? item['remaining'] : null;
      if (item is Map &&
          item['plan'] == 'pro' &&
          item.containsKey('remaining') &&
          value == null) {
        onUnlimited?.call(true);
      } else if (value is int && value >= 0) {
        onUnlimited?.call(false);
        onQuota(value);
      }
    } on FormatException {
      // A malformed event cannot prevent future snapshots.
    }
  }

  Future<void> _listen(http.Client client, int token) async {
    final url = Uri.parse('$base/api/agent/quota');
    while (token == _generation) {
      try {
        final response = await client
            .send(
              http.Request('GET', Uri.parse('$url/events'))
                ..followRedirects = false
                ..headers.addAll({...headers, 'Accept': 'text/event-stream'}),
            )
            .timeout(const Duration(seconds: 7));
        if (token != _generation) return;
        if (response.statusCode == 200 &&
            (response.headers['content-type'] ?? '').startsWith(
              'text/event-stream',
            )) {
          await for (final line
              in response.stream
                  .timeout(const Duration(seconds: 35))
                  .transform(utf8.decoder)
                  .transform(const LineSplitter())) {
            if (token != _generation) return;
            if (line.startsWith('data:')) _publish(line.substring(5), token);
          }
        } else {
          await response.stream.drain<void>().timeout(
            const Duration(seconds: 7),
          );
        }
      } catch (_) {
        // Fall back to a snapshot and retry the stream after the delay.
      }
      if (token != _generation) return;
      try {
        final snapStream = await client
            .send(
              http.Request('GET', url)
                ..followRedirects = false
                ..headers.addAll(headers),
            )
            .timeout(const Duration(seconds: 7));
        final snapshot = await http.Response.fromStream(
          snapStream,
        ).timeout(const Duration(seconds: 7));
        if (snapshot.statusCode == 200) _publish(snapshot.body, token);
      } catch (_) {}
      await Future<void>.delayed(retryDelay);
    }
  }
}
