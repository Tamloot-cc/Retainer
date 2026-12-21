import { msg } from '@lingui/core/macro';
import type { CustomerTestAdmission } from '@retainer/sdk';
import microphoneUrl from './microphone.js?url&no-inline';

export type BrowserCallState = 'connected' | 'failed' | 'ended' | null;
export const CALL_STATUS = {
  connected: msg`Call connected`,
  failed: msg`The voice runtime could not connect.`,
  ended: msg`The call ended.`,
};

export async function browserCustomerCall(
  admission: () => Promise<CustomerTestAdmission>,
  state: (message: BrowserCallState) => void,
) {
  if (!navigator.mediaDevices?.getUserMedia || typeof AudioWorkletNode !== 'function')
    throw new Error('Microphone access requires a secure browser connection.');
  const context = new AudioContext();
  let media: MediaStream | undefined;
  let socket: WebSocket | undefined;
  let microphone: AudioWorkletNode | undefined;
  const queued = new Set<AudioBufferSourceNode>();
  let cursor = 0;
  let ended = false;

  const close = () => {
    if (ended) return;
    ended = true;
    microphone?.disconnect();
    for (const track of media?.getTracks() ?? []) track.stop();
    for (const source of queued) source.stop();
    queued.clear();
    if (socket && socket.readyState < WebSocket.CLOSING) socket.close();
    void context.close();
  };
  try {
    await context.resume();
    media = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true },
    });
    await context.audioWorklet.addModule(microphoneUrl);
    microphone = new AudioWorkletNode(context, 'customer-microphone', { numberOfOutputs: 0 });
    context.createMediaStreamSource(media).connect(microphone);
    const { id, origin, admission: token } = await admission();
    const url = new URL('/browser', origin);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const connection = new WebSocket(url);
    socket = connection;
    connection.binaryType = 'arraybuffer';
    microphone.port.onmessage = (event: MessageEvent<ArrayBuffer>) => {
      if (connection.readyState === WebSocket.OPEN && connection.bufferedAmount < 128_000)
        connection.send(event.data);
    };
    let ready = false;
    let closeMessage: string | null = null;
    connection.addEventListener('open', () =>
      connection.send(JSON.stringify({ type: 'start', id, admission: token })),
    );
    connection.addEventListener('message', ({ data }: MessageEvent<ArrayBuffer | string>) => {
      if (typeof data === 'string') {
        const message = JSON.parse(data) as { type: string; name?: string; message?: string };
        if (message.type === 'ready') {
          ready = true;
          state('connected');
        }
        if (message.type === 'close') closeMessage = message.message ?? null;
        if (message.type === 'mark') {
          const marker = context.createBufferSource();
          marker.buffer = context.createBuffer(1, 1, 24_000);
          marker.connect(context.destination);
          queued.add(marker);
          marker.onended = () => {
            queued.delete(marker);
            if (connection.readyState === WebSocket.OPEN)
              connection.send(JSON.stringify({ mark: message.name }));
          };
          marker.start(Math.max(context.currentTime, cursor));
        }
        return;
      }
      if (!data.byteLength || data.byteLength % 2 !== 0) return;
      const input = new Int16Array(data);
      const buffer = context.createBuffer(1, input.length, 24_000);
      const samples = buffer.getChannelData(0);
      for (let index = 0; index < input.length; index++)
        samples[index] = (input[index] ?? 0) / 32768;
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      source.onended = () => queued.delete(source);
      queued.add(source);
      const start = Math.max(context.currentTime + 0.015, cursor);
      source.start(start);
      cursor = start + buffer.duration;
    });
    connection.addEventListener('close', () => {
      const locallyClosed = ended;
      close();
      state(locallyClosed ? null : !ready ? 'failed' : closeMessage ? 'ended' : null);
    });
    connection.addEventListener('error', () => {
      closeMessage = 'The voice runtime could not connect.';
    });
    return close;
  } catch (error) {
    close();
    throw error;
  }
}
