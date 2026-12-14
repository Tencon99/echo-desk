import 'package:echo_desk/main.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('日期补齐分钟', () {
    expect(stamp(DateTime(2026, 1, 3, 9, 5)), '1月3日 09:05');
  });
}
