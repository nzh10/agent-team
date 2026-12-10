import { parentPort, workerData } from "node:worker_threads";
import { DISALLOW_SQLITE_SCRATCH, withSqliteScratchDir } from "../storage/regular";
import type { ContextJob } from "./context-service";
import {
  ContextNotFoundError,
  readSessionContext,
  readSessionContextItem,
} from "./session-context";

const data = workerData as ContextJob & { scratchDir?: string | null };
try {
  // Never allow unmanaged standalone scratch allocation inside a worker thread:
  // if the supervisor did not reserve a scratch directory, active-WAL copies fail closed.
  parentPort!.postMessage({
    result: withSqliteScratchDir(data.scratchDir ?? DISALLOW_SQLITE_SCRATCH, () =>
      data.kind === "item"
        ? readSessionContextItem(data.baseDir, data.query)
        : readSessionContext(data.baseDir, data.query, data.liveContextWindows),
    ),
  });
} catch (error) {
  if (error instanceof RangeError) {
    parentPort!.postMessage({ invalid: error.message });
  } else if (error instanceof ContextNotFoundError) {
    parentPort!.postMessage({ notFound: error.message });
  } else {
    throw error;
  }
}
