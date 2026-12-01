import { jest } from '@jest/globals';
import * as child_process from 'child_process';
import * as path from 'path';
import * as nodeDataChannel from '../../src/lib/index';
import { RTCDataChannel } from '../../src/polyfill/index';

// Node runs at most 999 callbacks of a thread-safe function before it moves on to the next one, so
// this many messages need several passes.
const MESSAGE_COUNT = 3000;
// The close callback has already run when this message is handled, but there are still some left.
const MESSAGE_IN_LATER_PASS = 1500;

type HandlerOrder = 'onMessage first' | 'onClosed first';

interface Pair {
  senderPeer: nodeDataChannel.PeerConnection;
  receiverPeer: nodeDataChannel.PeerConnection;
  sender: nodeDataChannel.DataChannel;
  receiver: nodeDataChannel.DataChannel;
}

// Keeps the peers and channels from being garbage collected
const pairs: Pair[] = [];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 10000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out');
    await sleep(5);
  }
}

async function connect(): Promise<Pair> {
  const config = { iceServers: [], bindAddress: '127.0.0.1' };
  const senderPeer = new nodeDataChannel.PeerConnection('Sender', config);
  const receiverPeer = new nodeDataChannel.PeerConnection('Receiver', config);

  senderPeer.onLocalDescription((sdp, type) => receiverPeer.setRemoteDescription(sdp, type));
  senderPeer.onLocalCandidate((candidate, mid) => receiverPeer.addRemoteCandidate(candidate, mid));
  receiverPeer.onLocalDescription((sdp, type) => senderPeer.setRemoteDescription(sdp, type));
  receiverPeer.onLocalCandidate((candidate, mid) => senderPeer.addRemoteCandidate(candidate, mid));

  let receiver: nodeDataChannel.DataChannel | null = null;
  receiverPeer.onDataChannel((dc) => (receiver = dc));
  const sender = senderPeer.createDataChannel('test');

  await waitFor(() => sender.isOpen() && receiver !== null && receiver.isOpen());

  const pair = { senderPeer, receiverPeer, sender, receiver };
  pairs.push(pair);
  return pair;
}

function expectedMessages(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `${i}`);
}

// Queue the messages and the remote close while nothing can run on the event loop. Must not be
// called from a message handler, as that one would keep handling messages as they arrive.
function sendAndCloseWhileBlocked({ sender, receiver }: Pair, count: number): void {
  const blocker = new Int32Array(new SharedArrayBuffer(4));

  for (const message of expectedMessages(count)) sender.sendMessage(message);
  sender.close();

  const deadline = Date.now() + 10000;
  while (receiver.isOpen()) {
    if (Date.now() > deadline) throw new Error('The channel was not closed');
    Atomics.wait(blocker, 0, 0, 5);
  }
  // isOpen() changes just before the close callback is called
  Atomics.wait(blocker, 0, 0, 100);
}

// Connect, record what the receiver gets, and check that it is working before the test starts
async function connectAndRecord(
  order: HandlerOrder,
  onMessage: (pair: Pair, message: string, events: string[]) => void = () => {},
): Promise<{ pair: Pair; events: string[] }> {
  const pair = await connect();
  const events: string[] = [];

  const setOnMessage = (): void =>
    pair.receiver.onMessage((message) => {
      events.push(message as string);
      onMessage(pair, message as string, events);
    });
  const setOnClosed = (): void => pair.receiver.onClosed(() => events.push('closed'));

  if (order === 'onMessage first') {
    setOnMessage();
    setOnClosed();
  } else {
    setOnClosed();
    setOnMessage();
  }

  pair.sender.sendMessage('ready');
  await waitFor(() => events.length === 1);
  expect(events.splice(0)).toEqual(['ready']);

  // Leave the current callback
  await sleep(0);
  return { pair, events };
}

// Wait for onClosed, and then some more in case something is called after it
async function waitForClosed(events: string[], name = 'closed'): Promise<void> {
  await waitFor(() => events.includes(name));
  await sleep(50);
}

