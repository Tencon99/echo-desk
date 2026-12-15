import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:http/http.dart' as http;
import 'package:path_provider/path_provider.dart';

class DeviceApi {
  const DeviceApi(this.host);
  final String host;
  static const _guard = {'X-Echo-Upload': '1'};
  static const _timeout = Duration(seconds: 7);

  // 和网页订阅同一个 SSE 地址，Flutter 按行读取 data: 里的 JSON，而不是接收音频。
  Stream<Map> events() {
    final client = http.Client();
    StreamSubscription<String>? lines;
    late final StreamController<Map> out;
    out = StreamController<Map>(
      onListen: () async {
        try {
          final reply = await client
              .send(
                http.Request('GET', Uri.parse('$host/api/device/events'))
                  ..headers['Accept'] = 'text/event-stream',
              )
              .timeout(_timeout);
          if (out.isClosed) return;
          if (reply.statusCode != 200) {
            await out.close();
            return;
          }
          // 网络分片可能切断一行：先 UTF-8 解码并拼成完整行，再解析数据帧。
          lines = reply.stream
              .timeout(const Duration(seconds: 16))
              .transform(utf8.decoder)
              .transform(const LineSplitter())
              .listen(
                (line) {
                  if (!line.startsWith('data:')) return;
                  try {
                    final event = jsonDecode(line.substring(5));
                    if (event is Map) out.add(event);
                  } on FormatException {
                    // Ignore the malformed event, not the next snapshot.
                  }
                },
                onError: (Object error, StackTrace stack) {
                  if (!out.isClosed) {
                    out.addError(error, stack);
                    unawaited(out.close());
                  }
                },
                onDone: () => unawaited(out.close()),
                cancelOnError: true,
              );
        } catch (error, stack) {
          if (!out.isClosed) {
            out.addError(error, stack);
            unawaited(out.close());
          }
        }
      },
      // 页面取消订阅时同时释放 HTTP client 和行订阅。
      onCancel: () async {
        client.close();
        await lines?.cancel();
      },
    );
    return out.stream;
  }

  Future<List<Map>> list() async {
    var reply = await http
        .get(Uri.parse('$host/api/voice-notes'), headers: _guard)
        .timeout(_timeout);
    final legacy = reply.statusCode == 404;
    if (legacy) {
      reply = await http
          .get(Uri.parse('$host/api/recordings'), headers: _guard)
          .timeout(_timeout);
    }
    if (reply.statusCode != 200) throw const HttpException("无法读取语音便签");
    final data = jsonDecode(utf8.decode(reply.bodyBytes));
    if (data is! List) throw const FormatException("语音便签列表格式错误");
    return data
        .whereType<Map>()
        .map(
          (row) => legacy
              ? {
                  ...row,
                  'stage': row['summary'] == null ? 'not_processed' : 'saved',
                  'audio_available': true,
                }
              : row,
        )
        .toList(growable: false);
  }

  Future<File> audio(String id, String mime) async {
    if (!RegExp(
      r'^[\da-fA-F]{8}-(?:[\da-fA-F]{4}-){3}[\da-fA-F]{12}$',
    ).hasMatch(id)) {
      throw const FormatException('录音编号无效');
    }
    final extension = const {
      'audio/wav': 'wav',
      'audio/mpeg': 'mp3',
      'audio/mp4': 'm4a',
      'audio/x-m4a': 'm4a',
      'audio/aac': 'aac',
      'audio/flac': 'flac',
      'audio/ogg': 'ogg',
      'audio/webm': 'webm',
    }[mime];
    if (extension == null) throw const FormatException('不支持的录音格式');
    final client = http.Client();
    Directory? scratch;
    var complete = false;
    try {
      final reply = await client
          .send(
            http.Request('GET', Uri.parse('$host/api/recordings/$id/audio'))
              ..headers.addAll(_guard),
          )
          .timeout(_timeout);
      if (reply.statusCode != 200) throw const HttpException('无法读取音频');
      final cache = await getTemporaryDirectory();
      scratch = await cache.createTemp('echo-device-audio-');
      final file = File('${scratch.path}/recording.$extension');
      final sink = file.openWrite();
      var total = 0;
      try {
        await for (final data in reply.stream.timeout(_timeout)) {
          total += data.length;
          if (total > 100 * 1024 * 1024) throw const HttpException('录音过大');
          sink.add(data);
        }
        if (total == 0) throw const HttpException('音频为空');
      } finally {
        await sink.close();
      }
      complete = true;
      return file;
    } finally {
      client.close();
      if (!complete && scratch != null) await scratch.delete(recursive: true);
    }
  }
}
