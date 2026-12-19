// Fixed computation only: no job records, paths, environment, plugins or dispatch surface.
import { parentPort, workerData } from "node:worker_threads";

function score(histogram, estimateMs) {
  let samples = 0;
  let total = 0;
  const errors = histogram.map(([duration, count]) => {
    const error = Math.abs(duration - estimateMs);
    samples += count;
    total += error * count;
    return [error, count];
  });
  // Nearest-rank p90 of absolute error, weighting repeated durations exactly as for MAE.
  errors.sort((a, b) => a[0] - b[0]);
  let rank = Math.ceil(samples * 0.9);
  const [p90] = errors.find(([, count]) => (rank -= count) <= 0);
  return { mae: Math.round(total / samples), p90 };
}

parentPort.postMessage(workerData.map(({ baselineMs, estimateMs, histogram }) => {
  const before = score(histogram, baselineMs);
  const after = score(histogram, estimateMs);
  return { beforeMs: before.mae, afterMs: after.mae, beforeP90Ms: before.p90, afterP90Ms: after.p90 };
}));
