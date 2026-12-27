class Capture extends AudioWorkletProcessor {
  constructor() {
    super()
    this.buffer = new Float32Array(Math.ceil(sampleRate * 0.04))
    this.used = 0
    this.port.onmessage = () => {
      this.off = true
      if (this.used) this.port.postMessage(this.buffer.slice(0, this.used))
      this.port.postMessage(null)
    }
  }

  process(inputs) {
    if (this.off) return false
    for (const sample of inputs[0][0] || []) {
      this.buffer[this.used++] = sample
      if (this.used === this.buffer.length) {
        this.port.postMessage(this.buffer)
        this.used = 0
      }
    }
    return true
  }
}
registerProcessor('capture', Capture)
