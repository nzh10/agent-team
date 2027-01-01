import { parentPort, workerData } from "node:worker_threads";
import { runUsageJob, type UsageJob } from "./service";
void Promise.resolve()
  .then(() => runUsageJob(workerData as UsageJob))
  .then(
    (result) => parentPort!.postMessage({ result }),
    (error: unknown) => {
      if (!(error instanceof RangeError)) throw error;
      parentPort!.postMessage({ invalid: true });
    },
  );
