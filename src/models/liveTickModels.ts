export interface LiveTickModelSnapshot {
  instrumentKey: string;
  horizonSeconds: number;
  observedTicks: number;
  labeledSamples: number;
  neuralUpProbability: number | null;
  logisticUpProbability: number | null;
  neuralRollingAccuracy: number | null;
  logisticRollingAccuracy: number | null;
  lastTickAt: number | null;
}

interface Tick {
  time: number;
  price: number;
}

interface TrainingSample {
  time: number;
  price: number;
  features: number[];
  neuralPrediction: number;
  logisticPrediction: number;
}

export interface PersistedLiveTickModelState {
  version: 1;
  instrumentKey: string;
  observedTicks: number;
  labeledSamples: number;
  firstLayer: number[][];
  firstBias: number[];
  outputLayer: number[];
  outputBias: number;
  logisticWeights: number[];
  logisticBias: number;
  recentCorrect: boolean[];
  logisticRecentCorrect: boolean[];
  sampleHistory: Array<{ time: number; features: number[]; label: number }>;
}

const HORIZON_MS = 5_000;
const SAMPLE_INTERVAL_MS = 1_000;
const HISTORY_MS = 60_000;
const WARMUP_SAMPLES = 100;
const HIDDEN_UNITS = 8;
const LEARNING_RATE = 0.02;
const MAX_SAVED_SAMPLES = 512;

function sigmoid(value: number) {
  return 1 / (1 + Math.exp(-Math.max(-20, Math.min(20, value))));
}

function normalizedReturn(current: number, previous: number) {
  if (current <= 0 || previous <= 0) return 0;
  return Math.tanh(Math.log(current / previous) * 10_000 / 30);
}

function seededRandom(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 4_294_967_296;
  };
}

function finiteArray(value: unknown, length: number): value is number[] {
  return Array.isArray(value) && value.length === length && value.every(Number.isFinite);
}

function isPersistedState(value: unknown): value is PersistedLiveTickModelState {
  if (!value || typeof value !== "object") return false;
  const state = value as Partial<PersistedLiveTickModelState>;
  return state.version === 1
    && typeof state.instrumentKey === "string"
    && Number.isSafeInteger(state.observedTicks) && state.observedTicks! >= 0
    && Number.isSafeInteger(state.labeledSamples) && state.labeledSamples! >= 0
    && Array.isArray(state.firstLayer) && state.firstLayer.length === HIDDEN_UNITS
    && state.firstLayer.every((weights) => finiteArray(weights, 4))
    && finiteArray(state.firstBias, HIDDEN_UNITS)
    && finiteArray(state.outputLayer, HIDDEN_UNITS)
    && Number.isFinite(state.outputBias)
    && finiteArray(state.logisticWeights, 4)
    && Number.isFinite(state.logisticBias)
    && Array.isArray(state.recentCorrect) && state.recentCorrect.length <= 100
    && state.recentCorrect.every((item) => typeof item === "boolean")
    && Array.isArray(state.logisticRecentCorrect) && state.logisticRecentCorrect.length <= 100
    && state.logisticRecentCorrect.every((item) => typeof item === "boolean")
    && Array.isArray(state.sampleHistory) && state.sampleHistory.length <= MAX_SAVED_SAMPLES
    && state.sampleHistory.every((sample) => sample
      && Number.isFinite(sample.time)
      && finiteArray(sample.features, 4)
      && (sample.label === 0 || sample.label === 1));
}

export class LiveTickModels {
  private readonly instrumentKey: string;
  private readonly ticks: Tick[] = [];
  private readonly pending: TrainingSample[] = [];
  private readonly firstLayer: number[][];
  private readonly firstBias = Array(HIDDEN_UNITS).fill(0) as number[];
  private readonly outputLayer: number[];
  private outputBias = 0;
  private readonly logisticWeights = Array(4).fill(0) as number[];
  private logisticBias = 0;
  private readonly recentCorrect: boolean[] = [];
  private readonly logisticRecentCorrect: boolean[] = [];
  private readonly sampleHistory: PersistedLiveTickModelState["sampleHistory"] = [];
  private lastSampleAt = 0;
  private observedTicks = 0;
  private labeledSamples = 0;
  private lastTickAt: number | null = null;
  private neuralUpProbability: number | null = null;
  private logisticUpProbability: number | null = null;

