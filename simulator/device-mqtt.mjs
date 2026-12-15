import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:net';
import { once } from 'node:events';

// 这是 Mac 本机的状态通道：只传心跳/处理状态的小包，不传音频或网页事件。
export const statusTopic = 'echo-desk/demo/wokwi-esp32/status';

// 建立仅供本机使用的发布/订阅对，返回 publish、close 和分配的端口。
export async function startDeviceMqtt(onStatus, onError = () => {}) {
  const [{Aedes}, {connectAsync}] = await Promise.all([
    import('aedes'), import('mqtt')
  ]);
  const broker = new Aedes({ connectTimeout: 3000, maxClientsIdLength: 64 });
  const credentials = new Map(['bridge','server'].map(role => [role, Buffer.from(randomBytes(32).toString('hex'))]));
  broker.authenticate = (client, username, password, done) => {
    const expected = credentials.get(username);
    done(null, Boolean(client.id === username && expected && password?.length === expected.length && timingSafeEqual(password, expected)));
  };
  // 发布侧只准桥接身份向设备主题发小包；禁用 retain 避免重启后出现假在线。
  broker.authorizePublish = (client, packet, done) => done(
    client?.id === 'bridge' && packet.topic === statusTopic && packet.payload.length <= 200 && !packet.retain
      ? null : Error('Device MQTT publish not allowed'));
  broker.authorizeSubscribe = (client, subscription, done) => done(null,
    client.id === 'server' && subscription.topic === statusTopic ? subscription : null);
  broker.on('error', onError);
  broker.on('clientError', () => {});
  let closing = false, publisher, receiver, delivery = Promise.resolve();
  broker.on('connectionError', () => {});
  const server = createServer(broker.handle);
  const close = async () => {
    if (closing) return;
    closing = true;
    // No retained status: an old online signal cannot survive the process.
    await Promise.allSettled([receiver?.endAsync(true), publisher?.endAsync(true)]);
    await delivery;
    await new Promise(resolve => broker.close(resolve));
    if (server.listening) await new Promise(resolve => server.close(resolve));
  };
  try {
    await broker.listen();
    const listening = once(server, 'listening');
    // 只监听回环地址，由系统分配端口；模拟板和用户端不直接连这个 broker。
    server.listen(0, '127.0.0.1');
    await listening;
    const url = 'mqtt://127.0.0.1:' + server.address().port;
    const open = role => connectAsync(url, {
      clientId: role, username: role, password: credentials.get(role),
      clean: true, reconnectPeriod: 0, connectTimeout: 3000, protocolVersion: 4,
    });
    receiver = await open('server');
    receiver.on('error', onError);
    receiver.on('message', (topic, payload) => {
      if (closing || topic !== statusTopic) return;
      // 顺序转交状态，避免后到的异步请求比前一个更早完成。
      delivery = delivery.then(async () => await onStatus(JSON.parse(payload.toString('utf8')))).catch(onError);
    });
    const [subscription] = await receiver.subscribeAsync(statusTopic, { qos: 1 });
    if (subscription?.qos !== 1) throw Error('设备 MQTT 状态订阅未就绪');
    publisher = await open('bridge');
    publisher.on('error', onError);
    return {
      publish: async status => await publisher.publishAsync(statusTopic, JSON.stringify(status), {qos: 1, retain: false}),
      close, port: server.address().port,
    };
  } catch (e) {
    await close();
    throw e;
  }
}
