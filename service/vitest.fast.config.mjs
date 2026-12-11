import { workerSlots } from "../scripts/dev/test-resources.mjs";
import unit from "./vitest.config.mjs";

// Cover core journeys and keep their operator/contributor entry points usable.
// Keep recorded abort and single crash here; repeated shutdown stress stays in Slow.
export default {
  ...unit,
  test: {
    ...unit.test,
    projects: undefined,
    tagsFilter: ["!mixed-tier or fast"],
    maxWorkers: Math.max(1, Math.min(5, Math.floor(workerSlots() / 2))),
    include:
      process.env.YAAT_TEST_REPORTER_FIXTURE === "1"
        ? ["tests/unit/test-output-governance.test.mjs"]
        : [
            "tests/snap/{snap,broadcast}.test.ts",
            "tests/unit/{config,gemini-pools,gemini-workspace-routing}.test.ts",
            "tests/unit/{acp-usage,aside,aside-fork,instance-layout,filesystem-boundaries,pi-tool-format,summary}.test.ts",
            "tests/unit/{codex-session,deterministic-process-exit,history-search-v6,pi-workspace-regressions,project-dispatch,project-tool-governance,project-history-tools,queue-cancel-restore}.test.ts",
            "tests/unit/{pi-extension-contract,pi-session,pi-subagent-cards,pi-subagents-projection,project-files,server-projects}.test.ts",
          ],
  },
};
