// Keep fractional samples across render quanta, including at 44.1 kHz.
// Each input sample spans 16,000 ticks and each output sample spans sampleRate.
class OmniCapture extends AudioWorkletProcessor {
    constructor() {
        super()
        this.remaining = sampleRate
        this.sum = 0
        this.frame = new DataView(new ArrayBuffer(1280 * 2)) // 80 ms at 16 kHz
        this.offset = 0
    }

    process(inputs) {
        const input = inputs[0]?.[0]
        if (!input) return true
        for (let i = 0; i < input.length; i++) {
            let ticks = 16000
            while (ticks > 0) {
                const width = Math.min(ticks, this.remaining)
                this.sum += input[i] * width
                this.remaining -= width
                ticks -= width
                if (this.remaining) continue
                const value = Math.round(this.sum * 32768 / sampleRate)
                this.frame.setInt16(this.offset, Math.max(-32768, Math.min(32767, value)), true)
                this.sum = 0
                this.remaining = sampleRate
                this.offset += 2
                if (this.offset === this.frame.byteLength) {
                    const buffer = this.frame.buffer
                    this.frame = new DataView(new ArrayBuffer(buffer.byteLength))
                    this.offset = 0
                    this.port.postMessage(buffer, [buffer])
                }
            }
        }
        // The worklet leaves its output silent so the caller never hears the microphone.
        return true
    }
}

registerProcessor('omni-capture', OmniCapture)
