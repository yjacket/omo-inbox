/* Audio worklet processor "live-pcm": collects the microphone's Float32
 * samples and posts them to the page in frames of FRAME_SAMPLES.
 */

const FRAME_SAMPLES = 2048;

class LivePcm extends AudioWorkletProcessor {
	constructor() {
		super();
		this.frame = new Float32Array(FRAME_SAMPLES);
		this.filled = 0;
	}

	process(inputs) {
		const channel = inputs[0] && inputs[0][0];
		if (!channel) return true;
		let offset = 0;
		while (offset < channel.length) {
			const take = Math.min(channel.length - offset, FRAME_SAMPLES - this.filled);
			this.frame.set(channel.subarray(offset, offset + take), this.filled);
			this.filled += take;
			offset += take;
			if (this.filled === FRAME_SAMPLES) {
				this.port.postMessage(this.frame);
				this.frame = new Float32Array(FRAME_SAMPLES);
				this.filled = 0;
			}
		}
		return true;
	}
}

registerProcessor("live-pcm", LivePcm);
