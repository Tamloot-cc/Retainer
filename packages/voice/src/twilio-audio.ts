// Twilio streams 8 kHz G.711 μ-law. The voice loop and recording use 24 kHz PCM16.
const bias = 0x84;

export function decodeTwilioAudio(bytes: Buffer) {
  const pcm = Buffer.alloc(bytes.length * 6);
  let offset = 0;
  for (const byte of bytes) {
    const code = ~byte & 0xff;
    const magnitude = (((code & 0x0f) << 3) + bias) << ((code >> 4) & 7);
    const value = code & 0x80 ? bias - magnitude : magnitude - bias;
    for (let repeat = 0; repeat < 3; repeat++) {
      pcm.writeInt16LE(value, offset);
      offset += 2;
    }
  }
  return pcm;
}

function encodeSample(sample: number) {
  const sign = sample < 0 ? 0x80 : 0;
  const value = Math.min(Math.abs(sample), 32635) + bias;
  const exponent = Math.max(0, 24 - Math.clz32(value));
  const mantissa = (value >> (exponent + 3)) & 15;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

export class TwilioAudioEncoder {
  private samples = 0;
  private sum = 0;

  encode(pcm: Buffer) {
    const bytes = Buffer.alloc(Math.floor((pcm.length / 2 + this.samples) / 3));
    let index = 0;
    for (let pos = 0; pos + 1 < pcm.length; pos += 2) {
      this.sum += pcm.readInt16LE(pos);
      if (++this.samples === 3) {
        bytes[index++] = encodeSample(Math.round(this.sum / 3));
        this.reset();
      }
    }
    return bytes;
  }

  reset() {
    this.samples = 0;
    this.sum = 0;
  }
}
