import 'package:echo_desk/main.dart' as app;
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:uuid/uuid.dart';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  testWidgets('便签置顶和合并保留原文', (tester) async {
    expect(app.host, 'http://127.0.0.1:8766');
    const first = '面试学习计划周一', second = '面试学习计划周二';
    for (final body in [first, second]) {
      await app.api(
        'run',
        body: {'id': const Uuid().v4(), 'kind': 'note', 'text': body},
      );
    }
    app.main();
    await tester.pumpAndSettle();
    await tester.tap(find.text('记录').last);
    await tester.pumpAndSettle();
    await tester.tap(find.text(second).first);
    await tester.pumpAndSettle();
    await tester.tap(find.text('置顶').first);
    await tester.pumpAndSettle();
    await tester.pump(const Duration(seconds: 1));
    expect(
      (await app.api(
        'state',
      ))['entries'].firstWhere((e) => e['body'] == second)['pinned'],
      true,
    );
    await tester.tap(find.text(second).first);
    await tester.pumpAndSettle();
    await tester.tap(find.text('合并为新便签 · 保留原文').first);
    await tester.pumpAndSettle();
    await tester.pump(const Duration(seconds: 1));
    final entries = (await app.api('state'))['entries'];
    expect(entries.any((e) => e['body'] == '$first\n\n$second'), true);
    expect(entries.any((e) => e['body'] == first), true);
  });
}
