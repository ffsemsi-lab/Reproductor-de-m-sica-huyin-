import { EQ_FREQUENCIES } from '../constants/presets';
import type { EqualizerSettings, HeadphoneModeId } from '../types/media';

function createImpulseResponse(
  ctx: AudioContext,
  durationSec: number,
  decay: number,
  preDelaySec = 0.015
): AudioBuffer {
  const sampleRate = ctx.sampleRate;
  const length = Math.floor(sampleRate * durationSec);
  const impulse = ctx.createBuffer(2, length, sampleRate);
  const preDelaySamples = Math.floor(preDelaySec * sampleRate);

  for (let ch = 0; ch < 2; ch++) {
    const channelData = impulse.getChannelData(ch);
    for (let i = preDelaySamples; i < length; i++) {
      const n = i - preDelaySamples;
      const env = Math.pow(1 - n / (length - preDelaySamples), decay);
      const white = Math.random() * 2 - 1;
      const prev = i > 0 ? channelData[i - 1] : 0;
      channelData[i] = (prev * 0.45 + white * 0.55) * env * 0.45;
    }
  }
  return impulse;
}

function createAtmosImpulseResponse(ctx: AudioContext): AudioBuffer {
  const sampleRate = ctx.sampleRate;
  const durationSec = 0.42;
  const length = Math.floor(sampleRate * durationSec);
  const impulse = ctx.createBuffer(2, length, sampleRate);
  const preDelaySamples = Math.floor(0.008 * sampleRate);

  // Reflexiones tempranas asimétricas L/R para sensación envolvente 3D limpia sin eco metálico
  const tapsL = [0.009, 0.016, 0.027, 0.041, 0.059];
  const tapsR = [0.012, 0.021, 0.034, 0.049, 0.066];

  for (let ch = 0; ch < 2; ch++) {
    const channelData = impulse.getChannelData(ch);
    const taps = ch === 0 ? tapsL : tapsR;
    for (let t = 0; t < taps.length; t++) {
      const idx = Math.min(length - 1, Math.floor(taps[t] * sampleRate));
      const sign = ch === 0 ? (t % 2 === 0 ? 1 : -1) : (t % 2 === 0 ? -1 : 1);
      channelData[idx] += sign * (0.26 / (t + 1));
    }
    let lpPrev = 0;
    for (let i = preDelaySamples; i < length; i++) {
      const n = i - preDelaySamples;
      const env = Math.pow(1 - n / (length - preDelaySamples), 3.4);
      const white = Math.random() * 2 - 1;
      // Filtro paso bajo más cálido en reflexiones 3D para evitar brillo metálico
      lpPrev = lpPrev * 0.74 + white * 0.26;
      channelData[i] += lpPrev * env * 0.24;
    }
  }
  return impulse;
}

class VishaAudioEngine {
  private ctx: AudioContext | null = null;
  private sourceMap = new WeakMap<HTMLMediaElement, MediaElementAudioSourceNode>();
  private inputNode: GainNode | null = null;
  private preampNode: GainNode | null = null;
  private eqFilters: BiquadFilterNode[] = [];
  private bassNode: BiquadFilterNode | null = null;
  private trebleNode: BiquadFilterNode | null = null;
  private hpSubFilter: BiquadFilterNode | null = null;
  private hpMidFilter: BiquadFilterNode | null = null;
  private hpHighFilter: BiquadFilterNode | null = null;
  private hpAirFilter: BiquadFilterNode | null = null;
  private compressorNode: DynamicsCompressorNode | null = null;

  private dryGain: GainNode | null = null;
  private crossfeedGain: GainNode | null = null;
  private crossfeedSplitter: ChannelSplitterNode | null = null;
  private crossfeedMerger: ChannelMergerNode | null = null;
  private crossfeedDelayL: DelayNode | null = null;
  private crossfeedDelayR: DelayNode | null = null;
  private crossfeedFilterL: BiquadFilterNode | null = null;
  private crossfeedFilterR: BiquadFilterNode | null = null;

  // Expansor estéreo Mid/Side (>220 Hz) para escena amplia en JBL / Bose / Dolby Atmos
  private sideSplitter: ChannelSplitterNode | null = null;
  private sidePosL: GainNode | null = null;
  private sideNegR: GainNode | null = null;
  private sideHighPass: BiquadFilterNode | null = null;
  private sideAmountGain: GainNode | null = null;
  private sideInvertGain: GainNode | null = null;
  private sideMerger: ChannelMergerNode | null = null;