  constructor(instrumentKey: string) {
    this.instrumentKey = instrumentKey;
    let seed = 2_166_136_261;
    for (const character of instrumentKey) seed = Math.imul(seed ^ character.charCodeAt(0), 16_777_619);
    const random = seededRandom(seed);
    this.firstLayer = Array.from({ length: HIDDEN_UNITS }, () =>
      Array.from({ length: 4 }, () => (random() - 0.5) * 0.2));
    this.outputLayer = Array.from({ length: HIDDEN_UNITS }, () => (random() - 0.5) * 0.2);
  }

  observe(price: number, time: number): LiveTickModelSnapshot {
    if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(time)) return this.snapshot();
    const previous = this.ticks[this.ticks.length - 1];
    if (previous && time < previous.time) return this.snapshot();
    if (previous && time === previous.time && price === previous.price) return this.snapshot();
    if (previous && time - previous.time > HORIZON_MS) {
      this.pending.length = 0;
      this.ticks.length = 0;
      this.lastSampleAt = 0;
    }

    this.ticks.push({ time, price });
    this.observedTicks += 1;
    this.lastTickAt = time;
    while (this.ticks.length > 1 && time - this.ticks[0].time > HISTORY_MS) this.ticks.shift();

    this.trainMaturedSamples(price, time);
    const features = this.createFeatures(time, price);
    if (features && (!this.lastSampleAt || time - this.lastSampleAt >= SAMPLE_INTERVAL_MS)) {
      const neuralPrediction = this.predictNeural(features);
      const logisticPrediction = this.predictLogistic(features);
      this.neuralUpProbability = neuralPrediction;
      this.logisticUpProbability = logisticPrediction;
      this.pending.push({ time, price, features, neuralPrediction, logisticPrediction });
      this.lastSampleAt = time;
    }

