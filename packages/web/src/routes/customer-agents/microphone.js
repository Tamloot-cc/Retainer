class CustomerMicrophone extends AudioWorkletProcessor {
  chunk = new Int16Array(960);
  offset = 0;
  phase = 0;

  process(inputs) {
    for (const sample of inputs[0]?.[0] ?? []) {
      this.phase += 24_000;
      while (this.phase >= sampleRate) {
        this.phase -= sampleRate;
        this.chunk[this.offset++] = Math.max(-32768, Math.min(32767, sample * 32768));
        if (this.offset === this.chunk.length) {
          this.port.postMessage(this.chunk.buffer, [this.chunk.buffer]);
          this.chunk = new Int16Array(960);
          this.offset = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor('customer-microphone', CustomerMicrophone);
