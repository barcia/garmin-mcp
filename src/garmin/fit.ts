/**
 * Activity file decoding. Garmin's download endpoint returns a ZIP archive with
 * the original file, usually a single FIT file. Decoding uses Garmin's official
 * FIT JavaScript SDK.
 */
import { Decoder, Stream } from "@garmin/fitsdk";
import { unzipSync } from "fflate";

const SEMICIRCLES_TO_DEGREES = 180 / 2 ** 31;
/** Gaps between records longer than this are pauses: their time and distance are left out of splits and buckets. */
const MAX_RECORD_GAP_S = 30;

/** Restricts the decoded timeline; distance splits always cover the whole activity. */
export interface RecordWindow {
  /** First elapsed second to include, counted from the first record (the `elapsedSeconds` column). */
  fromSeconds?: number;
  /** Last elapsed second to include, counted the same way. */
  toSeconds?: number;
  /** First cumulative distance to include, in metres. */
  fromDistanceMeters?: number;
  /** Last cumulative distance to include, in metres. */
  toDistanceMeters?: number;
}

export interface FitDecodeOptions {
  /** Include the record timeline, evenly downsampled to at most `maxRecords` points. */
  includeRecords: boolean;
  maxRecords: number;
  /** Length of the computed distance splits, in metres. */
  splitDistance: number;
  /**
   * Aggregate the timeline into buckets of this many seconds instead of one row
   * per record: time-weighted averages plus the distance and moving time of each
   * bucket. Implies `includeRecords`.
   */
  sampleSeconds?: number;
  /** Restrict the timeline to records inside this window. Implies `includeRecords`. */
  window?: RecordWindow;
}

export interface DecodedFitFile {
  fileName: string;
  errors?: string[];
  fileId?: unknown;
  activity?: unknown;
  sessions?: unknown[];
  laps?: unknown[];
  distanceSplits?: DistanceSplit[];
  splits?: unknown[];
  splitSummaries?: unknown[];
  timeInZone?: unknown[];
  devices?: unknown[];
  events?: unknown[];
  recordCount: number;
  records?: RecordTable;
  /** Present when `window` was requested: the window and how many records matched it. */
  recordWindow?: RecordWindow & { matchedRecords: number };
  /** Present when the timeline is aggregated: the bucket size in seconds. */
  samplingSeconds?: number;
}

export interface DistanceSplit {
  split: number;
  distanceMeters: number;
  seconds: number;
  pacePerKm: string;
  avgHeartRate?: number;
  avgCadence?: number;
  avgPower?: number;
  ascentMeters?: number;
}

/** Records as columns + rows: a fraction of the size of one object per record. */
export interface RecordTable {
  columns: string[];
  rows: unknown[][];
}

type Message = Record<string, unknown>;

export function unzipActivity(bytes: Uint8Array): Array<{ name: string; data: Uint8Array }> {
  // Some activities are served as a bare FIT file rather than a ZIP archive.
  if (!isZip(bytes)) return [{ name: "activity.fit", data: bytes }];
  return Object.entries(unzipSync(bytes)).map(([name, data]) => ({ name, data }));
}

export function decodeFit(fileName: string, data: Uint8Array, options: FitDecodeOptions): DecodedFitFile {
  const stream = Stream.fromByteArray(data);
  if (!Decoder.isFIT(stream)) {
    return { fileName, errors: ["Not a FIT file; only FIT activity files can be decoded."], recordCount: 0 };
  }

  const { messages, errors } = new Decoder(stream).read({ includeUnknownData: false });
  const all = <T extends object>(list: T[] | undefined) => list?.map((message) => withDegrees(message as Message));
  const records = (all(messages.recordMesgs) ?? []) as Message[];

  const decoded: DecodedFitFile = {
    fileName,
    ...(errors.length > 0 && { errors: errors.map((error) => error.message) }),
    fileId: messages.fileIdMesgs?.[0],
    activity: messages.activityMesgs?.[0],
    sessions: all(messages.sessionMesgs),
    laps: all(messages.lapMesgs),
    distanceSplits: distanceSplits(records, options.splitDistance),
    splits: all(messages.splitMesgs),
    splitSummaries: all(messages.splitSummaryMesgs),
    timeInZone: messages.timeInZoneMesgs,
    devices: uniqueDevices(messages.deviceInfoMesgs ?? []),
    events: messages.eventMesgs?.filter((event) => event.event !== "timer" || event.eventType !== "start"),
    recordCount: records.length,
  };

  if (options.includeRecords || options.sampleSeconds !== undefined || options.window !== undefined) {
    const timeline = buildTimeline(records, options);
    decoded.records = timeline.table;
    if (options.sampleSeconds !== undefined) decoded.samplingSeconds = options.sampleSeconds;
    if (options.window) decoded.recordWindow = { ...options.window, matchedRecords: timeline.matchedRecords };
  }

  return decoded;
}