    return this.snapshot();
  }

  snapshot(): LiveTickModelSnapshot {
    const ready = this.labeledSamples >= WARMUP_SAMPLES;
    return {
      instrumentKey: this.instrumentKey,
      horizonSeconds: HORIZON_MS / 1000,
      observedTicks: this.observedTicks,
      labeledSamples: this.labeledSamples,
      neuralUpProbability: ready ? this.neuralUpProbability : null,
      logisticUpProbability: ready ? this.logisticUpProbability : null,
      neuralRollingAccuracy: ready && this.recentCorrect.length > 0
        ? this.recentCorrect.filter(Boolean).length / this.recentCorrect.length
        : null,
      logisticRollingAccuracy: ready && this.logisticRecentCorrect.length > 0
        ? this.logisticRecentCorrect.filter(Boolean).length / this.logisticRecentCorrect.length
        : null,
      lastTickAt: this.lastTickAt,
    };
  }

  exportState(): PersistedLiveTickModelState {
    return {
      version: 1,
      instrumentKey: this.instrumentKey,
      observedTicks: this.observedTicks,
      labeledSamples: this.labeledSamples,
      firstLayer: this.firstLayer.map((weights) => [...weights]),
      firstBias: [...this.firstBias],
      outputLayer: [...this.outputLayer],
      outputBias: this.outputBias,
      logisticWeights: [...this.logisticWeights],
      logisticBias: this.logisticBias,
      recentCorrect: [...this.recentCorrect],
      logisticRecentCorrect: [...this.logisticRecentCorrect],
      sampleHistory: this.sampleHistory.map((sample) => ({
        time: sample.time,
        features: [...sample.features],
        label: sample.label,
      })),
    };
  }

  restoreState(value: unknown) {
    if (!isPersistedState(value) || value.instrumentKey !== this.instrumentKey) {
      throw new Error("Saved model state is invalid or belongs to another instrument.");
    }

    for (let index = 0; index < HIDDEN_UNITS; index += 1) {
      this.firstLayer[index] = [...value.firstLayer[index]];
      this.firstBias[index] = value.firstBias[index];
    }
    this.outputLayer.splice(0, this.outputLayer.length, ...value.outputLayer);
    this.outputBias = value.outputBias;
    this.logisticWeights.splice(0, this.logisticWeights.length, ...value.logisticWeights);
    this.logisticBias = value.logisticBias;
    this.recentCorrect.splice(0, this.recentCorrect.length, ...value.recentCorrect);
    this.logisticRecentCorrect.splice(0, this.logisticRecentCorrect.length, ...value.logisticRecentCorrect);
    this.sampleHistory.splice(0, this.sampleHistory.length, ...value.sampleHistory.map((sample) => ({
      time: sample.time,
      features: [...sample.features],
      label: sample.label,
    })));
    this.observedTicks = value.observedTicks;
    this.labeledSamples = value.labeledSamples;
  }

  private createFeatures(time: number, price: number) {
    const priceAtOrBefore = (target: number) => {
      for (let index = this.ticks.length - 1; index >= 0; index -= 1) {
        if (this.ticks[index].time <= target) return this.ticks[index].price;
      }
      return null;
    };
    const oneSecond = priceAtOrBefore(time - 1_000);
    const fiveSeconds = priceAtOrBefore(time - 5_000);
    const fifteenSeconds = priceAtOrBefore(time - 15_000);
    if (oneSecond === null || fiveSeconds === null || fifteenSeconds === null) return null;

    const recent = this.ticks.filter((tick) => tick.time >= time - 15_000);
    const returns: number[] = [];
    for (let index = 1; index < recent.length; index += 1) {
      returns.push(normalizedReturn(recent[index].price, recent[index - 1].price));
    }
    const mean = returns.length > 0 ? returns.reduce((sum, value) => sum + value, 0) / returns.length : 0;
    const variance = returns.length > 0
      ? returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / returns.length
      : 0;
    const volatility = Math.tanh(Math.sqrt(variance) * 10);
    return [
      normalizedReturn(price, oneSecond),
      normalizedReturn(price, fiveSeconds),
      normalizedReturn(price, fifteenSeconds),
      volatility,
    ];
  }

  private trainMaturedSamples(price: number, time: number) {
    while (this.pending.length > 0 && time - this.pending[0].time >= HORIZON_MS) {
      const sample = this.pending.shift();
      if (!sample) break;
      const move = Math.log(price / sample.price);
      if (!Number.isFinite(move) || Math.abs(move) < 0.00005) continue;

      const label = move > 0 ? 1 : 0;
      this.trainNeural(sample.features, label);
      this.trainLogistic(sample.features, label);
      this.labeledSamples += 1;
      this.sampleHistory.push({ time: sample.time, features: [...sample.features], label });
      if (this.sampleHistory.length > MAX_SAVED_SAMPLES) this.sampleHistory.shift();
      this.recentCorrect.push((sample.neuralPrediction >= 0.5) === (label === 1));
      this.logisticRecentCorrect.push((sample.logisticPrediction >= 0.5) === (label === 1));
      if (this.recentCorrect.length > 100) this.recentCorrect.shift();
      if (this.logisticRecentCorrect.length > 100) this.logisticRecentCorrect.shift();
      this.neuralUpProbability = this.predictNeural(sample.features);
      this.logisticUpProbability = this.predictLogistic(sample.features);
    }
  }

  private predictNeural(features: number[]) {
    const hidden = this.firstLayer.map((weights, index) =>
      Math.tanh(weights.reduce((sum, weight, featureIndex) =>
        sum + weight * features[featureIndex], this.firstBias[index])));
    return sigmoid(hidden.reduce((sum, value, index) =>
      sum + value * this.outputLayer[index], this.outputBias));
  }

  private trainNeural(features: number[], label: number) {
    const hidden = this.firstLayer.map((weights, index) =>
      Math.tanh(weights.reduce((sum, weight, featureIndex) =>
        sum + weight * features[featureIndex], this.firstBias[index])));
    const output = sigmoid(hidden.reduce((sum, value, index) =>
      sum + value * this.outputLayer[index], this.outputBias));
    const outputError = output - label;
    const hiddenErrors = hidden.map((value, index) =>
      outputError * this.outputLayer[index] * (1 - value * value));
    for (let index = 0; index < this.outputLayer.length; index += 1) {
      this.outputLayer[index] -= LEARNING_RATE * outputError * hidden[index];
    }
    this.outputBias -= LEARNING_RATE * outputError;
    for (let hiddenIndex = 0; hiddenIndex < HIDDEN_UNITS; hiddenIndex += 1) {
      for (let featureIndex = 0; featureIndex < features.length; featureIndex += 1) {
        this.firstLayer[hiddenIndex][featureIndex] -= LEARNING_RATE * hiddenErrors[hiddenIndex] * features[featureIndex];
      }
      this.firstBias[hiddenIndex] -= LEARNING_RATE * hiddenErrors[hiddenIndex];
    }
  }

  private predictLogistic(features: number[]) {
    return sigmoid(features.reduce((sum, value, index) =>
      sum + value * this.logisticWeights[index], this.logisticBias));
  }

  private trainLogistic(features: number[], label: number) {
    const error = this.predictLogistic(features) - label;
    for (let index = 0; index < features.length; index += 1) {
      this.logisticWeights[index] -= LEARNING_RATE * error * features[index];
    }
    this.logisticBias -= LEARNING_RATE * error;
  }
}
