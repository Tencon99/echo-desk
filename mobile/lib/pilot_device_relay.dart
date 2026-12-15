import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:http/http.dart' as http;

import 'pilot_capture.dart';

/// Wokwi 的本机验证通道。不是蓝牙，也不把配对密钥发送到云端。
class PilotDeviceRelay {
  PilotDeviceRelay(this.base, this.token) {
    if (base.scheme != 'http' ||
        base.host != '127.0.0.1' ||
        !base.hasPort ||
        base.userInfo.isNotEmpty ||
        (base.path.isNotEmpty && base.path != '/') ||
        base.hasQuery ||
        base.hasFragment ||
        !RegExp(r'^[A-Za-z0-9_-]{32,128}$').hasMatch(token)) {
      throw const FormatException('请填写模拟器本机配对地址和密钥');
    }
  }

  final Uri base;
  final String token;
  static const maxWav = 2 * 1024 * 1024;
  static final _uuid = RegExp(
    r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
  );

  Future<http.Response> _request(String method, String path, int limit) async {
    final client = http.Client();
    try {
      final response = await client
          .send(
            http.Request(method, base.resolve('/device/v1/recordings$path'))
              ..followRedirects = false
              ..headers['Authorization'] = 'Bearer $token',
          )
          .timeout(const Duration(seconds: 5));
      if ((response.contentLength ?? 0) > limit) {
        throw const FormatException('模拟器返回的录音超出大小限制');
      }
      final data = BytesBuilder(copy: false);
      await for (final chunk in response.stream.timeout(
        const Duration(seconds: 5),
      )) {
        if (data.length + chunk.length > limit) {
          throw const FormatException('模拟器返回的录音超出大小限制');
        }
        data.add(chunk);
      }
      return http.Response.bytes(
        data.takeBytes(),
        response.statusCode,
        headers: response.headers,
      );
    } finally {
      client.close();
    }
  }

  Future<int> collect(
    Directory directory, {
    required bool Function() active,
  }) async {
    if (!active()) return 0;
    final reply = await _request('GET', '', 32 * 1024);
    if (reply.statusCode != 200) throw const FormatException('无法连接模拟器');
    final List<Object?> rows = jsonDecode(reply.body) as List<Object?>;
    if (!active()) return 0;
    var received = 0;
    for (final raw in rows.take(16)) {
      if (!active()) break;
      if (raw is! Map) continue;
      final id = raw['id'];
      final timestamp = raw['captured'];
      final size = raw['bytes'];
      if (id is! String ||
          !_uuid.hasMatch(id) ||
          timestamp is! String ||
          size is! int ||
          size <= 44 ||
          size > maxWav)
        continue;
      final time = DateTime.tryParse(timestamp);
      if (time == null) continue;
      await directory.create(recursive: true);
      final file = File('${directory.path}/$id.wav');
      final item = PilotCapture(file);
      if (!file.existsSync() || item.status == null) {
        final audio = await _request('GET', '/$id', maxWav);
        if (!active()) break;
        final data = audio.bodyBytes;
        if (audio.statusCode != 200 ||
            data.length != size ||
            ascii.decode(data.sublist(0, 4), allowInvalid: true) != 'RIFF' ||
            ascii.decode(data.sublist(8, 12), allowInvalid: true) != 'WAVE') {
          throw const FormatException('模拟器录音损坏，未确认接收');
        }
        if (!file.existsSync()) {
          final partial = await File(
            '${file.path}.part',
          ).writeAsBytes(data, flush: true);
          await partial.setLastModified(time.toUtc());
          await partial.rename(file.path);
        } else {
          final existing = await file.readAsBytes();
          if (existing.length != data.length ||
              Iterable<int>.generate(
                data.length,
              ).any((i) => data[i] != existing[i])) {
            throw const FormatException('本机已有不同内容的录音，未确认接收');
          }
        }
        item.job.enable(id, source: 'simulator_relay');
        received++;
      }
      // Cloud upload is independent. ACK follows a durably written WAV and sidecar.
      if (!active() || item.source != 'simulator_relay') break;
      final ack = await _request('POST', '/$id/ack', 4096);
      if (ack.statusCode != 204) throw const FormatException('暂时无法确认接收');
    }
    return received;
  }
}