function isZip(bytes: Uint8Array): boolean {
  return bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

/** FIT stores coordinates as semicircles; convert every `*Lat` / `*Long` field to degrees. */
function withDegrees(message: Message): Message {
  const converted: Message = {};
  for (const [key, value] of Object.entries(message)) {
    converted[key] = typeof value === "number" && /(Lat|Long)$/.test(key) ? value * SEMICIRCLES_TO_DEGREES : value;
  }
  return converted;
}

/** Devices are logged repeatedly during an activity; keep one merged entry per device. */
function uniqueDevices(devices: readonly object[]): unknown[] {
  const seen = new Map<string, Message>();
  for (const { timestamp: _timestamp, ...device } of devices as Message[]) {
    const key = String(device.deviceIndex ?? device.serialNumber ?? seen.size);
    seen.set(key, { ...seen.get(key), ...device });
  }
  return [...seen.values()];
}

const seconds = (value: unknown) => (value instanceof Date ? value.getTime() / 1000 : undefined);
const num = (value: unknown) => (typeof value === "number" ? value : undefined);

/** One record, normalized to the fields the timeline and splits need. */
interface RecordPoint {
  /** Seconds since the epoch. */
  t: number;
  /** Whole seconds since the first record. */
  elapsed: number;
  distance?: number;
  speed?: number;
  heartRate?: number;
  cadence?: number;
  power?: number;
  altitude?: number;
  temperature?: number;
  lat?: number;
  lon?: number;
}

const pointOf = (record: Message, start: number): RecordPoint => {
  const t = seconds(record.timestamp) ?? start;
  return {
    t,
    elapsed: Math.round(t - start),
    distance: num(record.distance),
    speed: num(record.enhancedSpeed ?? record.speed),
    heartRate: num(record.heartRate),
    cadence: num(record.cadence),
    power: num(record.power),
    altitude: num(record.enhancedAltitude ?? record.altitude),
    temperature: num(record.temperature),
    lat: num(record.positionLat),
    lon: num(record.positionLong),
  };
};

/** The record fields worth a timeline, in column order. */
const RAW_COLUMNS: Array<[string, (point: RecordPoint) => unknown]> = [
  ["elapsedSeconds", (point) => point.elapsed],
  ["distance", (point) => point.distance],
  ["speed", (point) => point.speed],
  ["heartRate", (point) => point.heartRate],
  ["cadence", (point) => point.cadence],
  ["power", (point) => point.power],
  ["altitude", (point) => point.altitude],
  ["lat", (point) => point.lat],
  ["lon", (point) => point.lon],
  ["temperature", (point) => point.temperature],
];

/** Weighted running average while a bucket is built. */
interface Weighted {
  sum: number;
  weight: number;
}

const weighted = (): Weighted => ({ sum: 0, weight: 0 });

/** One aggregated timeline row. */
interface SampleBucket {
  /** Bucket start, in elapsed seconds. */
  elapsed: number;
  /** Cumulative distance at the first record of the bucket. */
  startDistance?: number;
  /** Moving seconds in the bucket (pauses excluded). */
  seconds: number;
  /** Distance covered by moving records in the bucket, in metres. */
  distance: number;
  distanceSeen: boolean;
  heartRate: Weighted;
  cadence: Weighted;
  power: Weighted;
  altitude: Weighted;
  speed: Weighted;
  temperature: Weighted;
  ascent: number;
  lat?: number;
  lon?: number;
}

const average = (value: Weighted, decimals = 0): number | undefined => {
  if (value.weight === 0) return undefined;
  const mean = value.sum / value.weight;
  const factor = 10 ** decimals;
  return Math.round(mean * factor) / factor;
};

const addWeighted = (value: Weighted, sample: number | undefined, weight: number) => {
  if (sample === undefined) return;
  value.sum += sample * weight;
  value.weight += weight;
};

const SAMPLE_COLUMNS: Array<[string, (bucket: SampleBucket) => unknown]> = [
  ["elapsedSeconds", (bucket) => bucket.elapsed],
  ["distance", (bucket) => bucket.startDistance],
  ["durationSeconds", (bucket) => Math.round(bucket.seconds)],
  ["distanceMeters", (bucket) => (bucket.distanceSeen ? Math.round(bucket.distance) : undefined)],
  [
    "speed",
    (bucket) =>
      bucket.distanceSeen && bucket.seconds > 0
        ? Math.round((bucket.distance / bucket.seconds) * 100) / 100
        : average(bucket.speed, 2),
  ],
  ["heartRate", (bucket) => average(bucket.heartRate)],
  ["cadence", (bucket) => average(bucket.cadence)],
  ["power", (bucket) => average(bucket.power)],
  ["altitude", (bucket) => average(bucket.altitude, 1)],
  ["ascentMeters", (bucket) => (bucket.ascent > 0 ? Math.round(bucket.ascent) : undefined)],
  ["lat", (bucket) => bucket.lat],
  ["lon", (bucket) => bucket.lon],
  ["temperature", (bucket) => average(bucket.temperature, 1)],
];

/** Build the timeline table, either one row per record or one row per `sampleSeconds` bucket. */
function buildTimeline(
  records: Message[],
  options: FitDecodeOptions,
): { table: RecordTable; matchedRecords: number } {
  const start = seconds(records[0]?.timestamp) ?? 0;
  const points = records.map((record) => pointOf(record, start)).filter((point) => insideWindow(point, options.window));
  const table =
    options.sampleSeconds === undefined
      ? tableOf(downsample(points, options.maxRecords), RAW_COLUMNS)
      : tableOf(downsample(sampleBuckets(points, start, options.sampleSeconds), options.maxRecords), SAMPLE_COLUMNS);
  return { table, matchedRecords: points.length };
}

function insideWindow(point: RecordPoint, window: RecordWindow | undefined): boolean {
  if (!window) return true;
  if (window.fromSeconds !== undefined && point.elapsed < window.fromSeconds) return false;
  if (window.toSeconds !== undefined && point.elapsed > window.toSeconds) return false;
  if (window.fromDistanceMeters !== undefined && (point.distance === undefined || point.distance < window.fromDistanceMeters))
    return false;
  if (window.toDistanceMeters !== undefined && (point.distance === undefined || point.distance > window.toDistanceMeters))
    return false;
  return true;
}

/**
 * Average the records that fall in each `intervalSeconds` bucket. Only moving
 * time counts (gaps longer than MAX_RECORD_GAP_S are pauses), so a bucket that
 * contains a pause reports less moving time and distance than its duration.
 */
function sampleBuckets(points: RecordPoint[], start: number, intervalSeconds: number): SampleBucket[] {
  const buckets = new Map<number, SampleBucket>();

  for (let index = 1; index < points.length; index++) {
    const a = points[index - 1]!;
    const b = points[index]!;
    const dt = b.t - a.t;
    // A long gap is a pause: neither its time nor any distance inside it counts.
    if (dt <= 0 || dt > MAX_RECORD_GAP_S) continue;

    const elapsed = Math.floor((a.t - start) / intervalSeconds) * intervalSeconds;
    const bucket =
      buckets.get(elapsed) ??
      ({
        elapsed,
        startDistance: a.distance,
        seconds: 0,
        distance: 0,
        distanceSeen: false,
        heartRate: weighted(),
        cadence: weighted(),
        power: weighted(),
        altitude: weighted(),
        speed: weighted(),
        temperature: weighted(),
        ascent: 0,
        lat: a.lat,
        lon: a.lon,
      } satisfies SampleBucket);

    bucket.seconds += dt;
    bucket.startDistance ??= a.distance;
    if (a.distance !== undefined && b.distance !== undefined && b.distance >= a.distance) {
      bucket.distance += b.distance - a.distance;
      bucket.distanceSeen = true;
    }
    addWeighted(bucket.heartRate, b.heartRate ?? a.heartRate, dt);
    addWeighted(bucket.cadence, b.cadence ?? a.cadence, dt);
    addWeighted(bucket.power, b.power ?? a.power, dt);
    addWeighted(bucket.speed, b.speed ?? a.speed, dt);
    addWeighted(bucket.altitude, b.altitude ?? a.altitude, dt);
    addWeighted(bucket.temperature, b.temperature ?? a.temperature, dt);
    if (a.altitude !== undefined && b.altitude !== undefined && b.altitude > a.altitude) {
      bucket.ascent += b.altitude - a.altitude;
    }
    bucket.lat ??= a.lat;
    bucket.lon ??= a.lon;

    buckets.set(elapsed, bucket);
  }

  return [...buckets.values()].sort((left, right) => left.elapsed - right.elapsed);
}

/** Lay items out as columns + rows, dropping columns this activity never recorded. */
function tableOf<T>(items: T[], columns: Array<[string, (item: T) => unknown]>): RecordTable {
  const values = columns.map(([, read]) => items.map((item) => read(item) ?? null));
  const used = columns.map((_, index) => index).filter((index) => values[index]!.some((value) => value !== null));
  return {
    columns: used.map((index) => columns[index]![0]),
    rows: items.map((_, row) => used.map((index) => values[index]![row])),
  };
}

/**
 * Splits of `splitMeters` computed from the full-resolution records, like the
 * per-kilometre splits in Garmin Connect. Time, heart rate, cadence, power and
 * ascent are interpolated at each boundary; gaps longer than MAX_RECORD_GAP_S
 * (pauses) are left out of both time and distance.
 */
export function distanceSplits(records: Message[], splitMeters: number): DistanceSplit[] {
  const points: RecordPoint[] = [];
  for (const record of records) {
    const t = seconds(record.timestamp);
    if (t === undefined) continue;
    const point = pointOf(record, t);
    if (point.distance === undefined) continue;
    points.push(point);
  }

  const splits: DistanceSplit[] = [];
  let covered = 0;
  let acc = emptySplitAcc();
  const add = (time: number, hr: number | undefined, cadence: number | undefined, power: number | undefined, ascent: number) => {
    acc.seconds += time;
    acc.ascent += ascent;
    if (hr !== undefined) {
      acc.hrSum += hr * time;
      acc.hrWeight += time;
    }
    if (cadence !== undefined) {
      acc.cadenceSum += cadence * time;
      acc.cadenceWeight += time;
    }
    if (power !== undefined) {
      acc.powerSum += power * time;
      acc.powerWeight += time;
    }
  };
  const close = (distance: number) => {
    if (distance > 0 && acc.seconds > 0) {
      splits.push({
        split: splits.length + 1,
        distanceMeters: Math.round(distance),
        seconds: Math.round(acc.seconds),
        pacePerKm: formatPace((acc.seconds / distance) * 1000),
        ...(acc.hrWeight > 0 && { avgHeartRate: Math.round(acc.hrSum / acc.hrWeight) }),
        ...(acc.cadenceWeight > 0 && { avgCadence: Math.round(acc.cadenceSum / acc.cadenceWeight) }),
        ...(acc.powerWeight > 0 && { avgPower: Math.round(acc.powerSum / acc.powerWeight) }),
        ...(acc.ascent > 0 && { ascentMeters: Math.round(acc.ascent) }),
      });
    }
    acc = emptySplitAcc();
  };

  for (let index = 1; index < points.length; index++) {
    const a = points[index - 1]!;
    const b = points[index]!;
    const dt = b.t - a.t;
    if (dt <= 0 || dt > MAX_RECORD_GAP_S) continue;

    const dd = b.distance! - a.distance!;
    const hr = b.heartRate ?? a.heartRate;
    const cadence = b.cadence ?? a.cadence;
    const power = b.power ?? a.power;
    const gain = a.altitude !== undefined && b.altitude !== undefined && b.altitude > a.altitude ? b.altitude - a.altitude : 0;

    if (dd <= 0) {
      // Standing still with the timer running still spends time.
      add(dt, hr, cadence, power, 0);
      continue;
    }

    let remaining = dd;
    while (covered + remaining >= splitMeters) {
      const step = splitMeters - covered;
      const share = step / dd;
      add(dt * share, hr, cadence, power, gain * share);
      close(splitMeters);
      remaining -= step;
      covered = 0;
    }
    const share = remaining / dd;
    add(dt * share, hr, cadence, power, gain * share);
    covered += remaining;
  }
  if (covered > 0) close(covered);

  return splits;
}

interface SplitAcc {
  seconds: number;
  hrSum: number;
  hrWeight: number;
  cadenceSum: number;
  cadenceWeight: number;
  powerSum: number;
  powerWeight: number;
  ascent: number;
}

const emptySplitAcc = (): SplitAcc => ({
  seconds: 0,
  hrSum: 0,
  hrWeight: 0,
  cadenceSum: 0,
  cadenceWeight: 0,
  powerSum: 0,
  powerWeight: 0,
  ascent: 0,
});

function formatPace(secondsPerKm: number): string {
  const rounded = Math.round(secondsPerKm);
  return `${Math.floor(rounded / 60)}:${String(rounded % 60).padStart(2, "0")}`;
}

/** Evenly spaced sample that always keeps the first and last items. */
export function downsample<T>(items: T[], max: number): T[] {
  if (items.length <= max) return items;
  if (max <= 1) return items.slice(0, max);
  const step = (items.length - 1) / (max - 1);
  return Array.from({ length: max }, (_, index) => items[Math.round(index * step)] as T);
}
