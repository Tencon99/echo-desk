import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { connectAsync } from 'mqtt';
import { startDeviceMqtt } from './device-mqtt.mjs';

test('loopback MQTT transmits device and pipeline states in order, without allowing anonymous clients', async () => {
  const seen = [], errors = [];
  const m = await startDeviceMqtt(p => seen.push(p), e => errors.push(e.message));
  try {
    const states = ['ready','recording','saving','transcribing','summarizing','saved','disconnected'];
    await assert.rejects(connectAsync('mqtt://127.0.0.1:' + m.port, {
      clientId:'anonymous', reconnectPeriod:0, connectTimeout:1500,
    }), /not authorized|bad user name or password/i);
    for (const state of states) await m.publish({state,link: state === 'disconnected' ? 'disconnected' : 'connected'});
    for (let i=0;i<50&&seen.length<states.length;i++) await sleep(20);
    assert.deepEqual(seen.map(p=>p.state), states);
    assert.deepEqual(errors, []);
  } finally {await m.close();}
});
