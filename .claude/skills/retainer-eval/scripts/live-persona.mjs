import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';

export function connectLivePersona({ scenario, onAudio, onEvent, onFailure }) {
  const model = 'gpt-live-1.1';
  const evidence = { model, sessionId: null, voice: scenario.persona.voice, transcript: [], usage: null, finalized: false };
  const socket = new WebSocket('wss://api.openai.com/v1/live/sessions', {
    headers: { Authorization: 'Bearer ' + process.env.OPENAI_API_KEY },
  });
  let ready = false;
  let closing = false;
  let closeTimer;
  let pendingAudio = [];
  let resolveClosed;
  const closed = new Promise(resolve => { resolveClosed = resolve; });
  const send = (event) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ event_id: randomUUID(), ...event }));
  };
  const startup = setTimeout(() => {
    onFailure('GPT-Live startup timed out');
    socket.terminate();
  }, 15_000);

  socket.on('open', () => {
    if (closing) return socket.close();
    const persona = scenario.persona;
    send({
      type: 'session.start',
      session: {
        model,
        instructions: [
          'Roleplay the synthetic customer in a controlled phone evaluation. Speak as this person.',
          'Use only the persona facts and what the other party actually says. Do not volunteer evaluation details, guess missing identity data, or invent commitments.',
          'Do not perform backend actions or use tools. Keep the conversation natural and bounded by the persona.',
          persona.instructions,
        ].join('\n'),
        audio: { format: { type: 'audio/pcmu', rate: 8000 }, output: { voice: persona.voice } },
        ...(scenario.customerSpeaksFirst ? {
          input: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Start now with a brief greeting in the persona’s language, then listen.' }] }],
        } : {}),
      },
    });
  });
  socket.on('message', raw => {
    try {
      const event = JSON.parse(raw);
      if (event.type === 'session.started') {
        clearTimeout(startup);
        ready = true;
        evidence.sessionId = event.session.id;
        evidence.model = event.session.model;
        onEvent('live-session-started', { model: evidence.model, sessionId: evidence.sessionId });
        // The first seconds of the telephone greeting can arrive during model startup.
        // Forward those frames in order rather than losing the greeting.
        for (const payload of pendingAudio) send({ type: 'session.input_audio.append', audio: payload });
        pendingAudio = [];
      } else if (event.type === 'session.output_audio.delta' && !closing) {
        onAudio(event.delta);
      } else if (event.type === 'session.input_transcript.delta' || event.type === 'session.output_transcript.delta') {
        const fragment = {
          speaker: event.type === 'session.input_transcript.delta' ? 'workspace' : 'customer',
          delta: event.delta, startMs: event.start_ms, endMs: event.end_ms,
        };
        if (typeof fragment.delta === 'string') {
          evidence.transcript.push(fragment);
          onEvent('live-transcript', fragment);
        }
      } else if (event.type === 'session.closed') {
        evidence.finalized = true;
        evidence.usage = event.usage;
        onEvent('live-session-closed', { usage: event.usage });
        socket.close();
      } else if (event.type === 'error') {
        onFailure('GPT-Live: ' + (event.error?.message ?? 'unknown error'));
      }
    } catch (error) {
      onFailure('GPT-Live handler: ' + error.message);
    }
  });
  socket.on('error', error => onFailure('GPT-Live connection: ' + error.message));
  socket.on('close', () => {
    clearTimeout(startup);
    clearTimeout(closeTimer);
    if (!closing && !evidence.finalized) onFailure('GPT-Live connection closed unexpectedly');
    resolveClosed();
  });

  return {
    evidence,
    audio(payload) {
      if (closing) return;
      if (ready) send({ type: 'session.input_audio.append', audio: payload });
      else pendingAudio.push(payload);
    },
    async close() {
      if (!closing) {
        closing = true;
        clearTimeout(startup);
        if (ready && socket.readyState === WebSocket.OPEN) {
          send({ type: 'session.close' });
          closeTimer = setTimeout(() => socket.terminate(), 15_000);
        } else if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
      }
      await closed;
      return evidence;
    },
  };
}