  private convolverNode: ConvolverNode | null = null;
  private wetGain: GainNode | null = null;

  // Limitador protector final anti-distorsión antes del volumen maestro
  private limiterNode: DynamicsCompressorNode | null = null;
  private masterGain: GainNode | null = null;
  private analyser: AnalyserNode | null = null;

  private spatialBuffer: AudioBuffer | null = null;
  private concertBuffer: AudioBuffer | null = null;
  private atmosBuffer: AudioBuffer | null = null;

  private isCrossfeedConnected = false;
  private isConvolverConnected = false;
  private isSideConnected = false;
  private isProcessingChainConnected = false;

  private lastEqSettings: EqualizerSettings | null = null;
  private lastHeadphoneMode: HeadphoneModeId = 'estandar';

  private ensureContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;

    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return null;

      // latencyHint: 'playback' asigna un búfer amplio en móvil para evitar micro-cortes
      const ctx = new AudioCtx({ latencyHint: 'playback' });
      this.ctx = ctx;

      this.inputNode = ctx.createGain();
      this.preampNode = ctx.createGain();

      this.eqFilters = EQ_FREQUENCIES.map((freq, idx) => {
        const filter = ctx.createBiquadFilter();
        filter.type =
          idx === 0 ? 'lowshelf' : idx === EQ_FREQUENCIES.length - 1 ? 'highshelf' : 'peaking';
        filter.frequency.value = freq;
        filter.Q.value = idx === 0 || idx === EQ_FREQUENCIES.length - 1 ? 0.707 : 1.4;
        filter.gain.value = 0;
        return filter;
      });

      this.bassNode = ctx.createBiquadFilter();
      this.bassNode.type = 'lowshelf';
      this.bassNode.frequency.value = 85;
      this.bassNode.gain.value = 0;

      this.trebleNode = ctx.createBiquadFilter();
      this.trebleNode.type = 'highshelf';
      this.trebleNode.frequency.value = 6500;
      this.trebleNode.gain.value = 0;

      this.hpSubFilter = ctx.createBiquadFilter();
      this.hpSubFilter.type = 'lowshelf';
      this.hpSubFilter.frequency.value = 80;
      this.hpSubFilter.gain.value = 0;

      this.hpMidFilter = ctx.createBiquadFilter();
      this.hpMidFilter.type = 'peaking';
      this.hpMidFilter.frequency.value = 260;
      this.hpMidFilter.Q.value = 1.1;
      this.hpMidFilter.gain.value = 0;

      this.hpHighFilter = ctx.createBiquadFilter();
      this.hpHighFilter.type = 'peaking';
      this.hpHighFilter.frequency.value = 3400;
      this.hpHighFilter.Q.value = 1.1;
      this.hpHighFilter.gain.value = 0;

      this.hpAirFilter = ctx.createBiquadFilter();
      this.hpAirFilter.type = 'highshelf';
      this.hpAirFilter.frequency.value = 9500;
      this.hpAirFilter.gain.value = 0;

      // Compresor dinámico opcional (solo para Nocturno o Normalizador activo)
      this.compressorNode = ctx.createDynamicsCompressor();
      this.compressorNode.threshold.value = -1;
      this.compressorNode.knee.value = 0;
      this.compressorNode.ratio.value = 1;
      this.compressorNode.attack.value = 0.008;
      this.compressorNode.release.value = 0.22;

      this.dryGain = ctx.createGain();
      this.dryGain.gain.value = 1;

      // Crossfeed binaural suave
      this.crossfeedSplitter = ctx.createChannelSplitter(2);
      this.crossfeedMerger = ctx.createChannelMerger(2);
      this.crossfeedDelayL = ctx.createDelay(0.05);
      this.crossfeedDelayR = ctx.createDelay(0.05);
      this.crossfeedDelayL.delayTime.value = 0.00032;
      this.crossfeedDelayR.delayTime.value = 0.00032;

      this.crossfeedFilterL = ctx.createBiquadFilter();
      this.crossfeedFilterL.type = 'lowpass';
      this.crossfeedFilterL.frequency.value = 1400;