function runInChild(
  script: string,
  args: string[] = [],
): Promise<{ code: number | null; signal: string | null; stdout: string; stderr: string }> {
  const bindingPath = path.resolve(__dirname, '../../build/Release/node_datachannel.node');
  const setup = `
    const ndc = require(${JSON.stringify(bindingPath)});
    const COUNT = ${MESSAGE_COUNT};
    const MESSAGE_IN_LATER_PASS = ${MESSAGE_IN_LATER_PASS};
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const block = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    const config = { iceServers: [], bindAddress: '127.0.0.1' };
    const a = new ndc.PeerConnection('a', config);
    const b = new ndc.PeerConnection('b', config);
    a.onLocalDescription((sdp, type) => b.setRemoteDescription(sdp, type));
    a.onLocalCandidate((candidate, mid) => b.addRemoteCandidate(candidate, mid));
    b.onLocalDescription((sdp, type) => a.setRemoteDescription(sdp, type));
    b.onLocalCandidate((candidate, mid) => a.addRemoteCandidate(candidate, mid));
    let receiver;
    b.onDataChannel((dc) => (receiver = dc));
    const sender = a.createDataChannel('test');
    // Without these handlers, the peers and the sender keep the process running
    a.onStateChange(() => {});
    b.onStateChange(() => {});
    sender.onClosed(() => {});
    const connected = async () => {
      while (!sender.isOpen() || !receiver || !receiver.isOpen()) await sleep(5);
    };
    const sendAndCloseWhileBlocked = (count = COUNT) => {
      for (let i = 0; i < count; i++) sender.sendMessage(String(i));
      sender.close();
      while (receiver.isOpen()) block(5);
      block(100);
    };
  `;

  return new Promise((resolve) => {
    const proc = child_process.spawn(process.execPath, [...args, '-e', setup + script], {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15000,
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => (stdout += d.toString()));
    proc.stderr.on('data', (d) => (stderr += d.toString()));
    proc.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

describe('DataChannel closed by the remote peer', () => {
  jest.setTimeout(20000);

  afterEach(() => {
    for (const { senderPeer, receiverPeer } of pairs) {
      senderPeer.close();
      receiverPeer.close();
    }
  });

  afterAll(() => {
    nodeDataChannel.cleanup();
  });

  test.each<HandlerOrder>(['onMessage first', 'onClosed first'])(
    'delivers all queued messages in order before onClosed (%s)',
    async (order) => {
      const { pair, events } = await connectAndRecord(order);

      sendAndCloseWhileBlocked(pair, MESSAGE_COUNT);
      await waitForClosed(events);

      expect(events).toEqual([...expectedMessages(MESSAGE_COUNT), 'closed']);
      expect(() => pair.receiver.getLabel()).toThrow('destroyed channel');
    },
  );

  test('delivers a few queued messages before the polyfill closes', async () => {
    const pair = await connect();
    const events: string[] = [];
    const channel = new RTCDataChannel(pair.receiver);
    channel.onmessage = (e): number => events.push(e.data);
    channel.onclosing = (): number => events.push('closing');
    channel.onclose = (): number => events.push('close');

    pair.sender.sendMessage('ready');
    await waitFor(() => events.length === 1);
    await sleep(0);

    sendAndCloseWhileBlocked(pair, 20);
    await waitForClosed(events, 'close');

    expect(events).toEqual(['ready', ...expectedMessages(20), 'closing', 'close']);
  });

  test('calls onClosed once without an onMessage handler', async () => {
    const pair = await connect();
    const onClosed = jest.fn();
    pair.receiver.onClosed(onClosed);

    sendAndCloseWhileBlocked(pair, 20);
    await waitFor(() => onClosed.mock.calls.length > 0);
    await sleep(50);

    expect(onClosed).toHaveBeenCalledTimes(1);
  });

  test('calls onClosed once on both sides after a local close()', async () => {
    const { pair, events } = await connectAndRecord('onMessage first');
    const onClosed = jest.fn();
    pair.sender.onMessage(() => {});
    pair.sender.onClosed(onClosed);

    pair.sender.close();
    await waitForClosed(events);

    expect(events).toEqual(['closed']);
    expect(onClosed).toHaveBeenCalledTimes(1);
  });

  test('onClosed is not delayed when there are no messages queued', async () => {
    const { pair, events } = await connectAndRecord('onMessage first');
    pair.receiverPeer.onStateChange((state) => events.push(`peer ${state}`));

    // Both callbacks are queued before the event loop runs again. The close of the channel is queued
    // first and its handlers were set first, so onClosed comes first.
    sendAndCloseWhileBlocked(pair, 0);
    pair.receiverPeer.close();
    await waitForClosed(events, 'peer closed');

    expect(events).toEqual(['closed', 'peer closed']);
  });

  describe('with messages still queued', () => {
    const receivedBefore = [...expectedMessages(MESSAGE_IN_LATER_PASS), `${MESSAGE_IN_LATER_PASS}`];

    async function run(
      action: (pair: Pair, events: string[]) => void,
    ): Promise<{ pair: Pair; events: string[] }> {
      const result = await connectAndRecord('onMessage first', (pair, message, events) => {
        if (message === `${MESSAGE_IN_LATER_PASS}`) action(pair, events);
      });
      sendAndCloseWhileBlocked(result.pair, MESSAGE_COUNT);
      await waitForClosed(result.events);
      return result;
    }

    test('close() drops them and calls onClosed once', async () => {
      const { events } = await run(({ receiver }) => {
        receiver.close();
        receiver.close();
      });

      expect(events).toEqual([...receivedBefore, 'closed']);
    });

    test('a new onMessage handler drops them and onClosed is called once', async () => {
      const { events } = await run(({ receiver }, events) => {
        receiver.onMessage(() => events.push('new handler'));
        receiver.onMessage(() => events.push('newer handler'));
      });

      expect(events).toEqual([...receivedBefore, 'closed']);
    });

    test('a new onMessage handler followed by close() calls onClosed once', async () => {
      const { events } = await run(({ receiver }, events) => {
        receiver.onMessage(() => events.push('new handler'));
        receiver.close();
      });

      expect(events).toEqual([...receivedBefore, 'closed']);
    });

    test('a new onClosed handler is called instead of the old one', async () => {
      const { events } = await run(({ receiver }, events) => {
        receiver.onClosed(() => events.push('dropped'));
        receiver.onClosed(() => events.push('replaced', 'closed'));
      });

      expect(events).toEqual([...expectedMessages(MESSAGE_COUNT), 'replaced', 'closed']);
    });

    test('invalid handlers change nothing', async () => {
      const errors: string[] = [];
      const { events } = await run(({ receiver }) => {
        for (const set of [
          (): void => receiver.onMessage(null),
          (): void => receiver.onClosed(null),
        ]) {
          try {
            set();
          } catch (error) {
            errors.push(error.message);
          }
        }
      });

      expect(errors).toEqual(['Function expected', 'Function expected']);
      expect(events).toEqual([...expectedMessages(MESSAGE_COUNT), 'closed']);
    });

    test('closing the peer connection calls onClosed once, after them', async () => {
      const { events } = await run(({ receiverPeer }) => receiverPeer.close());

      expect(events).toEqual([...expectedMessages(MESSAGE_COUNT), 'closed']);
    });
  });

  test('an onClosed handler set after the last message is called instead of the old one', async () => {
    // onClosed was set first here, so the event loop has already passed it when the last message
    // queues the callback. It runs in the next iteration, after the setImmediate() callback.
    const { pair, events } = await connectAndRecord(
      'onClosed first',
      ({ receiver }, message, events) => {
        if (message !== `${MESSAGE_COUNT - 1}`) return;
        setImmediate(() => {
          receiver.onClosed(() => events.push('dropped'));
          receiver.onClosed(() => events.push('replaced', 'closed'));
        });
      },
    );

    sendAndCloseWhileBlocked(pair, MESSAGE_COUNT);
    await waitForClosed(events);

    expect(events).toEqual([...expectedMessages(MESSAGE_COUNT), 'replaced', 'closed']);
  });

  test('changing handlers and closing in onClosed does not call it again', async () => {
    const pair = await connect();
    const events: string[] = [];
    pair.receiver.onMessage((message) => events.push(message as string));
    pair.receiver.onClosed(() => {
      events.push('closed');
      pair.receiver.onMessage(() => events.push('new message handler'));
      pair.receiver.onClosed(() => events.push('new closed handler'));
      pair.receiver.close();
    });

    sendAndCloseWhileBlocked(pair, MESSAGE_COUNT);
    await waitForClosed(events);

    expect(events).toEqual([...expectedMessages(MESSAGE_COUNT), 'closed']);
  });

  test('closing the polyfill connection and then the channel closes it once', async () => {
    const pair = await connect();
    const events: string[] = [];
    const channel = new RTCDataChannel(pair.receiver);
    channel.onclosing = (): number => events.push('closing');
    channel.onclose = (): number => events.push('close');
    channel.onmessage = (e): void => {
      events.push(e.data);
      if (e.data !== `${MESSAGE_IN_LATER_PASS}`) return;
      channel.onmessage = null;
      pair.receiverPeer.close();
      channel.close();
    };

    sendAndCloseWhileBlocked(pair, MESSAGE_COUNT);
    await waitForClosed(events, 'close');

    expect(events).toEqual([
      ...expectedMessages(MESSAGE_IN_LATER_PASS),
      `${MESSAGE_IN_LATER_PASS}`,
      'close',
    ]);
  });

  test('destroying a stream with messages queued closes it once', async () => {
    const pair = await connect();
    const stream = new nodeDataChannel.DataChannelStream(pair.receiver);
    const onClose = jest.fn();
    let received = 0;
    stream.on('close', onClose);
    stream.on('data', () => {
      if (++received === MESSAGE_IN_LATER_PASS) stream.destroy();
    });

    sendAndCloseWhileBlocked(pair, MESSAGE_COUNT);
    await waitFor(() => onClose.mock.calls.length > 0);
    await sleep(50);

    expect(received).toBe(MESSAGE_IN_LATER_PASS);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // In the tests below, the process can't exit until the callbacks of the receiver are released
  test('a throwing message handler does not prevent the other messages and onClosed', async () => {
    const result = await runInChild(
      `
      let received = 0, errors = 0, closed = 0;
      process.on('uncaughtException', () => errors++);
      connected().then(() => {
        receiver.onMessage((message) => {
          if (Number(message) !== received++) process.exitCode = 2;
          if (received % 100 === 0 || received === COUNT) throw new Error('boom');
        });
        receiver.onClosed(() => {
          closed++;
          a.close();
          b.close();
          throw new Error('boom');
        });
        setTimeout(sendAndCloseWhileBlocked, 10);
      });
      process.on('exit', () => console.log(JSON.stringify({ received, errors, closed })));
      `,
      ['--force-node-api-uncaught-exceptions-policy=true'],
    );

    expect(result).toMatchObject({ code: 0, signal: null });
    expect(JSON.parse(result.stdout)).toEqual({
      received: MESSAGE_COUNT,
      errors: MESSAGE_COUNT / 100 + 1,
      closed: 1,
    });
  });

  test('cleanup() in the closed handler of the peer does not drop onClosed', async () => {
    const result = await runInChild(`
      const events = [];
      connected().then(() => {
        receiver.onMessage(() => {});
        receiver.onClosed(() => events.push('closed'));
        // Set after the handlers of the channel, and its state changes are queued after the close
        // of the channel, so onClosed comes first
        b.onStateChange((state) => {
          events.push('peer ' + state);
          if (state === 'closed') ndc.cleanup();
        });
        setTimeout(() => {
          sendAndCloseWhileBlocked(0);
          a.close();
          b.close();
          block(100);
        }, 10);
      });
      process.on('exit', () => console.log(JSON.stringify(events)));
    `);

    expect(result).toMatchObject({ code: 0, signal: null, stderr: '' });
    expect(JSON.parse(result.stdout)).toEqual(['closed', 'peer closed']);
  });

  test('cleanup() with messages queued releases the channel', async () => {
    const result = await runInChild(`
      let received = 0, closed = 0;
      connected().then(() => {
        receiver.onClosed(() => closed++);
        receiver.onMessage(() => {
          if (++received === MESSAGE_IN_LATER_PASS) ndc.cleanup();
        });
        setTimeout(sendAndCloseWhileBlocked, 10);
      });
      process.on('exit', () => console.log(JSON.stringify({ received, closed })));
    `);

    expect(result).toMatchObject({ code: 0, signal: null, stderr: '' });
    const { received, closed } = JSON.parse(result.stdout);
    expect(received).toBe(MESSAGE_IN_LATER_PASS);
    expect(closed).toBeLessThanOrEqual(1);
  });

  test('a channel is not garbage collected before its messages and onClosed', async () => {
    const result = await runInChild(
      `
      let received = 0, closed = 0, collected = 0;
      const registry = new FinalizationRegistry(() => collected++);
      connected().then(() => {
        registry.register(receiver);
        receiver.onClosed(() => {
          closed++;
          a.close();
          b.close();
        });
        receiver.onMessage(() => {
          received++;
          // The close callback has run, so the channel is not needed by anyone else anymore
          if (received === MESSAGE_IN_LATER_PASS) {
            receiver = null;
            setImmediate(gc);
          }
        });
        setTimeout(sendAndCloseWhileBlocked, 10);
      });
      (async () => {
        for (let i = 0; i < 100 && !closed; i++) await sleep(50);
        for (let i = 0; i < 20 && !collected; i++) {
          gc();
          await sleep(10);
        }
        console.log(JSON.stringify({ received, closed, collected }));
      })();
      `,
      ['--expose-gc'],
    );

    expect(result).toMatchObject({ code: 0, signal: null, stderr: '' });
    expect(JSON.parse(result.stdout)).toEqual({
      received: MESSAGE_COUNT,
      closed: 1,
      collected: 1,
    });
  });
});
