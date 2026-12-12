// Capture a single utterance at the microphone's native rate. Never echo it to the speakers.
class VoiceCapture extends AudioWorkletProcessor {
    constructor() {
        super()
        this.buffer = new Float32Array(sampleRate * 30)
        this.length = 0
        this.port.onmessage = () => this.finish()
    }

    finish() {
        if (!this.buffer) return
        const samples = this.buffer.subarray(0, this.length)
        this.port.postMessage(samples, [samples.buffer])
        this.buffer = null
    }

    process(inputs) {
        if (!this.buffer) return false
        const channel = inputs[0]?.[0]
        if (channel) {
            const count = Math.min(channel.length, this.buffer.length - this.length)
            this.buffer.set(channel.subarray(0, count), this.length)
            this.length += count
            if (this.length === this.buffer.length) this.finish()
        }
        return Boolean(this.buffer)
    }
}

registerProcessor('voice-capture', VoiceCapture)