      this.crossfeedFilterR = ctx.createBiquadFilter();
      this.crossfeedFilterR.type = 'lowpass';
      this.crossfeedFilterR.frequency.value = 1400;

      this.crossfeedGain = ctx.createGain();
      this.crossfeedGain.gain.value = 0;

      // Expansor estéreo Mid/Side (>220 Hz) para escenario 3D limpio
      this.sideSplitter = ctx.createChannelSplitter(2);
      this.sidePosL = ctx.createGain();
      this.sidePosL.gain.value = 1;
      this.sideNegR = ctx.createGain();
      this.sideNegR.gain.value = -1;
      this.sideHighPass = ctx.createBiquadFilter();
      this.sideHighPass.type = 'highpass';
      this.sideHighPass.frequency.value = 220;
      this.sideHighPass.Q.value = 0.707;
      this.sideAmountGain = ctx.createGain();
      this.sideAmountGain.gain.value = 0;
      this.sideInvertGain = ctx.createGain();
      this.sideInvertGain.gain.value = -1;
      this.sideMerger = ctx.createChannelMerger(2);

      // Convolver espacial
      this.convolverNode = ctx.createConvolver();
      this.wetGain = ctx.createGain();
      this.wetGain.gain.value = 0;

      // Limitador mastering protector al final (evita cualquier saturación o distorsión en picos)
      this.limiterNode = ctx.createDynamicsCompressor();
      this.limiterNode.threshold.value = -1.2;
      this.limiterNode.knee.value = 2;
      this.limiterNode.ratio.value = 16;
      this.limiterNode.attack.value = 0.001;
      this.limiterNode.release.value = 0.085;

      this.masterGain = ctx.createGain();
      this.masterGain.gain.value = 1;

      this.analyser = ctx.createAnalyser();
      this.analyser.fftSize = 128;
      this.analyser.smoothingTimeConstant = 0.85;

      // Cadena principal de tono (sin aplastar graves antes del limitador)
      let cursor: AudioNode = this.preampNode;
      for (const band of this.eqFilters) {
        cursor.connect(band);
        cursor = band;
      }
      cursor.connect(this.bassNode);
      this.bassNode.connect(this.trebleNode);
      this.trebleNode.connect(this.hpSubFilter);
      this.hpSubFilter.connect(this.hpMidFilter);
      this.hpMidFilter.connect(this.hpHighFilter);
      this.hpHighFilter.connect(this.hpAirFilter);
      this.hpAirFilter.connect(this.compressorNode);
      this.compressorNode.connect(this.dryGain);
      this.dryGain.connect(this.limiterNode);

      // Crossfeed -> Limitador
      this.crossfeedSplitter.connect(this.crossfeedDelayL, 0);
      this.crossfeedDelayL.connect(this.crossfeedFilterL);
      this.crossfeedFilterL.connect(this.crossfeedMerger, 0, 1);

      this.crossfeedSplitter.connect(this.crossfeedDelayR, 1);
      this.crossfeedDelayR.connect(this.crossfeedFilterR);
      this.crossfeedFilterR.connect(this.crossfeedMerger, 0, 0);

      this.crossfeedMerger.connect(this.crossfeedGain);
      this.crossfeedGain.connect(this.limiterNode);

      // Expansor Mid/Side -> Limitador
      this.sideSplitter.connect(this.sidePosL, 0);
      this.sideSplitter.connect(this.sideNegR, 1);
      this.sidePosL.connect(this.sideHighPass);
      this.sideNegR.connect(this.sideHighPass);
      this.sideHighPass.connect(this.sideAmountGain);
      this.sideAmountGain.connect(this.sideMerger, 0, 0);
      this.sideAmountGain.connect(this.sideInvertGain);
      this.sideInvertGain.connect(this.sideMerger, 0, 1);
      this.sideMerger.connect(this.limiterNode);

      // Convolución -> Limitador
      this.convolverNode.connect(this.wetGain);
      this.wetGain.connect(this.limiterNode);

      // Salida final limpia + Analizador
      this.limiterNode.connect(this.masterGain);
      this.masterGain.connect(this.analyser);
      this.analyser.connect(ctx.destination);

      this.rebuildRouting();

