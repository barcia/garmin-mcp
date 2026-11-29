import { Encoder, Profile } from "@garmin/fitsdk";

/** Start time of every synthetic activity: fixed so tests never depend on the clock. */
const START = new Date("2026-11-01T08:00:00Z");

export interface FitActivityOptions {
  /** Activity length in seconds; one record per second unless it falls in a pause. Default 600. */
  seconds?: number;
  /** Metres per second while the timer runs. Default 3. */
  speed?: number;
  /** Heart rate for a given elapsed second. Default 140. */
  heartRate?: (second: number) => number;
  cadence?: (second: number) => number;
  power?: (second: number) => number;
  altitude?: (second: number) => number;
  temperature?: (second: number) => number;
  /** Paused [from, to) second ranges: no records and no distance while paused. */
  pauses?: Array<[number, number]>;
}

/**
 * A FIT activity with one record per second at a fixed test location. Values can
 * vary with time to simulate cardiac drift, and pauses leave gaps in the records
 * (the watch keeps the timer running but stops recording and moving).
 */
export function fitActivity(options: FitActivityOptions = {}): Uint8Array {
  const totalSeconds = options.seconds ?? 600;
  const speed = options.speed ?? 3;
  const heartRate = options.heartRate ?? (() => 140);
  const paused = (second: number) => options.pauses?.some(([from, to]) => second >= from && second < to) ?? false;
  const pausedSeconds = options.pauses?.reduce((sum, [from, to]) => sum + (to - from), 0) ?? 0;

  const at = (second: number) => new Date(START.getTime() + second * 1000);
  const semicircles = (degrees: number) => Math.round(degrees * (2 ** 31 / 180));
  const mesgNum = Profile.MesgNum as Record<"FILE_ID" | "RECORD" | "LAP" | "SESSION" | "ACTIVITY", number>;
  const encoder = new Encoder();
  // Generic so each message literal keeps its own fields; onMesg() is typed with the base Mesg.
  const write = <T extends object>(num: number, mesg: T) => encoder.onMesg(num, mesg);

  write(mesgNum.FILE_ID, { type: "activity", manufacturer: "development", product: 1, timeCreated: START });

  let distance = 0;
  let heartRateSum = 0;
  let heartRateCount = 0;
  for (let second = 0; second < totalSeconds; second++) {
    // The interval between two records only adds distance when both ends were recorded.
    if (second > 0 && !paused(second - 1) && !paused(second)) distance += speed;
    if (paused(second)) continue;

    const record: Record<string, unknown> = {
      timestamp: at(second),
      distance,
      positionLat: semicircles(48.8584),
      positionLong: semicircles(2.2945),
      heartRate: heartRate(second),
    };
    if (options.cadence) record.cadence = options.cadence(second);
    if (options.power) record.power = options.power(second);
    if (options.altitude) record.altitude = options.altitude(second);
    if (options.temperature) record.temperature = options.temperature(second);
    write(mesgNum.RECORD, record);

    heartRateSum += heartRate(second);
    heartRateCount += 1;
  }

  const movingSeconds = totalSeconds - pausedSeconds;
  const totals = {
    startTime: START,
    totalElapsedTime: totalSeconds,
    totalTimerTime: movingSeconds,
    totalDistance: movingSeconds * speed,
  };
  write(mesgNum.LAP, { timestamp: at(totalSeconds), ...totals });
  write(mesgNum.SESSION, {
    timestamp: at(totalSeconds),
    sport: "running",
    avgHeartRate: heartRateCount > 0 ? Math.round(heartRateSum / heartRateCount) : undefined,
    ...totals,
  });
  write(mesgNum.ACTIVITY, { timestamp: at(totalSeconds), numSessions: 1, totalTimerTime: movingSeconds });
  return encoder.close();
}
