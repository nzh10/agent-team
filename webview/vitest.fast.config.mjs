import { workerSlots } from "../scripts/dev/test-resources.mjs";
import { BaseSequencer } from "vitest/node";
import unit from "./vitest.config.ts";

// Vitest uses file size before it has timings. Real Hub replays spend most of their
// time waiting for I/O, so start the recording alongside the first batch on a cold run.
class FastSequencer extends BaseSequencer {
  async sort(files) {
    const ordered = await super.sort(files);
    if (files.some((file) => this.ctx.cache.getTestSpecificationResult(file))) return ordered;
    const recording = ordered.find((file) =>
      file.moduleId.endsWith("/transcript-recording.test.tsx"),
    );
    return recording ? [recording, ...ordered.filter((file) => file !== recording)] : ordered;
  }
}
// Exercise composer/session and reconnect contracts in jsdom, not Chromium.
export default {
  ...unit,
  test: {
    ...unit.test,
    sequence: { sequencer: FastSequencer },
    maxWorkers: Math.max(1, Math.min(5, Math.ceil(workerSlots() / 2))),
    include: [
      "tests/{app,aside,client-store,dialog-frame,docs-contract,events,lazy-files-panel,lazy-overlay,liveness,markdown-images,pi-project-ui,plan-source,queue-cancel-restore,queue-journey,quota,raw-panel,render-isolation,request-trackers,stream,subagent-trace-recording,transcript-recording,transcript-window,viewport,ui}.test.{ts,tsx}",
    ],
    tagsFilter: ["!history-stress && !app-detail"],
  },
};