      if (this.lastEqSettings) {
        this.applyEqualizer(this.lastEqSettings);
      }
      this.applyHeadphoneMode(this.lastHeadphoneMode);
    }

    return this.ctx;
  }

  public needsDspProcessing(): boolean {
    if (this.lastHeadphoneMode !== 'estandar') return true;
    const eq = this.lastEqSettings;
    if (!eq || !eq.enabled) return false;
    if (eq.preampDb !== 0 || eq.bassBoostDb !== 0 || eq.trebleClarityDb !== 0 || eq.compressorEnabled) {
      return true;
    }
    return eq.bands.some((g) => g !== 0);
  }

  public hasConnectedElement(element: HTMLMediaElement | null): boolean {
    return Boolean(element && this.sourceMap.has(element));
  }

  private rebuildRouting(): void {
    if (!this.ctx || !this.inputNode || !this.preampNode || !this.masterGain || !this.compressorNode) {
      return;
    }

    const useDsp = this.needsDspProcessing();

    if (useDsp && !this.isProcessingChainConnected) {
      try {
        this.inputNode.disconnect();
      } catch {
        // Ignorar
      }
      this.inputNode.connect(this.preampNode);
      this.isProcessingChainConnected = true;
    } else if (!useDsp && this.isProcessingChainConnected) {
      try {
        this.inputNode.disconnect();
      } catch {
        // Ignorar
      }
      this.inputNode.connect(this.masterGain);
      this.isProcessingChainConnected = false;
    } else if (!useDsp && !this.isProcessingChainConnected) {
      try {
        this.inputNode.disconnect();
      } catch {
        // Ignorar
      }
      this.inputNode.connect(this.masterGain);
    }

    const needsCrossfeed =
      useDsp &&
      (this.lastHeadphoneMode === 'estudio' ||
        this.lastHeadphoneMode === 'espacial' ||
        this.lastHeadphoneMode === 'bose');
    if (needsCrossfeed && !this.isCrossfeedConnected && this.crossfeedSplitter) {
      this.compressorNode.connect(this.crossfeedSplitter);
      this.isCrossfeedConnected = true;
    } else if (!needsCrossfeed && this.isCrossfeedConnected && this.crossfeedSplitter) {
      try {
        this.compressorNode.disconnect(this.crossfeedSplitter);
      } catch {
        // Ignorar
      }
      this.isCrossfeedConnected = false;
    }

    const needsSideWidening =
      useDsp &&
      (this.lastHeadphoneMode === 'dolby_atmos' ||
        this.lastHeadphoneMode === 'jbl' ||
        this.lastHeadphoneMode === 'bose' ||
        this.lastHeadphoneMode === 'espacial');
    if (needsSideWidening && !this.isSideConnected && this.sideSplitter) {
      this.compressorNode.connect(this.sideSplitter);
      this.isSideConnected = true;
    } else if (!needsSideWidening && this.isSideConnected && this.sideSplitter) {
      try {
        this.compressorNode.disconnect(this.sideSplitter);
      } catch {
        // Ignorar
      }
      this.isSideConnected = false;
    }

    const needsConvolver =
      useDsp &&
      (this.lastHeadphoneMode === 'espacial' ||
        this.lastHeadphoneMode === 'concierto' ||
        this.lastHeadphoneMode === 'bose' ||
        this.lastHeadphoneMode === 'dolby_atmos');
    if (needsConvolver && this.convolverNode) {
      let targetBuffer: AudioBuffer;
      if (this.lastHeadphoneMode === 'dolby_atmos') {
        if (!this.atmosBuffer) {
          this.atmosBuffer = createAtmosImpulseResponse(this.ctx);
        }
        targetBuffer = this.atmosBuffer;
      } else if (this.lastHeadphoneMode === 'concierto') {
        if (!this.concertBuffer) {
          this.concertBuffer = createImpulseResponse(this.ctx, 1.4, 2.7, 0.024);
        }
        targetBuffer = this.concertBuffer;
      } else {
        if (!this.spatialBuffer) {
          this.spatialBuffer = createImpulseResponse(this.ctx, 0.35, 3.8, 0.008);
        }
        targetBuffer = this.spatialBuffer;
      }
      if (this.convolverNode.buffer !== targetBuffer) {
        this.convolverNode.buffer = targetBuffer;
      }
      if (!this.isConvolverConnected) {
        this.compressorNode.connect(this.convolverNode);
        this.isConvolverConnected = true;
      }
    } else if (!needsConvolver && this.isConvolverConnected && this.convolverNode) {
      try {
        this.compressorNode.disconnect(this.convolverNode);
      } catch {
        // Ignorar
      }
      this.isConvolverConnected = false;
    }
  }

  public connectMediaElement(element: HTMLMediaElement): void {
    const ctx = this.ensureContext();
    if (!ctx || !this.inputNode) return;

    if (ctx.state !== 'running' && ctx.state !== 'closed') {
      void ctx.resume().catch(() => {});
    }

    if (!this.sourceMap.has(element)) {
      try {
        const source = ctx.createMediaElementSource(element);
        source.connect(this.inputNode);
        this.sourceMap.set(element, source);
      } catch {
        // Ignorar si ya fue conectado previamente
      }
    }
  }

  public resume(): void {
    if (this.ctx && this.ctx.state !== 'running' && this.ctx.state !== 'closed') {
      void this.ctx.resume().catch(() => {});
    }
  }

  public suspendIdle(): void {
    if (this.ctx && this.ctx.state === 'running') {
      void this.ctx.suspend().catch(() => {});
    }
  }

  private setParam(param: AudioParam, value: number, timeConstant: number): void {
    if (!this.ctx) return;
    if (this.ctx.state === 'running') {
      param.setTargetAtTime(value, this.ctx.currentTime, timeConstant);
    } else {
      param.value = value;
    }
  }

  public applyEqualizer(eq: EqualizerSettings): void {
    this.lastEqSettings = eq;
    const ctx = this.ctx;
    if (!ctx || !this.preampNode || !this.bassNode || !this.trebleNode) return;

    this.rebuildRouting();

    const preampLinear = eq.enabled ? Math.pow(10, eq.preampDb / 20) : 1;
    this.setParam(this.preampNode.gain, preampLinear, 0.02);

    this.eqFilters.forEach((filter, idx) => {
      const targetGain = eq.enabled ? eq.bands[idx] ?? 0 : 0;
      this.setParam(filter.gain, targetGain, 0.02);
    });

    this.setParam(this.bassNode.gain, eq.enabled ? eq.bassBoostDb : 0, 0.02);
    this.setParam(this.trebleNode.gain, eq.enabled ? eq.trebleClarityDb : 0, 0.02);

    this.syncCompressorAndHeadphone(eq, this.lastHeadphoneMode);
  }

  public applyHeadphoneMode(mode: HeadphoneModeId): void {
    this.lastHeadphoneMode = mode;
    const ctx = this.ctx;
    if (
      !ctx ||
      !this.dryGain ||
      !this.crossfeedGain ||
      !this.sideAmountGain ||
      !this.wetGain ||
      !this.hpSubFilter ||
      !this.hpMidFilter ||
      !this.hpHighFilter ||
      !this.hpAirFilter ||
      !this.masterGain
    ) {
      return;
    }

    this.rebuildRouting();

    let dry = 1;
    let crossfeed = 0;
    let sideWidth = 0;
    let wet = 0;
    let subFreq = 80;
    let subGain = 0;
    let midFreq = 260;
    let midQ = 1.1;
    let midGain = 0;
    let highFreq = 3400;
    let highQ = 1.1;
    let highGain = 0;
    let airFreq = 9500;
    let airGain = 0;
    let master = 1;

    switch (mode) {
      case 'estandar':
        break;
      case 'estudio':
        dry = 0.86;
        crossfeed = 0.28;
        master = 1;
        break;
      case 'espacial':
        dry = 0.88;
        crossfeed = 0.08;
        sideWidth = 0.28;
        wet = 0.28;
        highGain = 1.8;
        break;
      case 'iem':
        subFreq = 70;
        subGain = 3.8;
        midGain = -2.4;
        highGain = 3.0;
        master = 0.98;
        break;
      case 'nocturno':
        subGain = -2.5;
        highGain = 1.8;
        master = 1.06;
        break;
      case 'concierto':
        dry = 0.8;
        wet = 0.38;
        subGain = 1.8;
        break;
      case 'bose':
        // Calidez profunda y evidente de Bose: graves redondos, cuerpo cálido en medios-graves y agudos sedosos sin brillo agresivo
        dry = 0.88;
        crossfeed = 0.2;
        sideWidth = 0.1;
        wet = 0.18;
        subFreq = 125;
        subGain = 6.5;
        midFreq = 230;
        midQ = 0.8;
        midGain = 5.2;
        highFreq = 2400;
        highQ = 1.0;
        highGain = 0.8;
        airFreq = 6500;
        airGain = -3.2;
        master = 0.98;
        break;
      case 'jbl':
        // Pegada seca y explosiva JBL: bajo contundente directo, medios limpios en V y agudos vivos brillantes sin eco
        dry = 1.0;
        crossfeed = 0;
        sideWidth = 0.16;
        wet = 0;
        subFreq = 105;
        subGain = 8.2;
        midFreq = 480;
        midQ = 1.05;
        midGain = -4.8;
        highFreq = 4200;
        highQ = 1.2;
        highGain = 4.8;
        airFreq = 9500;
        airGain = 5.2;
        master = 0.97;
        break;
      case 'dolby_atmos':
        // Dolby Atmos estilo TV/Cine: subgrave profundo y envolvente, diálogo nítido al centro, escena 3D muy ancha y cero brillo chillón
        dry = 0.85;
        crossfeed = 0;
        sideWidth = 0.62;
        wet = 0.46;
        subFreq = 88;
        subGain = 7.2;
        midFreq = 380;
        midQ = 0.9;
        midGain = -2.8;
        highFreq = 2800;
        highQ = 0.95;
        highGain = 1.8;
        airFreq = 9000;
        airGain = -1.0;
        master = 1.04;
        break;
    }

    this.setParam(this.dryGain.gain, dry, 0.03);
    this.setParam(this.crossfeedGain.gain, crossfeed, 0.03);
    this.setParam(this.sideAmountGain.gain, sideWidth, 0.03);
    this.setParam(this.wetGain.gain, wet, 0.03);

    this.setParam(this.hpSubFilter.frequency, subFreq, 0.03);
    this.setParam(this.hpSubFilter.gain, subGain, 0.03);

    this.setParam(this.hpMidFilter.frequency, midFreq, 0.03);
    this.setParam(this.hpMidFilter.Q, midQ, 0.03);
    this.setParam(this.hpMidFilter.gain, midGain, 0.03);

    this.setParam(this.hpHighFilter.frequency, highFreq, 0.03);
    this.setParam(this.hpHighFilter.Q, highQ, 0.03);
    this.setParam(this.hpHighFilter.gain, highGain, 0.03);

    this.setParam(this.hpAirFilter.frequency, airFreq, 0.03);
    this.setParam(this.hpAirFilter.gain, airGain, 0.03);

    this.setParam(this.masterGain.gain, master, 0.03);

    if (this.lastEqSettings) {
      this.syncCompressorAndHeadphone(this.lastEqSettings, mode);
    }
  }

  private syncCompressorAndHeadphone(eq: EqualizerSettings, mode: HeadphoneModeId): void {
    if (!this.ctx || !this.compressorNode) return;

    if (mode === 'nocturno') {
      this.setParam(this.compressorNode.threshold, -24, 0.03);
      this.setParam(this.compressorNode.knee, 18, 0.03);
      this.setParam(this.compressorNode.ratio, 6, 0.03);
    } else if (eq.enabled && eq.compressorEnabled) {
      this.setParam(this.compressorNode.threshold, -16, 0.03);
      this.setParam(this.compressorNode.knee, 14, 0.03);
      this.setParam(this.compressorNode.ratio, 3.2, 0.03);
    } else {
      // Sin compresión agresiva en Bose/JBL/Dolby Atmos para no aplastar el golpe de graves;
      // el limitador final protege contra cualquier saturación o distorsión.
      this.setParam(this.compressorNode.threshold, -1, 0.03);
      this.setParam(this.compressorNode.knee, 0, 0.03);
      this.setParam(this.compressorNode.ratio, 1, 0.03);
    }
  }

  public getFrequencyData(targetArray: Uint8Array<ArrayBuffer>): boolean {
    if (!this.analyser) return false;
    this.analyser.getByteFrequencyData(targetArray);
    return true;
  }

  public getBinCount(): number {
    return this.analyser ? this.analyser.frequencyBinCount : 64;
  }
}

export const audioEngine = new VishaAudioEngine();
